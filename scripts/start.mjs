// 后台启动额度源：隐藏窗口拉起 node src/service.mjs，等它把自己的 pid 文件写出来。
// 用法: node scripts/start.mjs [--port 8731] [--token <bearer>] [--json]
// 退出码：0 已启动（或本来就在跑）；1 启动失败；3 端口被占用（此时不会留下 CLI 进程）。
//
// 要点：
// - --port/--token 必须真的传给子进程（旧版只用来做端口预检，服务仍按配置文件的端口监听）。
// - 不设端口预检的「先起服务再说」：端口检查在 service.mjs 里做，检查失败时一个 CLI 都不会起。

import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { LOG_DIR, loadConfig } from "../src/config.mjs";
import { parseArgs } from "../src/service.mjs";
import { SERVICE_ENTRY, portFree, readPidFile, serviceStatus, sleep } from "./lib/process.mjs";

const asJson = process.argv.includes("--json");
const overrides = parseArgs(process.argv.slice(2));

const config = await loadConfig({ overrides });
const existing = await serviceStatus();
if (existing.running) {
  const info = existing.info;
  if (asJson) console.log(JSON.stringify({ ok: true, alreadyRunning: true, pid: info.pid, url: info.url }, null, 2));
  else console.log(`额度源已经在运行：pid=${info.pid} ${info.url}`);
  process.exitCode = 0;
} else {
  if (!(await portFree(config.port))) {
    const msg = `端口 ${config.port} 被占用，未启动（不会留下 CLI 进程）。占用者：netstat -ano | findstr :${config.port}`;
    if (asJson) console.log(JSON.stringify({ ok: false, reason: "port-in-use", message: msg }, null, 2));
    else console.error(msg);
    process.exitCode = 3;
  } else {
    await fs.mkdir(LOG_DIR, { recursive: true });
    const out = await fs.open(path.join(LOG_DIR, "stdout.log"), "a");
    const err = await fs.open(path.join(LOG_DIR, "stderr.log"), "a");
    const args = [SERVICE_ENTRY];
    if (overrides.port !== undefined) args.push("--port", String(overrides.port));
    // token 走环境变量，不出现在命令行里（进程列表可见）。
    const env = { ...process.env };
    if (overrides.token !== undefined) env.AGY_QUOTA_TOKEN = overrides.token;
    const child = spawn(process.execPath, args, {
      cwd: path.dirname(SERVICE_ENTRY),
      detached: true, // 独立进程组：关掉这个终端不会带走服务
      windowsHide: true,
      stdio: ["ignore", out.fd, err.fd],
      env,
    });
    child.unref();
    await out.close();
    await err.close();

    // 等 pid 文件出现且确实是它（最多 10 秒：冷启动要加载配置、建目录再 listen）。
    let info = null;
    for (let i = 0; i < 50; i++) {
      await sleep(200);
      const saved = await readPidFile();
      if (saved && saved.pid === child.pid) {
        info = saved;
        break;
      }
      if (child.exitCode !== null) break;
    }
    if (!info) {
      const tail = await fs.readFile(path.join(LOG_DIR, "service.log"), "utf8").catch(() => "");
      const last = tail.trim().split(/\r?\n/).slice(-3).join("\n");
      const portBusy = /已被占用/.test(last);
      if (asJson) console.log(JSON.stringify({ ok: false, reason: portBusy ? "port-in-use" : "start-failed", log: last }, null, 2));
      else console.error(`${portBusy ? "端口被占用" : "启动失败"}。最近日志：\n${last || "（没有日志）"}`);
      process.exitCode = portBusy ? 3 : 1;
    } else if (asJson) {
      console.log(
        JSON.stringify({ ok: true, pid: info.pid, url: info.url, statusUrl: info.statusUrl, tokenRequired: info.tokenRequired }, null, 2),
      );
      process.exitCode = 0;
    } else {
      console.log(`已启动：pid=${info.pid} ${info.url}（仅回环；窗口隐藏）`);
      console.log(`状态页面：${info.statusUrl}${info.tokenRequired ? "（需要 bearer，用 node scripts/status.mjs）" : ""}`);
      console.log("注意：首次读取要跑一次 Antigravity CLI（约 6 秒），期间 /usage 返回 503，属正常冷启动。");
      process.exitCode = 0;
    }
  }
}
