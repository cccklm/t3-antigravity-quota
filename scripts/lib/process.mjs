// 进程识别与精确清理。
// 只认「我们自己启动的那个 node 进程」：pid 文件 + 命令行里包含本项目的 service.mjs 绝对路径。
// 绝不按进程名批量杀 node/agy —— 用户的 T3、其它 agy 会话必须毫发无损。
//
// bearer：服务配了 token 时，/usage、/status、/__shutdown 都要带 Authorization，
// 否则 stop 会拿到 401、status 只会看到 401 -> 旧版把这两种情况当成「没有服务」。

import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { run as runTool } from "./console.mjs";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SERVICE_ENTRY = path.join(PROJECT_ROOT, "src", "service.mjs");
export const PID_FILE = path.join(PROJECT_ROOT, "data", "service.json");

/** 跑一次外部命令，拿 stdout 文本（不抛错；按系统代码页解码）。 */
function run(file, args, options = {}) {
  return runTool(file, args, options);
}

/** 列出所有进程的 pid/ppid/name/命令行（PowerShell CIM，不依赖 WMIC）。 */
export async function processTable(query = run) {
  const ps = [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate -OperationTimeoutSec 60 | Select-Object ProcessId,ParentProcessId,Name,CommandLine,CreationDate | ConvertTo-Json -Compress -Depth 3",
  ];
  // A hosted Windows runner's first PowerShell/CIM startup can exceed 30 seconds.
  const { code, text, failure } = await query("powershell.exe", ps, { encoding: "utf-8", timeout: 90_000 });
  if (code !== 0 || !text.trim()) {
    const reason = ["timeout", "ENOENT", "EACCES", "EPERM", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"].includes(failure)
      ? failure : code === 0 ? "empty-output" : `exit-${Number.isInteger(code) ? code : "unknown"}`;
    throw new Error(`无法核实进程表，未执行停止或清理（${reason}）`);
  }
  try {
    const parsed = JSON.parse(text);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    if (!rows.every((row) => row && Number.isInteger(row.ProcessId) && row.ProcessId >= 0)) throw new Error();
    return rows;
  } catch {
    throw new Error("进程表输出无法解析，未执行停止或清理");
  }
}

/**
 * 命令行里是否指向本项目的 service.mjs（大小写不敏感）。
 * 兼容两种：绝对路径（start.mjs 拉起时的样子）和「工作目录 = src 时的相对路径 src/service.mjs」
 * （手工在前台跑出来的样子）。只认这两种，别的 node 进程一律不碰。
 */
export function commandIsOurService(cmd) {
  const match = /^(?:"[^"]+"|[^\s"]+)\s+(?:"([^"]+)"|([^\s"]+))(?:\s|$)/.exec(String(cmd ?? ""));
  const entry = match?.[1] ?? match?.[2];
  return Boolean(entry && path.isAbsolute(entry) &&
    path.resolve(entry).toLowerCase() === SERVICE_ENTRY.toLowerCase());
}

/** pid 是否就是我们这个服务。 */
export async function isOurService(pid, table) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const rows = table ?? (await processTable());
  const row = rows.find((r) => r.ProcessId === pid);
  if (!row) return false;
  const name = String(row.Name ?? "");
  return commandIsOurService(row.CommandLine) && /^node(\.exe)?$/i.test(name);
}

/** 找出所有属于本服务的进程（正常情况下 1 个；残留的孤儿也算）。 */
export async function findServiceProcesses(table) {
  const rows = table ?? (await processTable());
  return rows.filter((r) => /^node(\.exe)?$/i.test(String(r.Name ?? "")) && commandIsOurService(r.CommandLine));
}

/** 读 pid 文件；不存在或解析失败返回 null。 */
export async function readPidFile(file = PID_FILE) {
  try {
    const info = JSON.parse(await fs.readFile(file, "utf8"));
    return info && typeof info === "object" ? info : null;
  } catch {
    return null;
  }
}

/** token：命令行 --token / 环境变量 AGY_QUOTA_TOKEN / 配置文件。 */
export function bearerFor(info, argv = process.argv.slice(2), env = process.env, configFile = path.join(PROJECT_ROOT, "config.json")) {
  const i = argv.indexOf("--token");
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith("--token="));
  if (eq) return eq.slice(8);
  if (env.AGY_QUOTA_TOKEN) return env.AGY_QUOTA_TOKEN;
  try {
    const config = JSON.parse(readFileSync(configFile, "utf8").replace(/^\uFEFF/, ""));
    if (typeof config.token === "string" && config.token) return config.token;
  } catch { /* No local bearer configured. */ }
  return info?.config?.token && info.config.token !== "<已设置>" ? info.config.token : "";
}

