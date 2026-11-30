import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { checkRelease } from "../scripts/check-release.mjs";
import { DATA_DIR, PROJECT_ROOT } from "../src/config.mjs";

function fixture(run) {
  const parent = path.join(DATA_DIR, "release-tests");
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, "case-"));
  for (const file of ["README.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "config.example.json", "package.json", ".gitignore"]) {
    fs.copyFileSync(path.join(PROJECT_ROOT, file), path.join(root, file));
  }
  fs.mkdirSync(path.join(root, "src"));
  try { run(root); }
  finally {
    assert.ok(path.resolve(root).startsWith(path.resolve(parent) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("release excludes local state and detects credentials without printing their value", () => fixture((root) => {
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(path.join(root, "config.json"), "private local settings");
  fs.writeFileSync(path.join(root, "data", "private.txt"), "private runtime");
  assert.equal(checkRelease(root).ok, true);
  const marker = ["ya29", ".", "z".repeat(32)].join("");
  fs.writeFileSync(path.join(root, "src", "leak.mjs"), `export const bad = '${marker}';`);
  const result = checkRelease(root);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.includes("OAuth credential")));
  assert.equal(JSON.stringify(result.issues).includes(marker), false);
  assert.equal(result.files.includes("config.json"), false);
}));

test("release rejects bundled archives and an unreviewed root directory", () => fixture((root) => {
  fs.writeFileSync(path.join(root, "src", "server.asar"), "synthetic archive");
  assert.equal(checkRelease(root).ok, false);
  fs.mkdirSync(path.join(root, "backup"));
  assert.throws(() => checkRelease(root), /Unreviewed/);
}));

test("release refuses ignored private files force-added to the Git index", () => fixture((root) => {
  execFileSync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
  fs.writeFileSync(path.join(root, "config.json"), "{}");
  execFileSync("git", ["add", "-f", "config.json"], { cwd: root, windowsHide: true });
  assert.ok(checkRelease(root).issues.some((issue) => issue.includes("staged content")));
}));

test("release scans the staged blob even after the working copy was cleaned", () => fixture((root) => {
  execFileSync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
  const marker = ["ya29", ".", "q".repeat(32)].join("");
  const file = path.join(root, "src", "example.mjs");
  fs.writeFileSync(file, `export const value = '${marker}';`);
  execFileSync("git", ["add", "src/example.mjs"], { cwd: root, windowsHide: true });
  fs.writeFileSync(file, "export const value = 'clean';");
  const result = checkRelease(root);
  assert.ok(result.issues.some((issue) => issue.includes("Git index") && issue.includes("OAuth credential")));
  assert.equal(JSON.stringify(result.issues).includes(marker), false);
}));

test("release rejects an oversized staged blob without reading its contents", () => fixture((root) => {
  execFileSync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
  const file = path.join(root, "src", "large.mjs");
  fs.writeFileSync(file, "z".repeat(5 << 20));
  execFileSync("git", ["add", "src/large.mjs"], { cwd: root, windowsHide: true });
  fs.writeFileSync(file, "export default true;");
  assert.ok(checkRelease(root).issues.some((issue) => issue.includes("Git index") && issue.includes("large")));
}));
