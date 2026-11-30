// 探测器：只回答「这台机器上的 CLI 能不能安全地给出额度」以及「它现在给出什么」。
// 所有失败都变成带 kind 的 ProbeError，上层据此决定状态、是否重试、是否熔断。
//
// 安全要点：
// - 每次读取前后都算「登录身份指纹」。读取期间变了，这次结果直接丢弃（不缓存、不显示），
//   避免把 A 账号的额度挂到 B 账号的标题下。
// - 疑似消耗一次额度（num_turns 非 0、token 非零、或响应不足以证明零消耗）就熔断：写 state.json，
//   之后拒绝自动运行，需要人工 `node scripts/reset-spent.mjs --force` 才能恢复；服务重启也不会自动重试。
// - 原始输出不进日志、不进错误信息，只留分类与长度。

import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AUTH_FILES, AuthSourceError, authIdentity, copyMatchesSource, readEntry, sourceHasToken, syncAuthCopy } from "./authcopy.mjs";
import { cliEnv } from "./env.mjs";
import { SpentUsageError, UsageFormatError, checkUsageEnvelope, toWindows } from "./parse.mjs";
import { runCli } from "./run.mjs";
import { assertVersion, parseVersion } from "./version.mjs";
import { safeRemove, assertNoLinkedParents } from "./safe-path.mjs";
import { assertSeparatePaths } from "./path-utils.mjs";

export class ProbeError extends Error {
  /** kind: not-configured | binary | version | timeout | spent | auth | cli | output-too-large */
  constructor(kind, message, { reason = "", detail = {}, cause } = {}) {
    super(message);
    this.name = "ProbeError";
    this.kind = kind;
    this.reason = reason;
    this.detail = detail;
    if (cause) this.cause = cause;
  }
}

// CLI 参数：--print-timeout 必须给，否则 print 模式会一直等后台任务。
// 注意它不决定我们等多久：真正的上限是 runTimeoutMs，收到完整 JSON 后靠 quietMs 提前收尾。
export const USAGE_ARGS = ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"];
export const VERSION_ARGS = ["--version"];

/** 文件身份：路径 + 大小 + mtime。原地升级/替换会变，版本探测与熔断都跟着它。 */
async function fileIdentity(file) {
  const st = await fs.stat(file).catch(() => null);
  if (!st || !st.isFile()) throw new ProbeError("binary", `找不到 Antigravity CLI：${file}`);
  return `${path.resolve(file)}\0${st.size}\0${st.mtimeMs}`;
}

const secs = (ms) => `${Math.max(1, Math.round(ms / 1000))}s`;

