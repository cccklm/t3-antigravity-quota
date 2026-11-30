// 假 CLI：先起一个长命子进程并写下它的 pid，然后自己输出 JSON 但不退出。
// 用来验证早退时整棵树都被收掉（taskkill /T）。
import { spawn } from "node:child_process";
import fs from "node:fs";

const marker = process.argv[2];
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
fs.writeFileSync(marker, String(child.pid));
process.stdout.write('{"status": "SUCCESS", "num_turns": 0}\n');
setInterval(() => {}, 1000);
