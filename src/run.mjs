// 跑一次 CLI：开局一个、超时/超长时收整棵进程树；不发窗口；不把原始输出落盘。
//
// 为什么不是「等进程自己退出」：agy 1.5.16 的 `-p /usage --output-format json` 会在
//   Print mode: running slash command /usage
// 之后把 JSON 打到 stdout，但进程并不退出——它继续跑 sidecar、语言服务和后台额度刷新
//   （日志里能看到 doRefreshQuota 一直重试到 --print-timeout 结束）。
// 主控验收里 31195ms 超时就是这么来的：进程活着、stdout 早就有完整 JSON，我们却一直等到超时。
// 所以这里以「检测到这次打印的一轮已经结束」为准：
//   1) 收到退出（正常情况，部分版本会自己退）；
//   2) stderr/日志出现 idle 标记（`Print mode: ...` + usage 结果之后空闲），见 isPrintIdle；
//   3) stdout 已经是完整 JSON 且接下来 quietMs 没有新字节（JSON 就是终态，不会续写）。
// 任何一条成立都立刻收掉整棵进程树，并把已收到的字节交给解析层。
// 收树之后还要等子进程真的 close 才 resolve：调用方拿到结果就会去删/换认证副本，
// 而还在退出的 CLI 正握着副本里的文件（Windows 上会删不掉或读到半截）。

import { spawn } from "node:child_process";
import { decodeOutput, headHex } from "./decode.mjs";
import { killTree } from "./proc.mjs";

export class CliTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliTimeoutError";
  }
}

export class CliOutputTooLargeError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliOutputTooLargeError";
  }
}

/**
 * stdout 是否已经是一个「完整」的 JSON 对象。
 * 先做括号配平（便宜的快速排除），再真的 JSON.parse 一次：
 * 只看配平会把 `{"a":}`、`{"a":1,}` 这种半截/写坏的输出当成终态，
 * 于是提前收树、把本来还能补全的输出截断。配平 + 可解析才算完。
 */