/** Persist safety state atomically. Unknown or unwritable state must block CLI reads. */
export function createStateStore(file) {
  let state = null;
  return {
    async load() {
      if (state) return state;
      try {
        const parsed = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        const spent = parsed.spent;
        if (spent !== undefined && spent !== null && (
          typeof spent !== "object" || Array.isArray(spent) ||
          typeof spent.identity !== "string" || !spent.identity.trim() ||
          !Number.isFinite(spent.at) || spent.at < 0 ||
          typeof spent.reason !== "string" || !spent.reason.trim() ||
          (spent.fields !== undefined && (!Array.isArray(spent.fields) || spent.fields.some((field) => typeof field !== "string")))
        )) throw new Error();
        state = parsed;
      } catch (error) {
        if (error.code === "ENOENT") state = {};
        else throw new ProbeError("state", "无法确认持久化熔断状态，已阻止 CLI 读取", { reason: "state-read" });
      }
      return state;
    },
    /** 合并写入；原子替换（先写临时文件再 rename）。只写非敏感字段。 */
    async patch(next) {
      state = { ...(state ?? {}), ...next };
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        await assertNoLinkedParents(file, { includeTarget: true });
        await fs.mkdir(path.dirname(file), { recursive: true });
        const handle = await fs.open(tmp, "wx");
        try { await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`); await handle.sync(); }
        finally { await handle.close(); }
        await fs.rename(tmp, file);
      } catch {
        throw new ProbeError("state", "无法可靠保存读取保护状态，已阻止后续 CLI 读取", { reason: "state-write" });
      } finally { await fs.rm(tmp, { force: true }).catch(() => {}); }
      return state;
    },
    get() {
      return state ?? {};
    },
    async reset(next = {}) {
      state = next;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, `${JSON.stringify(state, null, 2)}\n`);
      return state;
    },
  };
}

export function createProbe(
  config,
  { sandboxDirs, log = () => {}, lock, stateFile, clock = Date.now, run = runCli, platform = process.platform } = {},
) {
  const children = new Set();
  let disposed = false;
  const activeReads = new Set();
  let disposal = null;
  const store = createStateStore(stateFile ?? path.join(sandboxDirs.sandbox, "..", "state", "probe.json"));
  const state = {
    version: null,
    versionCheckedAt: 0,
    versionIdentity: null,
    lastOkAt: null,
    lastError: null,
    lastHeadHex: null,
    lastAcl: null,
    lastRun: null, // { ms, endedBy, stdoutBytes } —— 只有分类、耗时和字节数
  };
  let spent = null; // { identity, at, reason, fields }
  let loaded = false;

  const sourceAcpDir = () => path.join(config.profileDirectory, "antigravity-acp");
  const identityOf = () => authIdentity(sourceAcpDir());

  async function ensureLoaded() {
    if (loaded) return;
    const saved = await store.load();
    if (saved.spent && saved.spent.identity) spent = saved.spent;
    loaded = true;
  }

  const guarded = (file, args, opts) => {
    if (disposed) throw new ProbeError("cli", "额度源已停止");
    return run(file, args, {
      ...opts,
      onSpawn: (child) => {
        children.add(child);
        opts.onSpawn?.(child);
      },
      onExit: (child) => {
        children.delete(child);
        opts.onExit?.(child);
      },
    });
  };

  function envFor(dir) {
    return cliEnv({
      home: dir.home,
      dirs: { temp: dir.temp, appData: dir.appData, localAppData: dir.localAppData },
    });
  }

  async function ensureDirs(dir) {
    // spawn 的 cwd 不存在时 Windows 报 ENOENT，看起来像找不到 exe，先建好。
    for (const d of [dir.sandbox, dir.home, dir.temp, dir.appData, dir.localAppData, dir.cliDir]) {
      await assertNoLinkedParents(d, { includeTarget: true });
      await fs.mkdir(d, { recursive: true });
    }
  }

  // ---- 版本 ------------------------------------------------------------
  async function checkVersion(id) {
    if (state.versionIdentity === id && state.version) return state.version;
    await ensureDirs(sandboxDirs);
    let out;
    try {
      out = await guarded(config.binaryPath, VERSION_ARGS, {
        env: envFor(sandboxDirs),
        cwd: sandboxDirs.sandbox,
        timeoutMs: Math.min(config.versionTimeoutMs, config.runTimeoutMs),
        killGraceMs: config.killGraceMs,
        maxOutputBytes: 64 * 1024,
        quietMs: config.quietMs,
      });
    } catch (error) {
      if (error.name === "CliTimeoutError") throw new ProbeError("timeout", "CLI --version 超时");
      if (error.name === "CliOutputTooLargeError") throw new ProbeError("output-too-large", "CLI --version 输出异常");
      if (error.code === "ENOENT") throw new ProbeError("binary", `找不到 Antigravity CLI：${config.binaryPath}`);
      throw new ProbeError("binary", `无法运行 Antigravity CLI（${error.code ?? error.name ?? "error"}）`);
    }
    const parsed = parseVersion(out.stdout);
    try {
      assertVersion(parsed);
    } catch (error) {
      throw new ProbeError("version", error.message, { detail: { head: out.headHex } });
    }
    state.version = parsed;
    state.versionCheckedAt = clock();
    state.versionIdentity = id;
    return parsed;
  }

  // ---- 熔断 ------------------------------------------------------------
  async function tripSpent(identity, reason, fields) {
    spent = { identity, at: clock(), reason, fields: fields ?? [] };
    state.lastError = { kind: "spent", at: clock(), message: "疑似消耗额度，已熔断" };
    await store.patch({ spent });
  }

  function spentError() {
    return new ProbeError(
      "spent",
      `上一次读取疑似消耗了额度（${spent.reason}）。请先在 Antigravity 官方界面确认额度消耗情况，再人工执行：node scripts/reset-spent.mjs --force`,
      { reason: spent.reason, fields: spent.fields, at: new Date(spent.at).toISOString() },
    );
  }

  // ---- 一次真实读取 ------------------------------------------------------
  async function performRead() {
    await ensureLoaded();
    if (disposed) throw new ProbeError("cli", "额度源已停止");
    await assertSeparatePaths(sourceAcpDir(), sandboxDirs.sandbox);
    const id = await fileIdentity(config.binaryPath);
    if (spent && spent.identity === id) throw spentError();
    await checkVersion(id);
    if (disposed) throw new ProbeError("cli", "额度源已停止");

    if (!config.authCopy) {
      throw new ProbeError(
        "not-configured",
        "已关闭登录副本（authCopy=false）：额度源不会改用 C: 上的原始登录，因此停止读取",
      );
    }
    const acpDir = sourceAcpDir();
    const before = await authIdentity(acpDir);
    if (!(await sourceHasToken(acpDir))) {
      throw new ProbeError("auth", "T3 里的这个 Antigravity 实例当前没有登录令牌（可能已退出登录），请先在 T3 里登录", {
        reason: "missing-token",
      });
    }

    let copy;
    try {
      copy = await syncAuthCopy({ sourceAcpDir: acpDir, sandboxDirs, lock, acl: config.acl });
    } catch (error) {
      if (error instanceof AuthSourceError) {
        throw new ProbeError(error.reason === "acl" ? "acl" : "auth", error.message, { reason: error.reason });
      }
      throw new ProbeError("auth", `准备登录副本失败（${error.code ?? error.name ?? "error"}）`, {
        reason: "copy",
        detail: { syscall: error.syscall ?? "", failure: error.code ?? "" },
      });
    }
    state.lastAcl = copy.acl ?? null;
    await ensureDirs(sandboxDirs);

    const args = [...USAGE_ARGS];
    args[args.length - 1] = secs(Math.max(5000, config.runTimeoutMs - 8000));

    let out;
    const runStarted = clock();
    if (disposed) throw new ProbeError("cli", "额度源已停止");
    // Write ahead: a crash or failed final write must leave a durable blocker.
    // Do not start /usage until this record has reached disk.
    await tripSpent(id, "unconfirmed-run", []);
    if (disposed) {
      await store.patch({ spent: null });
      spent = null;
      throw new ProbeError("cli", "额度源已停止");
    }
    try {
      out = await guarded(config.binaryPath, args, {
        env: envFor(sandboxDirs),
        cwd: sandboxDirs.sandbox,
        timeoutMs: config.runTimeoutMs,
        killGraceMs: config.killGraceMs,
        maxOutputBytes: config.maxOutputBytes,
        quietMs: config.quietMs,
      });
    } catch (error) {
      state.lastRun = {
        ms: clock() - runStarted,
        endedBy: error.snapshot?.endedBy ?? "error",
        stdoutBytes: error.snapshot?.stdoutBytes ?? 0,
      };
      if (error.name === "CliTimeoutError") {
        throw new ProbeError("timeout", error.message, {
          reason: "timeout",
          detail: { ms: state.lastRun.ms, stdoutBytes: state.lastRun.stdoutBytes, head: error.snapshot?.headHex ?? "" },
        });
      }
      if (error.name === "CliOutputTooLargeError") throw new ProbeError("output-too-large", error.message);
      throw new ProbeError("cli", `CLI 运行失败（${error.code ?? error.name ?? "error"}）`);
    }
    state.lastHeadHex = out.headHex;
    // 只记耗时与体积，便于分清「网络慢」和「进程收尾慢」；不含任何原文。
    state.lastRun = { ms: out.durationMs ?? clock() - runStarted, endedBy: out.endedBy, stdoutBytes: out.stdoutBytes };

    let groups;
    try {
      groups = checkUsageEnvelope(out.stdout);
    } catch (error) {
      if (error instanceof SpentUsageError) {
        await tripSpent(id, error.detail.reason ?? "tokens", error.detail.fields);
        throw new ProbeError("spent", "CLI 这次 /usage 不能证明「零消耗」，已停止自动读取", {
          reason: error.detail.reason ?? "tokens",
          detail: error.detail,
        });
      }
      if (error instanceof UsageFormatError) {
        throw new ProbeError("output", error.message, {
          reason: error.reason,
          detail: { ...error.detail, exitCode: out.code, stdoutBytes: out.stdoutBytes, stderrBytes: out.stderrBytes, head: out.headHex },
        });
      }
      throw new ProbeError("output", "读取结果无法解析", { reason: "unknown" });
    }

    // A valid zero-consumption envelope is the only automatic release of the guard.
    await store.patch({ spent: null });
    spent = null;
    state.lastError = null;

    // 读完之后再算一次身份：变了说明期间 T3 换了账号/退出/刷新令牌，这份结果不能当成当前账号的。
    const after = await authIdentity(acpDir);
    if (after !== before) {
      throw new ProbeError("auth", "读取期间 T3 的登录状态发生了变化（换账号或退出/刷新），本次结果已丢弃，稍后重试", {
        reason: "auth-changed",
      });
    }
    const match = await copyMatchesSource({ sourceAcpDir: acpDir, sandboxDirs });

    let converted;
    try {
      converted = toWindows(groups, config.lang);
    } catch (error) {
      throw new ProbeError("output", error.message, { reason: error.reason ?? "empty", detail: error.detail ?? {} });
    }

    state.lastOkAt = clock();
    state.lastError = null;
    const summary = {
      windows: converted.windows,
      skipped: converted.skipped,
      identity: before,
      copyRefreshed: !match.fresh, // CLI 可能在副本里刷新过令牌；来源文件没动
      acl: copy.acl ?? null,
      at: clock(),
      version: state.version,
      run: state.lastRun,
      authFiles: AUTH_FILES.length,
    };
    await store.patch({
      lastOk: { at: new Date(summary.at).toISOString(), identity: before, windowIds: summary.windows.map((w) => w.id) },
    });
    return summary;
  }

  function readOnce() {
    if (disposed) return Promise.reject(new ProbeError("cli", "额度源已停止"));
    const reading = performRead();
    activeReads.add(reading);
    reading.then(() => activeReads.delete(reading), () => activeReads.delete(reading));
    return reading;
  }

  return {
    state,
    readOnce,
    store,
    get spent() {
      return spent;
    },
    clearSpent: async () => {
      spent = null;
      loaded = true;
      await store.patch({ spent: null });
      return null;
    },
    /** 登录来源当前的身份（不打印内容），用于 /status 与账号变化检测。 */
    async identity() {
      return identityOf();
    },
    /**
     * 停用：先收 CLI 子进程树，再删沙箱里的认证副本。
     * 返回值如实说明副本到底删没删（旧版吞掉错误后仍报告成功）。
     * 注意：不删日志目录，日志里没有任何凭据或 CLI 原文。
     */
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      disposal = (async () => {
        const snapshot = [...children];
        children.clear();
        const killed = await Promise.all(
          snapshot.map((c) =>
            import("./proc.mjs").then((m) => m.killTree(c, { graceMs: config.killGraceMs }).then(() => true, () => false)),
          ),
        );
        await Promise.allSettled([...activeReads]);
        let sandboxRemoved = false;
        try {
          await assertSeparatePaths(sourceAcpDir(), sandboxDirs.sandbox);
          await safeRemove(sandboxDirs.sandbox);
          sandboxRemoved = true;
        } catch {
          sandboxRemoved = false;
        }
        return { killedChildren: killed.filter(Boolean).length, sandboxRemoved };
      })();
      return disposal;
    },
    children,
    platform,
    readEntry,
  };
}
