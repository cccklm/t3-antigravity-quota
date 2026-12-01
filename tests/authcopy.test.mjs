// 使用 D: 下的合成凭据验证复制失败和来源不稳定时仍保持私有权限。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { syncAuthCopy } from "../src/authcopy.mjs";
import { DATA_DIR, sandboxDirs } from "../src/config.mjs";
import { assertSafeDeleteTarget } from "../src/safe-path.mjs";
import { toolEnv } from "../src/env.mjs";

const exec = promisify(execFile);
const root = assertSafeDeleteTarget(path.join(DATA_DIR, "tests", `authcopy-${process.pid}`));
let passed = 0;

async function privateAcl(dir, { protected: expectedProtected = true } = {}) {
  const quoted = dir.replaceAll("'", "''");
  const script = `$ErrorActionPreference='Stop'; $a=Get-Acl -LiteralPath '${quoted}'; @{Protected=$a.AreAccessRulesProtected; User=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; Sids=@($a.Access | ForEach-Object {$_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value})} | ConvertTo-Json -Compress`;
  // CI runs under pwsh 7. Its inherited PSModulePath can load incompatible modules in Windows PowerShell 5.
  const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, env: toolEnv(process.env), timeout: 90_000 });
  const acl = JSON.parse(stdout);
  assert.equal(acl.Protected, expectedProtected, "复制失败后不能恢复父目录的宽权限");
  assert.ok(acl.Sids.length > 0);
  assert.ok(acl.Sids.every((sid) => sid === acl.User || sid === "S-1-5-18"));
}

async function fixture(name) {
  const source = path.join(root, name, "source");
  const dirs = sandboxDirs(path.join(root, name, "sandbox"));
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, "antigravity-oauth-token"), "synthetic-test-token");
  await fs.writeFile(path.join(source, "settings.json"), "{}");
  return { source, dirs };
}

try {
  {
    const { source, dirs } = await fixture("write-failure");
    const writeFile = fs.writeFile;
    fs.writeFile = async (file, ...args) => {
      if (file === path.join(dirs.cliDir, "settings.json")) throw Object.assign(new Error("synthetic write failure"), { code: "EACCES" });
      return writeFile(file, ...args);
    };
    try {
      await assert.rejects(() => syncAuthCopy({ sourceAcpDir: source, sandboxDirs: dirs }), /synthetic write failure/);
    } finally {
      fs.writeFile = writeFile;
    }
    await privateAcl(dirs.cliDir);
    await privateAcl(path.join(dirs.cliDir, "antigravity-oauth-token"), { protected: false });
    passed++;
    console.log("  ok   复制中途失败后目录仍私有，已写入的合成令牌不会被放宽权限");
  }
  {
    const { source, dirs } = await fixture("unstable-source");
    const readFile = fs.readFile;
    let reads = 0;
    fs.readFile = async (file, ...args) => {
      if (file === path.join(source, "antigravity-oauth-token")) {
        reads++;
        return Buffer.from(reads === 1 || reads % 2 === 0 ? "synthetic-a" : "synthetic-b");
      }
      return readFile(file, ...args);
    };
    try {
      await assert.rejects(() => syncAuthCopy({ sourceAcpDir: source, sandboxDirs: dirs }), (error) => error.reason === "unstable");
    } finally {
      fs.readFile = readFile;
    }
    await privateAcl(dirs.cliDir);
    passed++;
    console.log("  ok   来源反复变化时重试保留私有目录，最终拒绝发布不稳定副本");
  }
  {
    const { source, dirs } = await fixture("explicit-grant");
    await fs.mkdir(dirs.cliDir, { recursive: true });
    await exec("icacls.exe", [dirs.cliDir, "/grant", "*S-1-5-32-545:(OI)(CI)R"], { windowsHide: true, env: toolEnv(process.env) });
    await syncAuthCopy({ sourceAcpDir: source, sandboxDirs: dirs });
    await privateAcl(dirs.cliDir);
    await privateAcl(path.join(dirs.cliDir, "antigravity-oauth-token"), { protected: false });
    passed++;
    console.log("  ok   既有显式授权也会被移除，复制目录及令牌仅允许当前用户与 SYSTEM");
  }
  console.log(`\n${passed} 项通过`);
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
