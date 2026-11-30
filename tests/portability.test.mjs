import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { DATA_DIR, DEFAULT_CONFIG, PROJECT_ROOT, loadConfig, validate } from "../src/config.mjs";
import { discoverConfig, profileForInstance } from "../src/discovery.mjs";
import { safeRemove, assertSafeDeleteTarget } from "../src/safe-path.mjs";
import { commandIsOurService, SERVICE_ENTRY } from "../scripts/lib/process.mjs";

async function fixture(run) {
  await fs.mkdir(path.join(DATA_DIR, "tests"), { recursive: true });
  const root = await fs.mkdtemp(path.join(DATA_DIR, "tests", "portable-"));
  const userdata = path.join(root, "中文 有空格", "userdata");
  await fs.mkdir(userdata, { recursive: true });
  const binary = path.join(root, "CLI 空格", "agy.exe");
  await fs.mkdir(path.dirname(binary), { recursive: true });
  await fs.writeFile(binary, "synthetic-not-executable");
  const config = { ...DEFAULT_CONFIG, t3UserdataDirectory: userdata };
  const settings = async (instances) => fs.writeFile(path.join(userdata, "settings.json"), JSON.stringify({ providerInstances: instances }));
  try { await run({ root, userdata, binary, config, settings }); }
  finally { await safeRemove(root); }
}

test("single instance discovery supports Unicode paths and preserves case-sensitive identity", () => fixture(async ({ config, settings, binary, userdata }) => {
  await settings({ "Gemini:个人": { driver: "antigravity", config: { binaryPath: binary } } });
  const found = await discoverConfig(config);
  assert.equal(found.providerInstanceId, "Gemini:个人");
  assert.equal(found.binaryPath, binary);
  assert.equal(found.profileDirectory, path.join(userdata, "providers", "antigravity", createHash("sha256").update("Gemini:个人").digest("hex")));
  assert.notEqual(profileForInstance(userdata, "A"), profileForInstance(userdata, "a"));
}));

test("multiple instances require an explicit selection; disabled instances are excluded by default", () => fixture(async ({ config, settings, binary }) => {
  await settings({ a: { driver: "antigravity", config: { binaryPath: binary } }, b: { driver: "antigravity", config: { binaryPath: binary } } });
  await assert.rejects(() => discoverConfig(config), /多个/);
  assert.equal((await discoverConfig({ ...config, providerInstanceId: "b" })).providerInstanceId, "b");
  await settings({ a: { driver: "antigravity", config: { binaryPath: binary } }, b: { driver: "antigravity", enabled: false } });
  assert.equal((await discoverConfig(config)).providerInstanceId, "a");
}));

test("managed T3 runtime is read from active and completion records, without guessing versions", () => fixture(async ({ config, settings, userdata }) => {
  await settings({ antigravity: { driver: "antigravity", config: {} } });
  const managed = path.join(path.dirname(userdata), "tools", "antigravity-acp", `win32-${process.arch}`);
  const releaseId = "a".repeat(64);
  const version = path.join(managed, "versions", releaseId);
  await fs.mkdir(version, { recursive: true });
  await fs.writeFile(path.join(managed, "active.json"), JSON.stringify({ releaseId }));
  await fs.writeFile(path.join(version, "agy.exe"), "fake");
  await fs.writeFile(path.join(version, ".install-complete.json"), JSON.stringify({ releaseId, executable: { name: "agy.exe", bytes: 4 } }));
  assert.equal((await discoverConfig(config, { env: {} })).binaryPath, path.join(version, "agy.exe"));
  await fs.appendFile(path.join(version, "agy.exe"), "changed");
  await assert.rejects(() => discoverConfig(config, { env: {} }), /不完整|改变/);
}));

test("PATH fallback and explicit profile work without reading unrelated login folders", () => fixture(async ({ config, settings, root, binary }) => {
  await settings({ chosen: { driver: "antigravity" } });
  const profileDirectory = path.join(root, "explicit-profile");
  const found = await discoverConfig({ ...config, profileDirectory }, { env: { PATH: path.dirname(binary) } });
  assert.equal(found.binaryPath, binary);
  assert.equal(found.profileDirectory, profileDirectory);
}));

test("missing or malformed settings fail without echoing source content", () => fixture(async ({ config, userdata }) => {
  await assert.rejects(() => discoverConfig(config), /无法读取/);
  await fs.writeFile(path.join(userdata, "settings.json"), '{"secret":"DO_NOT_ECHO_SOURCE"');
  await assert.rejects(() => discoverConfig(config), (e) => !e.message.includes("DO_NOT_ECHO_SOURCE"));
}));

test("explicit local config bypasses T3 discovery and accepts UTF-8 BOM", () => fixture(async ({ root, binary }) => {
  const file = path.join(root, "local.json");
  await fs.writeFile(file, "\uFEFF" + JSON.stringify({ providerInstanceId: "manual", binaryPath: binary, profileDirectory: path.join(root, "profile") }));
  const config = await loadConfig({ file });
  assert.equal(config.providerInstanceId, "manual");
  assert.equal(config.binaryPath, binary);
}));

test("cleanup rejects a junction parent and leaves the referenced fixture untouched", () => fixture(async ({ root }) => {
  const link = path.join(root, "jump");
  const target = path.join(PROJECT_ROOT, "tests", "fixtures");
  await fs.symlink(target, link, "junction");
  await assert.rejects(() => safeRemove(path.join(link, "silent.mjs")), /链接|junction/);
  assert.equal((await fs.stat(path.join(target, "silent.mjs"))).isFile(), true);
  assert.throws(() => assertSafeDeleteTarget(PROJECT_ROOT));
}));

test("service ownership never matches another checkout or a path mentioned in a later argument", () => {
  assert.equal(commandIsOurService(`"${process.execPath}" "${SERVICE_ENTRY}"`), true);
  assert.equal(commandIsOurService(`node.exe src/service.mjs`), false);
  assert.equal(commandIsOurService(`node.exe other.mjs "${SERVICE_ENTRY}"`), false);
  assert.equal(commandIsOurService(`node.exe "${path.join(PROJECT_ROOT, "other", "src", "service.mjs")}"`), false);
});

test("login sources may not overlap cleanup locations", () => {
  assert.throws(() => validate({ ...DEFAULT_CONFIG, providerInstanceId: "manual", binaryPath: process.execPath,
    profileDirectory: path.join(DATA_DIR, "probe-once", "source") }), /重叠/);
});
