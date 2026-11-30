import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import * as asar from "@electron/asar";
import { applyPatchToAsar, restoreAsar, verifyAsar } from "../patch-server-asar.mjs";
import { assertWriteAllowed } from "../path-guard.mjs";
import { applyUsageLimitsBundlePatch, sha256Hex } from "../usageLimitsBundlePatch.mjs";
import { DATA_DIR } from "../../src/config.mjs";

const root = path.join(DATA_DIR, "ui-tests");
fs.mkdirSync(root, { recursive: true });

async function fixture(run) {
  const dir = fs.mkdtempSync(path.join(root, "case-"));
  const source = path.join(dir, "source");
  const target = path.join(dir, "server.asar");
  const backup = path.join(dir, "backup");
  fs.mkdirSync(path.join(source, "assets"), { recursive: true });
  fs.writeFileSync(path.join(source, "assets", "quota.js"), "export const quota = 1;\n");
  fs.writeFileSync(path.join(source, "sibling.txt"), "unchanged sibling");
  fs.writeFileSync(path.join(source, "native.node"), "synthetic unpacked placeholder");
  await asar.createPackageWithOptions(source, target, { unpack: "*.node" });
  const originalHash = sha256Hex(fs.readFileSync(target));
  const spec = { originalAsarHash: originalHash, entry: "assets/quota.js",
    originalEntryHash: sha256Hex("export const quota = 1;\n"),
    patch(source) {
      assert.equal(source, "export const quota = 1;\n");
      const patchedSource = source.replace("1", "12345");
      return { patchedSource, originalSha256: sha256Hex(source), patchedSha256: sha256Hex(patchedSource) };
    } };
  const hash = () => sha256Hex(fs.readFileSync(target));
  const apply = () => applyPatchToAsar(target, backup, false, spec);
  const restore = () => restoreAsar(target, backup, false, spec);
  try { await run({ dir, target, backup, spec, apply, restore, hash, originalHash }); }
  finally {
    assert.ok(path.resolve(dir).startsWith(path.resolve(root) + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("synthetic ASAR changes one entry and restores byte-for-byte", () => fixture(({ target, spec, apply, restore, hash, originalHash }) => {
  assert.equal(verifyAsar(target, spec).matchesOriginalAsar, true);
  const before = fs.readFileSync(target);
  const info = apply();
  assert.notEqual(info.patchedAsarSha256, originalHash);
  assert.equal(hash(), info.patchedAsarSha256);
  assert.equal(asar.extractFile(target, path.join("assets", "quota.js")).toString(), "export const quota = 12345;\n");
  assert.equal(asar.extractFile(target, "sibling.txt").toString(), "unchanged sibling");
  assert.equal(restore().matchesOriginal, true);
  assert.deepEqual(fs.readFileSync(target), before);
  assert.equal(restore().matchesOriginal, true);
}));

test("corrupt backup and unwritable manifest cannot change the target", () => fixture(({ backup, apply, hash, originalHash }) => {
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(backup, "server.asar.orig.bak"), "truncated");
  assert.throws(apply, /Backup SHA-256 mismatch/);
  assert.equal(hash(), originalHash);
  fs.rmSync(path.join(backup, "server.asar.orig.bak"));
  fs.mkdirSync(path.join(backup, "manifest.json"));
  assert.throws(apply);
  assert.equal(hash(), originalHash);
}));

test("restore rejects updated versions and another installation path", () => fixture(({ target, backup, dir, spec, apply, restore, hash }) => {
  apply();
  const other = path.join(dir, "other.asar");
  fs.copyFileSync(target, other);
  assert.throws(() => restoreAsar(other, backup, false, spec), /Manifest/);
  fs.appendFileSync(target, "new version");
  const updated = hash();
  assert.throws(restore, /unknown/);
  assert.equal(hash(), updated);
}));

for (const stage of ["apply", "restore", "manifest"]) {
  test(`${stage}: simulated Windows EBUSY cleans temporary files and permits retry`, () => fixture(({ target, backup, apply, restore, hash, dir }) => {
    if (stage === "restore") apply();
    const before = hash();
    const rename = fs.renameSync;
    const failedTarget = stage === "manifest" ? path.join(backup, "manifest.json") : target;
    fs.renameSync = (from, to) => {
      if (to === failedTarget) throw Object.assign(new Error("synthetic lock"), { code: "EBUSY" });
      return rename(from, to);
    };
    try { assert.throws(stage === "restore" ? restore : apply, /synthetic lock/); }
    finally { fs.renameSync = rename; }
    assert.equal(hash(), before);
    assert.equal(fs.readdirSync(dir).some((f) => f.endsWith(".tmp")), false);
    assert.equal(fs.readdirSync(backup).some((f) => f.endsWith(".tmp")), false);
    (stage === "restore" ? restore : apply)();
  }));
}

test("C: and extended C: paths are refused before writing; device/UNC paths are unsupported", () => {
  for (const value of ["C:\\quota-test-never-created", "c:/quota-test-never-created", "\\\\?\\C:\\quota-test-never-created"]) {
    assert.throws(() => assertWriteAllowed(value, false), /Refusing/);
  }
  for (const value of ["\\\\.\\C:\\test", "\\\\server\\share\\test", "\\\\?\\Volume{fake}\\test"]) {
    assert.throws(() => assertWriteAllowed(value, true), /local drive/);
  }
});

test("physical ancestor and backup paths receive the C: guard", () => fixture(({ target, spec }) => {
  const realpath = fs.realpathSync.native;
  fs.realpathSync.native = () => "C:\\synthetic-physical-directory";
  try { assert.throws(() => assertWriteAllowed(target, false), /Refusing/); }
  finally { fs.realpathSync.native = realpath; }
  assert.throws(() => applyPatchToAsar(target, "\\\\?\\C:\\quota-test-never-created", false, spec), /Refusing/);
}));

test("production bundle guard rejects unknown input instead of applying guessed anchors", () => {
  assert.throws(() => applyUsageLimitsBundlePatch("export const unknown = true;"), /SHA-256 mismatch/);
});

test("an existing entry-backup hardlink cannot redirect writes", () => fixture(({ dir, backup, apply, hash, originalHash }) => {
  fs.mkdirSync(backup);
  const outside = path.join(dir, "outside.txt");
  fs.writeFileSync(outside, "must remain unchanged");
  fs.linkSync(outside, path.join(backup, "quota.js.orig"));
  assert.throws(apply, /unlinked/);
  assert.equal(fs.readFileSync(outside, "utf8"), "must remain unchanged");
  assert.equal(hash(), originalHash);
}));
