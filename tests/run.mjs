// 统一跑一遍测试：node tests/run.mjs 或 npm test。
// 只做本机能离线跑的检查（不联网、不用真实 CLI、不读 C: 上的登录文件）。

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findServiceProcesses } from "../scripts/lib/process.mjs";

// 生命周期测试使用项目的运行时目录，不能与正在运行的额度服务共用。
const preflightStarted = Date.now();
if ((await findServiceProcesses()).length > 0) {
  console.error("请先运行 node scripts/stop.mjs，再执行测试；测试结束后可重新启动服务。");
  process.exit(2);
}
process.stdout.write(`Process ownership preflight passed (${Date.now() - preflightStarted}ms).\n`);

const here = path.dirname(fileURLToPath(import.meta.url));
const files = ["unit", "contract", "service", "authcopy", "portability", "release", "security"];
let failed = 0;
for (const name of files) {
  const file = path.join(here, `${name}.test.mjs`);
  process.stdout.write(`\n== ${name} ==\n`);
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [file], { stdio: "inherit", cwd: path.dirname(here) });
    child.on("close", (c) => resolve(c));
  });
  if (code !== 0) failed++;
}
process.stdout.write(failed ? `\n${failed} 组测试失败\n` : "\n全部通过\n");
process.exitCode = failed ? 1 : 0;
