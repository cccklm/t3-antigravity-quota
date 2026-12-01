// 认证副本：把 T3 实例的登录文件复制成 D: 沙箱里的副本，让 CLI 只动副本。
//
// 原则：
// 1) 来源只读。复制前先记指纹，复制后再校验一次；复制期间来源变了就重来（最多 3 次），
//    实在稳定不下来就报「来源正在变化」，绝不把半截文件交给 CLI。
// 2) 按需复制。只复制登录真正需要的文件，不复制 conversations/brain/builtin 之类。
// 3) 同步删除。来源里删掉的文件，副本里也要删掉，避免 CLI 拿旧账号继续用。
// 4) 副本目录（home\.gemini\antigravity-cli）在写令牌**之前**先收紧 ACL：
//    断开继承，只给当前用户 SID（和 SYSTEM）访问，这样令牌不会落成「Users 可读」的默认继承权限。
//    只动这一个目录、只做继承级授权（不加 /T），不碰沙箱里的 1GB TEMP，也不动全局安全设置。
//    收紧失败就直接报错，不以宽权限把令牌落盘；写失败仍保留私有 ACL。
// 5) 读不到令牌内容，也从不打印它。

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { toolEnv } from "./env.mjs";
import { assertSafeDeleteTarget, assertNoLinkedParents } from "./safe-path.mjs";

// 登录必需的文件（相对 antigravity-acp）。缺 antigravity-oauth-token 就视为未登录。
export const AUTH_FILES = [
  "antigravity-oauth-token",
  "settings.json", // 一般只有 {"auth":{"type":"oauth-personal"}}
  "cache/acp-auth-state.json", // 记录登录方式
];

// 身份文件：不参与「来源变了就重来」的令牌校验，但要参与身份指纹（换安装/换状态也是换账号）。
const IDENTITY_FILES = ["installation_id", "jetski_state.pbtxt"];

// 副本里允许留存的旧文件（防止 prune 误删 CLI 自己写的东西）。
const COPY_KEEP = new Set(["antigravity-oauth-token", "settings.json", path.join("cache", "acp-auth-state.json")]);

const hashOf = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

/** 读文件并返回 { buf, hash, size, mtimeMs }；不存在返回 null。 */
export async function readEntry(file) {
  const st = await fs.lstat(file).catch(() => null);
  if (st?.isSymbolicLink() || (st?.isFile() && st.nlink > 1)) throw new AuthSourceError("linked-auth", "认证文件不支持符号链接或硬链接");
  if (!st || !st.isFile()) return null;
  const buf = await fs.readFile(file).catch(() => null);
  if (!buf) return null;
  return { buf, hash: hashOf(buf), size: st.size, mtimeMs: st.mtimeMs };
}

/** 所有登录文件的集合指纹（缺文件也算一种状态）。 */
export async function authIdentity(sourceAcpDir) {
  const parts = [];
  for (const rel of [...AUTH_FILES, ...IDENTITY_FILES]) {
    const e = await readEntry(path.join(sourceAcpDir, rel));
    parts.push(`${rel}:${e ? e.hash : "-"}`);
  }
  return hashOf(Buffer.from(parts.join("\n"), "utf8")).slice(0, 32);
}

/** 来源是否已经登录（有令牌文件且非空）。 */
export async function sourceHasToken(sourceAcpDir) {
  const e = await readEntry(path.join(sourceAcpDir, "antigravity-oauth-token"));
  return Boolean(e && e.size > 0);
}

/** 沙箱里副本的路径。 */
export function copyPaths(sandboxDirs) {
  return {
    cliDir: sandboxDirs.cliDir,
    token: path.join(sandboxDirs.cliDir, "antigravity-oauth-token"),
  };
}

/**
 * 复制一次（内部函数）：先读全部来源文件到内存，复制完再比对，变了就重来。
 * 返回 { files: [...rel], identity, tokenHash }。
 */
async function copyStable(sourceAcpDir, cliDir) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = {};
    for (const rel of AUTH_FILES) before[rel] = await readEntry(path.join(sourceAcpDir, rel));
    if (!before["antigravity-oauth-token"]) {
      throw new AuthSourceError("missing-token", "T3 里的这个 Antigravity 实例没有登录令牌（antigravity-oauth-token 不存在），请先在 T3 里登录");
    }
    const written = [];
    for (const rel of AUTH_FILES) {
      const entry = before[rel];
      const dest = path.join(cliDir, rel);
      await assertNoLinkedParents(dest, { includeTarget: true });
      if (!entry) {
        // 来源没有这个文件：副本里也不该有。
        await fs.rm(dest, { force: true }).catch(() => {});
        continue;
      }
      await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await assertNoLinkedParents(dest, { includeTarget: true });
      await fs.writeFile(dest, entry.buf, { mode: 0o600 });
      written.push(rel);
    }
    // 复制完再读一次：中途被 T3 改写（刷新令牌/退出/换账号）就重来。
    let stable = true;
    for (const rel of AUTH_FILES) {
      const after = await readEntry(path.join(sourceAcpDir, rel));
      const same = (after?.hash ?? null) === (before[rel]?.hash ?? null);
      if (!same) {
        stable = false;
        break;
      }
    }
    if (stable) return { files: written, tokenHash: before["antigravity-oauth-token"].hash };
    // 保留目录及其私有 ACL；下一次尝试覆盖文件并删除来源已缺失的可选项。
    // 删除再重建会重新继承父目录的宽权限，令牌重试时就不再私有。
  }
  throw new AuthSourceError("unstable", "T3 的登录文件一直在变化（正在刷新令牌或正在退出登录），这次先不读额度");
}

