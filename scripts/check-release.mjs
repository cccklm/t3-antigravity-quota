import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { PROJECT_ROOT } from "../src/config.mjs";
import { releaseFiles } from "./lib/release-files.mjs";

export function checkRelease(root = PROJECT_ROOT) {
  const issues = [];
  const files = releaseFiles(root);
  for (const required of ["README.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "config.example.json", "package.json", ".gitignore"]) {
    if (!files.includes(required)) issues.push(`${required}: missing required release file`);
  }
  const ignore = fs.existsSync(path.join(root, ".gitignore")) ? fs.readFileSync(path.join(root, ".gitignore"), "utf8") : "";
  for (const rule of ["data/", "config.json", "node_modules/", "*.asar", "*.zip", ".cache/"]) {
    if (!ignore.includes(rule)) issues.push(`.gitignore: missing ${rule}`);
  }
  const rules = [
    ["OAuth credential", /\bya29\.[A-Za-z0-9_-]{12,}|\b1\/\/[A-Za-z0-9_-]{20,}/],
    ["API credential", /\bAIza[A-Za-z0-9_-]{20,}|\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}/],
    ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ["external local import", /file:\/\/\/[a-z]:/i],
    ["development machine path", /[a-z]:[\\/]+(?:Codex|Github|Tool)[\\/]+/i],
  ];
  function scan(relative, bytes, origin = "") {
    const label = `${relative}${origin}`;
    const basename = path.basename(relative);
    if (!/\.(?:mjs|cjs|js|json|md|txt|patch|ya?ml)$/.test(relative) && !["LICENSE", ".gitignore", ".gitattributes"].includes(relative)) {
      issues.push(`${label}: unsupported or binary file`); return;
    }
    if (/^(?:config\.json|settings.*\.json|service\.json|antigravity-oauth-token.*|installation_id|jetski_state\.pbtxt|acp-auth-state\.json)$/i.test(basename)) {
      issues.push(`${label}: runtime or credential file`); return;
    }
    if (bytes.length > 1 << 20) { issues.push(`${label}: unexpectedly large source file`); return; }
    if (bytes.includes(0)) { issues.push(`${label}: binary source content`); return; }
    const text = bytes.toString("utf8");
    for (const [reason, pattern] of rules) if (pattern.test(text)) issues.push(`${label}: ${reason}`);
    for (const match of text.matchAll(/\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g)) {
      if (!["example.com", "example.org", "example.invalid"].includes(match[1].toLowerCase())) issues.push(`${label}: non-example email address`);
    }
    const normalized = text.replaceAll("\\\\", "\\");
    for (const match of normalized.matchAll(/[a-z]:[\\/]Users[\\/]([^\\/\s"'<>]+)/gi)) {
      if (!["x", "user", "public"].includes(match[1].toLowerCase())) issues.push(`${label}: specific Windows user path`);
    }
  }
  for (const relative of files) {
    const full = path.join(root, relative);
    if (fs.statSync(full).size > 1 << 20) issues.push(`${relative}: unexpectedly large source file`);
    else scan(relative, fs.readFileSync(full));
  }
  if (fs.existsSync(path.join(root, ".git"))) {
    const git = (args) => execFileSync("git", args, { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4 << 20 });
    const staged = git(["ls-files", "--stage", "-z"]).toString("utf8").split("\0").filter(Boolean);
    for (const entry of staged) {
      const match = /^(\d+) ([a-f0-9]+) (\d)\t([\s\S]+)$/.exec(entry);
      if (!match) { issues.push("Git index: unreadable entry"); continue; }
      const [, mode, object, stage, file] = match;
      if (!files.includes(file)) { issues.push(`${file}: staged content is outside the release allowlist`); continue; }
      if (stage !== "0" || !["100644", "100755"].includes(mode)) { issues.push(`${file}: unsupported Git index mode or conflict`); continue; }
      if (Number(git(["cat-file", "-s", object]).toString("utf8")) > 1 << 20) {
        issues.push(`${file} (Git index): unexpectedly large source file`);
      } else scan(file, git(["cat-file", "blob", object]), " (Git index)");
    }
  }
  return { ok: issues.length === 0, files, issues };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkRelease();
  console.log(JSON.stringify({ ok: result.ok, fileCount: result.files.length, issues: result.issues }, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}
