// 控制台代码页问题：Windows 的 cmd/系统工具输出默认是本地代码页（本机 936）。
// Node 的 execFile 默认按 UTF-8 解，中文会变成替换字符 —— 之前 stop/start/status 里打印出来的
// 乱码就是这么来的。这里统一用「逐字节收 + 按代码页解」的方式读，脚本输出就是正常中文。

import { execFile } from "node:child_process";
import { toolEnv } from "../../src/env.mjs";

/** 把 latin1 逐字节字符串按指定代码页解开；解不开就原样返回。 */
export function decodeConsole(text, encoding = "gbk") {
  const s = String(text ?? "");
  if (!/[\x80-\xff]/.test(s)) return s;
  try {
    // 先还原成字节再按代码页解：node 的 latin1 解码是逐字节的，不会丢信息。
    return new TextDecoder(encoding).decode(Buffer.from(s, "latin1"));
  } catch {
    return s;
  }
}

/** 跑一次外部命令，返回 { code, text }（text 已按代码页解好）。 */
export function run(file, args, { timeout = 30_000, encoding = "gbk" } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 8 << 20, encoding: "latin1", env: toolEnv(process.env) }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
        failure: error ? (error.killed ? "timeout" : typeof error.code === "string" ? error.code : `exit-${error.code ?? "unknown"}`) : null,
        text: decodeConsole(`${stdout ?? ""}${stderr ?? ""}`, encoding),
      });
    });
  });
}