export class AuthSourceError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "AuthSourceError";
    this.reason = reason; // missing-token | unstable | acl
  }
}

/** 删掉副本里不在 AUTH_FILES 里的旧登录文件（只动副本）。 */
async function prune(cliDir) {
  const walk = async (dir, rel = "") => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const childRel = path.join(rel, e.name);
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full, childRel);
        continue;
      }
      const isAuthLike = /oauth-token|installation_id|jetski_state/i.test(e.name);
      if (isAuthLike && !COPY_KEEP.has(childRel)) await fs.rm(full, { force: true });
    }
  };
  await walk(cliDir);
}

/**
 * 同步认证副本。
 * 必须提供 lock: 一个 { run(fn) } —— CLI 运行期间不能让副本被替换。
 * 返回 { cliDir, identity, tokenHash, files, acl } —— 不含任何凭据内容。
 */
export async function syncAuthCopy({ sourceAcpDir, sandboxDirs, lock, acl = "on" }) {
  const identity = await authIdentity(sourceAcpDir);
  const { cliDir } = copyPaths(sandboxDirs);
  const doSync = async () => {
    await assertNoLinkedParents(cliDir, { includeTarget: true });
    await fs.mkdir(cliDir, { recursive: true, mode: 0o700 });
    // 先收紧目录，再写令牌：后写的文件只会继承这里的权限，不会继承 Users/Authenticated Users。
    const aclState = acl === "on" ? await tightenAcl(cliDir) : { applied: false, reason: "已关闭（config.acl=off）" };
    try {
      const result = await copyStable(sourceAcpDir, cliDir);
      await prune(cliDir);
      return { ...result, acl: aclState };
    } catch (error) {
      // 已写入的副本可能包含令牌，失败时也必须保留私有 ACL。
      // 由调用方停用时清理；不能 /reset 恢复父目录的宽权限。
      throw error;
    }
  };
  return lock?.run ? await lock.run(doSync) : await doSync();
}

/** 副本里的令牌是否已不是来源那一份（CLI 刷新过就会不同）。 */
export async function copyMatchesSource({ sourceAcpDir, sandboxDirs }) {
  const { token } = copyPaths(sandboxDirs);
  const a = await readEntry(path.join(sourceAcpDir, "antigravity-oauth-token"));
  const b = await readEntry(token);
  return { fresh: Boolean(a && b && a.hash === b.hash), sourceHash: a?.hash ?? null, copyHash: b?.hash ?? null };
}

// ---- Windows ACL ---------------------------------------------------------

/**
 * 收紧副本目录的 ACL：断开继承，只给「当前用户 SID」和 SYSTEM 完全控制。
 *
 * 实测（本机）：D: 上新建文件的默认继承权限是
 *   BUILTIN\Administrators(F) / SYSTEM(F) / Authenticated Users(M) / Users(RX)
 * ——也就是同机其它普通用户都能读走令牌。这里只做两件事：
 *   1) 只作用在即将放令牌的 cliDir 一个目录上；
 *   2) 在内存中移除继承和显式授权，仅加入当前用户与 SYSTEM，再一次写入 DACL。
 *      不先 reset 为父目录的宽权限，也不递归操作 CLI 解包缓存。
 *
 * 用 SID 而不是 域\用户名：本机用户名是中文，走命令行参数时会被系统代码页转乱。
 * 失败一律抛 AuthSourceError("acl") —— 由上层中止，绝不以宽权限把令牌落盘。
 */