export function looksCompleteJson(text) {
  const s = String(text ?? "").trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return false;
  if (!balancedObject(s)) return false;
  try {
    const value = JSON.parse(s);
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** 括号配平且停在字符串外（快速预检，不代表能解析）。 */
function balancedObject(s) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0 && !inString;
}

/**
 * 运行 CLI。返回 { code, signal, stdout, stderr, stdoutBytes, stderrBytes, headHex, endedBy, durationMs }。
 * endedBy: "exit" | "idle" | "quiet" | "timeout" | "output-too-large"
 * onSpawn(child) 让调用方登记在飞的进程，便于整体停用时一次清空。
 */
export function runCli(file, args, opts) {
  const {
    env,
    cwd,
    timeoutMs,
    maxOutputBytes = 1 << 20,
    killGraceMs = 3000,
    // 打印一轮结束后，stdout 静默多久算「不会再写了」。只在 JSON 已完整时生效。
    quietMs = 800,
    onSpawn = () => {},
    onExit = () => {},
  } = opts;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(file, args, {
        env,
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        // CLI 自己会开 HTTP/gRPC 端口（日志里是 random port），不需要新控制台窗口。
        creationFlags: process.platform === "win32" ? 0x08000000 : 0,
        // 独立进程组：非 Windows 平台按组杀，Windows 由 taskkill /T 处理子树。
        detached: process.platform !== "win32",
      });
    } catch (error) {
      reject(error);
      return;
    }
    onSpawn(child);

    const startedAt = Date.now();
    let outBytes = 0;
    let errBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let exited = false;
    let timer;
    let quietTimer;
    let idleTimer;

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(quietTimer);
      clearTimeout(idleTimer);
    };
    const snapshot = (endedBy) => ({
      code: child.exitCode,
      signal: child.signalCode,
      stdout: decodeOutput(Buffer.concat(stdoutChunks)),
      stderr: decodeOutput(Buffer.concat(stderrChunks)),
      stdoutBytes: outBytes,
      stderrBytes: errBytes,
      headHex: headHex(Buffer.concat(stdoutChunks), 4),
      endedBy,
      durationMs: Date.now() - startedAt,
    });
    // 调用方拿到结果时，子进程必须已经退出、输出已经排空。
    // 否则它可能紧接着去删/换认证副本，而还在退出的 CLI 正握着副本里的文件——
    // Windows 上就是「副本删不掉 / 下一次读取拿到半截文件」。所以先等 close，再 resolve。
    const awaitClose = (fn) => {
      if (exited) {
        fn();
        return;
      }
      let done = false;
      const once = () => {
        if (done) return;
        done = true;
        clearTimeout(guard);
        fn();
      };
      // 兜底：万一 close 因为极端的句柄继承等不到，也不能把调用方永远挂住。
      const guard = setTimeout(once, killGraceMs + 2000);
      guard.unref?.();
      child.once("close", once);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      awaitClose(() => {
        onExit(child);
        fn(value);
      });
    };
    const stop = (error, endedBy) => {
      if (settled) return;
      settled = true;
      cleanup();
      void killTree(child, { graceMs: killGraceMs }).finally(() =>
        awaitClose(() => {
          onExit(child);
          reject(Object.assign(error, { snapshot: snapshot(endedBy) }));
        }),
      );
    };
    /** 已经拿到可用的终态：收整棵进程树，等它真的退出后再按成功返回。 */
    const finishEarly = (endedBy) => {
      if (settled) return;
      const snap = snapshot(endedBy);
      settled = true;
      cleanup();
      void killTree(child, { graceMs: killGraceMs }).finally(() =>
        awaitClose(() => {
          onExit(child);
          resolve(snap);
        }),
      );
    };

    timer = setTimeout(() => {
      stop(new CliTimeoutError(`CLI 超过 ${Math.round(timeoutMs / 1000)} 秒没有给出结果，已结束它的进程树`), "timeout");
    }, timeoutMs);

    const armQuiet = () => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        if (!settled && looksCompleteJson(Buffer.concat(stdoutChunks).toString("utf8"))) finishEarly("quiet");
      }, quietMs);
      quietTimer.unref?.();
    };

    // stderr 上的 idle 标记：CLI 打完一轮后会出现这类行（不回显整行，只匹配分类）。
    const PRINT_IDLE = /Print mode: (?:command finished|waiting for input|idle|done)/i;
    const armIdle = (text) => {
      if (!PRINT_IDLE.test(text)) return;
      if (idleTimer) return;
      idleTimer = setTimeout(() => {
        if (!settled && outBytes > 0) finishEarly("idle");
      }, 150);
      idleTimer.unref?.();
    };

    const collect = (which) => (chunk) => {
      if (settled) return;
      if (which === "out") {
        stdoutChunks.push(chunk);
        outBytes += chunk.length;
      } else {
        stderrChunks.push(chunk);
        errBytes += chunk.length;
      }
      if (outBytes + errBytes > maxOutputBytes) {
        stop(new CliOutputTooLargeError("CLI 输出超过上限，已结束它的进程树"), "output-too-large");
        return;
      }
      if (which === "out") armQuiet();
      else armIdle(decodeOutput(chunk));
    };
    child.stdout?.on("data", collect("out"));
    child.stderr?.on("data", collect("err"));
    child.on("error", (error) => {
      finish(reject, error.code === "ENOENT" ? Object.assign(new Error(`找不到 Antigravity CLI：${file}`), { code: "ENOENT" }) : error);
    });
    child.on("close", () => {
      exited = true;
      if (settled) return;
      // 按字节缓冲，最后统一解码：万一输出是多字节编码，按块 toString 会切坏字符。
      settled = true;
      cleanup();
      onExit(child);
      resolve(snapshot("exit"));
    });
  });
}
