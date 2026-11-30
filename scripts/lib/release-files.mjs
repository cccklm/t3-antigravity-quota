import fs from "node:fs";
import path from "node:path";
import { PROJECT_ROOT } from "../../src/config.mjs";

const contents = new Set(["src", "scripts", "tests", "ui", "docs", "licenses", ".github",
  "package.json", "package-lock.json", "README.md", "README.en.md", "LICENSE", "THIRD_PARTY_NOTICES.md",
  "config.example.json", ".gitignore", ".gitattributes"]);
const ignored = new Set([".git", "node_modules", "data", "artifacts", ".cache", "_tmp", "config.json"]);

export function releaseFiles(root = PROJECT_ROOT) {
  const files = [];
  const visit = (directory, prefix = "") => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!prefix && ignored.has(entry.name)) continue;
      if (!prefix && !contents.has(entry.name)) throw new Error(`Unreviewed root entry: ${entry.name}`);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Release must not contain links: ${relative}`);
      if (entry.isDirectory()) visit(absolute, relative);
      else if (entry.isFile()) files.push(relative);
      else throw new Error(`Unsupported release entry: ${relative}`);
    }
  };
  visit(root);
  return files.sort();
}
