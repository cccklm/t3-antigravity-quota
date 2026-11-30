// 停止额度源：只停本服务（pid 文件 + 命令行校验），并清理 D: 沙箱里的认证副本。
// 用法: node scripts/stop.mjs [--token <bearer>] [--json]
// 绝不按进程名批量杀 node/agy。
// 退出码：0 已停止（或本来就没在跑）；1 停不掉 / 认证副本清不掉。

import fs from "node:fs/promises";
import { LOG_DIR, SANDBOX_DIR } from "../src/config.mjs";
import { safeRemove } from "../src/safe-path.mjs";
import { bearerFor, readPidFile, stopService, PID_FILE } from "./lib/process.mjs";
import { acquireRuntimeLease } from "../src/runtime-lease.mjs";

const asJson = process.argv.includes("--json");
const info = await readPidFile();
const result = await stopService({ secret: bearerFor(info) });

// 兜底清理认证副本：服务自己会清，这里再确认一次（路径经过 safe-path 校验，只允许项目 data 之内）。
let copy = { removed: false, error: null };
try {
  if (!result.stopped && result.pids?.length) throw new Error("服务仍在运行或身份无法确认，未清理认证副本");
  const releaseLease = await acquireRuntimeLease();
  try {
    const current = await readPidFile();
    if (current && JSON.stringify(current) !== JSON.stringify(info)) throw new Error("PID 记录已变化，未清理新实例的记录或沙箱");
    copy.removed = await safeRemove(SANDBOX_DIR);
    if (current) await fs.rm(PID_FILE, { force: true });
  }
  finally { await releaseLease(); }
} catch (error) {
  copy.error = error.message;
}

const payload = {
  stopped: result.stopped,
  graceful: Boolean(result.graceful),
  reason: result.reason,
  pids: result.pids ?? [],
  sandboxRemoved: copy.removed || copy.error === null, // 已被服务删掉也算清干净
  sandboxError: copy.error,
  logDir: LOG_DIR,
};
if (asJson) console.log(JSON.stringify(payload, null, 2));
else {
  console.log(result.stopped ? `已停止：${result.reason}（pid=${payload.pids.join(",") || "-"}）` : `没有在运行：${result.reason}`);
  if (copy.error) console.error(`清理认证副本被拒绝：${copy.error}`);
  else console.log(copy.removed ? `已清理认证副本：${SANDBOX_DIR}` : "认证副本已不存在");
  console.log(`日志目录：${LOG_DIR}`);
}
// 真正反映结果：服务没停掉，或认证副本删不掉，都算失败。
process.exitCode = result.stopped || result.pids.length === 0 ? (copy.error ? 1 : 0) : 1;