function headers(secret) {
  return secret ? { authorization: `Bearer ${secret}` } : {};
}

/** 发一个 HTTP 请求，返回 { status, body, error, elapsed }。 */
export function httpJson(url, { method = "GET", timeoutMs = 3000, secret = "" } = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    const req = http.request(url, { method, timeout: timeoutMs, headers: headers(secret) }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body = null;
        try {
          body = JSON.parse(text);
        } catch {
          body = text.slice(0, 200);
        }
        resolve({ status: res.statusCode, body, elapsed: Date.now() - started });
      });
    });
    req.on("error", (error) => resolve({ status: 0, error: error.code ?? error.message, elapsed: Date.now() - started }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ status: 0, error: "timeout", elapsed: Date.now() - started });
    });
    req.end();
  });
}

/** 当前服务状态：{ running, info, reason }。 */
export async function serviceStatus({ file = PID_FILE, getTable = processTable } = {}) {
  const info = await readPidFile(file);
  if (!info) return { running: false, info: null, reason: "没有 pid 文件（服务未启动或已停止）" };
  const table = await getTable();
  const ok = await isOurService(info.pid, table);
  if (!ok) return { running: false, uncertain: table.some((row) => row.ProcessId === info.pid), info, reason: `pid ${info.pid} 不是本服务（进程已退出或 pid 被复用）` };
  return { running: true, info, reason: "" };
}

/** 向服务发一个内部关闭请求（服务必须支持 POST /__shutdown）。 */
export function requestShutdown(info, { secret = "", timeoutMs = 2000 } = {}) {
  return httpJson(`http://${info.host ?? "127.0.0.1"}:${info.port}/__shutdown`, { method: "POST", timeoutMs, secret }).then(
    (r) => r.status === 200 || r.status === 0, // 服务可能先回 200 再断开；连接错也算「已发出」
  );
}

/**
 * 停掉本服务及其子树。
 * 第一步让服务自己收尾（清认证副本、删 pid 文件）；收不掉再 taskkill /T /F 精确针对这一个 pid。
 * 绝不按进程名匹配。
 */
export async function stopService({ file = PID_FILE, timeoutMs = 15_000, secret, getTable = processTable,
  terminate = (pid) => run("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 20_000 }) } = {}) {
  const before = await serviceStatus({ file, getTable });
  const table = await getTable();
  const ours = await findServiceProcesses(table);
  if (!before.running && before.info && table.some((row) => row.ProcessId === before.info.pid)) {
    return { stopped: false, pids: [before.info.pid], reason: "pid 文件指向无法确认身份的活动进程，拒绝停止或清理沙箱" };
  }
  if (!before.running && ours.length === 0) {
    return { stopped: false, reason: before.reason, pids: [] };
  }

  const pids = ours.map((r) => r.ProcessId);
  const bearer = secret ?? bearerFor(before.info);
  let graceful = false;
  if (before.running) graceful = await requestShutdown(before.info, { secret: bearer });

  const deadline = Date.now() + (graceful ? timeoutMs : 0);
  while (graceful && Date.now() < deadline) {
    const now = await serviceStatus({ file, getTable });
    const left = await findServiceProcesses(await getTable());
    if (!now.running && left.length === 0) return { stopped: true, pids, graceful: true, reason: "服务已自行退出并清理了认证副本" };
    await sleep(200);
  }

  for (const pid of pids) {
    const expected = ours.find((row) => row.ProcessId === pid);
    const fresh = (await getTable()).find((row) => row.ProcessId === pid);
    if (!fresh) continue;
    if (!(await isOurService(pid, [fresh])) || !expected.CreationDate || fresh.CreationDate !== expected.CreationDate) {
      return { stopped: false, pids, reason: "进程身份已改变，拒绝强制停止或清理沙箱" };
    }
    await terminate(pid);
  }
  for (let i = 0; i < 24; i++) {
    const left = await findServiceProcesses(await getTable());
    if (left.length === 0) {
      return { stopped: true, pids, graceful: false, reason: "已强制结束本服务的进程树（服务没能自己收尾）" };
    }
    await sleep(250);
  }
  return { stopped: false, pids, reason: `进程 ${pids.join(",")} 仍在运行，请手动检查` };
}

/** 端口是否空闲（绑一下立刻释放）。 */
export function portFree(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
