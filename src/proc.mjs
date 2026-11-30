// 进程树工具：Windows 用 taskkill /T 收掉整棵树，其他平台杀进程组。
// 为什么要整棵树：agy 会起子进程（sidecar、工具命令），只杀父进程会留下攥着输出管道的后代，
// 让我们这边的 close 永远等不到、或者把额度读取拖成僵尸。

import { spawn } from "node:child_process";

/** 异步杀掉一个进程和它的子树；永不抛错。 */
export function killTree(child, { graceMs = 3000 } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const pid = child.pid;
  if (!pid) return Promise.resolve();
  if (process.platform === "win32") {
    // /T 收子树，/F 强制结束：CLI 不响应 CTRL_BREAK，没有更温和的公开手段。
    return new Promise((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        killer.kill("SIGKILL");
        resolve();
      }, graceMs);
      killer.on("error", () => {
        clearTimeout(timer);
        try { child.kill("SIGKILL"); } catch {}
        resolve();
      });
      killer.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return new Promise((resolve) => {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {}
    const timer = setTimeout(() => {
      try { process.kill(-pid, "SIGKILL"); } catch {}
      resolve();
    }, graceMs);
    timer.unref?.();
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