export async function tightenAcl(cliDir, { env = process.env, run = runTool } = {}) {
  if (process.platform !== "win32") return { applied: false, reason: "非 Windows（继承权限不适用）" };
  const resolved = assertSafeDeleteTarget(cliDir);
  await assertNoLinkedParents(resolved, { includeTarget: true });
  const sid = await currentUserSid(env);
  const quoted = resolved.replaceAll("'", "''");
  const script = [
    "$ErrorActionPreference='Stop'",
    `$target='${quoted}'`,
    `$allowed=@('${sid}','S-1-5-18')`,
    "$acl=Get-Acl -LiteralPath $target",
    "$acl.SetAccessRuleProtection($true,$false)",
    "foreach($rule in @($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))) { $acl.RemoveAccessRuleSpecific($rule) }",
    "$inherit=[System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'",
    "foreach($principal in $allowed) { $rule=[System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new($principal),[System.Security.AccessControl.FileSystemRights]::FullControl,$inherit,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow); $acl.AddAccessRule($rule) }",
    "Set-Acl -LiteralPath $target -AclObject $acl",
    "$check=Get-Acl -LiteralPath $target",
    "$rules=@($check.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))",
    "if(!$check.AreAccessRulesProtected -or $rules.Count -ne 2) { throw 'Unexpected ACL structure' }",
    "foreach($rule in $rules) { if($rule.IdentityReference.Value -notin $allowed -or $rule.AccessControlType -ne 'Allow') { throw 'Unexpected ACL principal' } }",
  ].join("; ");
  const args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
  const out = await run("powershell.exe", args, { env, timeout: 90_000 });
  if (out.code !== 0) {
    throw new AuthSourceError("acl", `收紧认证副本目录的 ACL 失败（系统工具退出码 ${out.code}）`);
  }
  // 直接验一次读权限：收紧后自己反倒读不了，就等于设置了没人能读的权限，这种情况也算失败。
  const probeFile = path.join(resolved, `.acl-probe-${crypto.randomUUID()}`);
  try {
    await fs.writeFile(probeFile, "a", { flag: "wx" });
    await fs.appendFile(probeFile, "b");
    await fs.rm(probeFile, { force: true });
  } catch (error) {
    throw new AuthSourceError("acl", `收紧 ACL 后副本目录不可写（${error.code ?? "error"}）`);
  }
  return { applied: true, principal: `SID ${sid}`, mode: "断开继承，仅当前用户 + SYSTEM" };
}

/** 当前进程用户的 SID（whoami /user 输出里的那一段）。 */
async function currentUserSid(env) {
  const out = await runTool("whoami", ["/user", "/fo", "csv", "/nh"], { env });
  const m = /\b(S-1-\d+(?:-\d+)+)\b/.exec(out.text ?? "");
  if (!m) throw new AuthSourceError("acl", "拿不到当前用户的 SID：无法收紧认证副本目录");
  return m[1];
}

/**
 * 外部命令使用固定可执行文件名和参数数组，不启用 shell。
 * ACL 脚本只插入转义后的本项目路径和已验证的 SID，并以 UTF-16LE 编码传入。
 */
function runTool(file, args, { env = process.env, timeout = 60_000, raw = false } = {}) {
  return new Promise((resolve) => {
    const opts = { env: toolEnv(env), windowsHide: true, timeout, maxBuffer: 1 << 20 };
    // 系统工具的输出是控制台代码页（本机 936）：按 UTF-8 解会把中文变成替换字符。
    // 这里统一按 latin1（逐字节）收，只从结果里提取 ASCII（SID、成功/失败条数）。
    if (!raw) opts.encoding = "latin1";
    execFile(file, args, opts, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
        failure: error ? String(error.code ?? error.name ?? "error") : "",
        text: raw ? String(stdout ?? "") : `${stdout ?? ""}${stderr ?? ""}`,
      });
    });
  });
}

/** 调 icacls：只返回退出码与「成功/失败条数」，不回显文件名以外的东西。 */
export async function icacls(file, args, opts = {}) {
  const out = await runTool(file, args, opts);
  // 控制台本地化：中文"成功处理 1 个文件"、英文 "Successfully processed 1 files"。
  const okCount = (out.text.match(/Successfully processed/g) ?? []).length + countLocalized(out.text, /成功处理/g);
  const failed = (out.text.match(/Failed processing/g) ?? []).length + countLocalized(out.text, /处理失败/g);
  return {
    code: out.code,
    processed: okCount,
    failed,
    summary: `处理 ${okCount} 项，失败 ${failed} 项`,
  };
}

/**
 * 按 latin1 解出来的本地化文本数出现次数。
 * 本机 icacls 打的是 GBK：把一个 GBK 双字节字符还原成原字节，按 GBK 解码后统计，
 * 这样既能数中文，又不会因为 Node 默认按 UTF-8 解码而全变成替换字符。
 */
function countLocalized(text, pattern) {
  if (!/[\x80-\xff]/.test(text)) return (text.match(pattern) ?? []).length;
  try {
    const decoded = new TextDecoder("gbk").decode(Buffer.from(text, "latin1"));
    return (decoded.match(pattern) ?? []).length;
  } catch {
    return 0;
  }
}

/** 读当前 ACL（测试与排查用）：返回 icacls 的原文，不含令牌内容。 */
export async function describeAcl(target, opts = {}) {
  const out = await runTool("icacls", [target], { timeout: 30_000, ...opts });
  return { code: out.code, text: out.text };
}
