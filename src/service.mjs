// 后台服务入口：加载配置 → 先监听 127.0.0.1 → 再起后台读取器（首次读取在后台跑）。
// 由 scripts/start.mjs 用隐藏窗口拉起；写 data/service.json 供 status/stop 精确识别本服务。
//
// 顺序很重要：旧版先建 reader（createReader 会立刻踢一次 CLI），再 listen。
// 端口被占用时 CLI 已经跑过一次，白花 6 秒、还可能留下进程。现在端口错了就直接退出，
// 一个 CLI 都不会起。
//
// 退出约定：
//   - POST /__shutdown（scripts/stop.mjs 用）或 SIGINT/SIGTERM：收 CLI 子进程树、清认证副本、删 pid 文件后退出。
//   - 端口被占用：直接退出；此时还没起过 CLI。

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_DIR, LOG_DIR, PROJECT_ROOT, SANDBOX_DIR, STATE_DIR, loadConfig, redactConfig, sandboxDirs } from "./config.mjs";
import { describeNetworkEnv } from "./env.mjs";
import { createLock } from "./lock.mjs";
import { createReader } from "./reader.mjs";
import { createServer, listen } from "./server.mjs";
import { acquireRuntimeLease } from "./runtime-lease.mjs";

const PID_FILE = path.join(DATA_DIR, "service.json");
const ENTRY = fileURLToPath(import.meta.url);

/** 解析 `--port 8731` / `--port=8731` / `--token xxx`（也可用 AGY_QUOTA_TOKEN）。 */
export function parseArgs(argv, base = process.env) {
  const overrides = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port") overrides.port = Number(argv[++i]);
    else if (a.startsWith("--port=")) overrides.port = Number(a.slice(7));
    else if (a === "--token") overrides.token = argv[++i] ?? "";
    else if (a.startsWith("--token=")) overrides.token = a.slice(8);
  }
  if (overrides.token === undefined && typeof base.AGY_QUOTA_TOKEN === "string" && base.AGY_QUOTA_TOKEN) {
    overrides.token = base.AGY_QUOTA_TOKEN;
  }
  return overrides;
}

