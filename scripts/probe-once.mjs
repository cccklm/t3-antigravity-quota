// 用真实 CLI 跑一次读取（不启动 HTTP 服务），输出脱敏摘要。
// 用法: node scripts/probe-once.mjs [--json] [--timeout <秒>] [--keep]
//   --keep  读完后保留沙箱（只为人工看 CLI 日志；日志里没有凭据，但沙箱里有认证副本）
// 不加 --keep 时按 dispose 规则删掉沙箱里的认证副本。

import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR, LOG_DIR, STATE_DIR, loadConfig, sandboxDirs } from "../src/config.mjs";
import { describeNetworkEnv } from "../src/env.mjs";
import { createProbe } from "../src/probe.mjs";
import { safeRemove } from "../src/safe-path.mjs";
import { acquireRuntimeLease } from "../src/runtime-lease.mjs";

const asJson = process.argv.includes("--json");
const keep = process.argv.includes("--keep");
const timeoutIdx = process.argv.indexOf("--timeout");
const overrides = timeoutIdx > 0 ? { runTimeoutMs: Number(process.argv[timeoutIdx + 1]) * 1000 } : {};

const config = await loadConfig({ overrides });
await fs.mkdir(LOG_DIR, { recursive: true });
const lines = [];
const log = (m) => lines.push(`${new Date().toISOString()} ${m}`);

const root = path.join(DATA_DIR, "probe-once");
const releaseLease = await acquireRuntimeLease();
let probe;
try {
  await safeRemove(root);
  const dirs = sandboxDirs(path.join(root, "sandbox"));
  probe = createProbe(config, {
    sandboxDirs: dirs,
    stateFile: path.join(STATE_DIR, "probe.json"),
    log,
  });
  const started = Date.now();
  const result = await probe.readOnce().then(
    (r) => ({ ok: true, r }),
    (error) => ({ ok: false, error }),
  );

  await fs.appendFile(path.join(LOG_DIR, "probe.log"), lines.join("\n") + (lines.length ? "\n" : "")).catch(() => {});
  const cliRun = probe.state.lastRun;
  const disposed = keep ? null : await probe.dispose();

  const summary = {
    ok: result.ok,
    elapsedMs: Date.now() - started,
    cli: { version: probe.state.version ? probe.state.version.join(".") : null, lastRun: cliRun },
    binary: config.binaryPath,
    sandboxDir: keep ? dirs.sandbox : null,
    networkEnv: describeNetworkEnv(process.env),
    disposed,
    ...(result.ok
      ? { windows: result.r.windows, skipped: result.r.skipped, copyRefreshed: result.r.copyRefreshed }
      : {
          error: { kind: result.error.kind, reason: result.error.reason, message: result.error.message, detail: result.error.detail },
        }),
  };

  if (asJson) console.log(JSON.stringify(summary, null, 2));
  else {
    const run = cliRun ? ` cli=${cliRun.ms}ms/${cliRun.endedBy}` : "";
    console.log(`ok=${summary.ok} elapsed=${summary.elapsedMs}ms${run} version=${summary.cli.version}`);
    console.log(`网络变量（只有名字）：${summary.networkEnv.join(",") || "无"}`);
    if (summary.error) console.log(`error[${summary.error.kind}${summary.error.reason ? "/" + summary.error.reason : ""}] ${summary.error.message}`);
    for (const w of summary.windows ?? []) {
      console.log(`  ${w.id.padEnd(16)} ${w.kind.padEnd(8)} 已用 ${String(w.usedPercent).padStart(5)}%  ${w.resetsAt ?? "-"}  ${w.label}`);
    }
    if (summary.skipped && Object.keys(summary.skipped).length) console.log(`跳过：${JSON.stringify(summary.skipped)}`);
    if (disposed) console.log(`已清理认证副本=${disposed.sandboxRemoved}`);
  }
  process.exitCode = summary.ok ? 0 : 1;
} finally {
  if (!keep) await probe?.dispose();
  await releaseLease();
}