export async function start({ overrides = {}, onListening = () => {} } = {}) {
  const config = await loadConfig({ overrides });
  await fs.mkdir(LOG_DIR, { recursive: true });
  await fs.mkdir(STATE_DIR, { recursive: true });
  const logFile = path.join(LOG_DIR, "service.log");
  const log = async (line) => {
    const text = `${new Date().toISOString()} ${line}\n`;
    process.stdout.write(text);
    // 日志只有状态与脱敏后的错误摘要，不含凭据与 CLI 原文。
    await fs.appendFile(logFile, text).catch(() => {});
  };

  const dirs = sandboxDirs(SANDBOX_DIR);
  const lock = createLock({ name: "cli-sandbox" });
  let reader = null;
  let server = null;
  let timer = null;
  let shutdownTask = null;
  let releaseLease = null;
  let ownsPidFile = false;
  let shutdownRequested = false;
  let finishInitialization;
  const initialized = new Promise((resolve) => { finishInitialization = resolve; });
  let exitResolve;
  const exited = new Promise((resolve) => {
    exitResolve = resolve;
  });
  const shutdown = (signal) => {
    shutdownRequested = true;
    if (shutdownTask) return shutdownTask;
    shutdownTask = (async () => {
      reader?.disposeWatcher();
      const pendingCleanup = reader?.stop().catch(() => null);
      await initialized;
      if (timer) clearInterval(timer);
      timer = null;
      await log(`收到 ${signal}，正在停止`);
      // 先断开 HTTP（不排队等 keep-alive），再停止读取器（收 CLI 子进程树 + 清认证副本）。
      try {
        server?.closeAllConnections?.();
        server?.close();
      } catch {
        /* 已经关了 */
      }
      let cleanup = null;
      if (pendingCleanup) cleanup = await pendingCleanup;
      else if (reader) {
        reader.disposeWatcher();
        cleanup = await reader.stop().catch(() => null);
      }
      if (ownsPidFile) await fs.rm(PID_FILE, { force: true }).catch(() => {});
      await releaseLease?.();
      await log(
        cleanup
          ? `已停止：收了 ${cleanup.killedChildren} 个 CLI 进程，认证副本${cleanup.sandboxRemoved ? "已删除" : "未能删除（请检查占用）"}`
          : "已停止",
      );
      exitResolve?.("shutdown");
    })();
    return shutdownTask;
  };

  // 1) 先监听。端口不对就抛错退出，此时一个 CLI 都没起。
  const candidate = createServer({
    token: config.token,
    log: (m) => void log(m),
    reader: {
      // 监听完成前 reader 还不存在：给一层转发，避免 500 或提前踢 CLI。
      usage: () => (!shutdownRequested && reader ? reader.usage() : { ok: false, ageMs: null, reason: shutdownRequested ? "正在停止" : "正在启动", body: { version: 1, accounts: [] } }),
      status: () => (reader ? reader.status() : { version: 1, state: "cold", usageHttpStatus: 503, refreshing: true }),
      verify: () => !shutdownRequested && reader?.verify(),
      kick: () => !shutdownRequested && reader?.kick(),
    },
    onShutdown: () => void shutdown("http"),
  });
  try {
    await listen(candidate, { host: config.host, port: config.port });
  } catch (error) {
    if (error?.code === "EADDRINUSE") {
      throw Object.assign(new Error(`端口 ${config.port} 已被占用（可能已经有一个额度源在运行，或别的程序占着）。未启动 CLI 进程。`), {
        code: "EADDRINUSE",
        port: config.port,
      });
    }
    throw error;
  }
  server = candidate;

  try {
    releaseLease = await acquireRuntimeLease();

    // 2) 监听成功后才起读取器，并立刻在后台读一次。
    if (!shutdownRequested) {
      reader = createReader(config, { sandboxDirs: dirs, stateFile: path.join(STATE_DIR, "probe.json"), log: (m) => void log(m) });
      reader.kick({ force: true });
    }

    const info = {
      pid: process.pid,
      entry: ENTRY,
      projectRoot: PROJECT_ROOT,
      host: config.host,
      port: config.port,
      url: `http://${config.host}:${config.port}/usage`,
      statusUrl: `http://${config.host}:${config.port}/status`,
      startedAt: new Date().toISOString(),
      node: process.execPath,
      tokenRequired: Boolean(config.token),
      networkEnv: describeNetworkEnv(process.env), // 只有变量名，没有值
      config: redactConfig(config),
    };
    await fs.writeFile(PID_FILE, `${JSON.stringify(info, null, 2)}\n`);
    ownsPidFile = true;
    await log(`额度源已监听 ${info.url}（仅回环）；网络变量 ${info.networkEnv.join(",") || "无"}`);

    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("unhandledRejection", (error) => void log(`未处理的拒绝：${error?.message ?? error}`));
    process.on("uncaughtException", (error) => {
      void log(`未捕获异常：${error?.message ?? error}`).then(() => shutdown("uncaughtException"));
    });
    process.on("SIGHUP", () => void shutdown("SIGHUP"));

    // 定时刷新只在本进程存活时进行；0 表示只按 T3 拉取时刷新。
    if (!shutdownRequested && config.refreshIntervalMs > 0) {
      // 定时刷新需要更新仍有效的缓存；否则一次检查跳过后，要等下一个周期才读，
      // 会让 T3 在缓存过期后的整段时间里只能收到 503。
      // kick 自己仍然负责合并在飞请求，并阻止错误退避/熔断期间的自动重试。
      timer = setInterval(() => reader.kick({ force: true }), config.refreshIntervalMs);
      timer.unref?.();
    }

    finishInitialization();
    onListening(info);
    return { server, reader, config, log, lock, shutdown, exited };
  } catch (error) {
    finishInitialization();
    await shutdown("startup-error");
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === ENTRY) {
  start({ overrides: parseArgs(process.argv.slice(2)) })
    .then(({ exited }) => exited)
    .then(async () => {
      process.exit(0);
    })
    .catch(async (error) => {
      const message = `启动失败：${error?.message ?? error}`;
      process.stderr.write(`${message}\n`);
      await fs.mkdir(LOG_DIR, { recursive: true }).catch(() => {});
      await fs.appendFile(path.join(LOG_DIR, "service.log"), `${new Date().toISOString()} ${message}\n`).catch(() => {});
      process.exit(error?.code === "EADDRINUSE" ? 3 : 1);
    });
}
