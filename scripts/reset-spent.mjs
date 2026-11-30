// 人工解除「疑似消耗额度」的熔断。
// 什么时候用：/status 里出现 spent，或 /usage 一直 503 且日志写着「疑似消耗额度 / 不足以证明零消耗」。
// 前提：你先去 Antigravity 官方界面确认这次没有真的消耗额度（或可以接受这次的消耗）。
// 用法: node scripts/reset-spent.mjs [--force] [--json]
//   不带 --force 只打印现状和说明，不改任何文件。

import fs from "node:fs/promises";
import path from "node:path";
import { STATE_DIR } from "../src/config.mjs";
import { acquireRuntimeLease } from "../src/runtime-lease.mjs";
import { createStateStore } from "../src/probe.mjs";

const stateFile = path.join(STATE_DIR, "probe.json");
const force = process.argv.includes("--force");
const asJson = process.argv.includes("--json");

let state = {};
try {
  state = JSON.parse(await fs.readFile(stateFile, "utf8"));
} catch {
  state = {};
}

if (!state.spent) {
  if (asJson) console.log(JSON.stringify({ spent: null, changed: false }, null, 2));
  else console.log("没有熔断记录，无需重置。");
  process.exit(0);
}

const spentInfo = { reason: state.spent.reason, at: state.spent.at, fields: state.spent.fields ?? [] };
if (!force) {
  if (asJson) console.log(JSON.stringify({ spent: spentInfo, changed: false, hint: "确认没消耗后加 --force" }, null, 2));
  else {
    console.log(`当前熔断：${spentInfo.reason}（${new Date(spentInfo.at).toISOString()}）`);
    console.log("重置会允许额度源再次自动运行 Antigravity CLI。请先在官方界面核对额度消耗。");
    console.log("如确认，重新执行：node scripts/reset-spent.mjs --force");
  }
  process.exit(0);
}

const releaseLease = await acquireRuntimeLease();
try {
  const store = createStateStore(stateFile);
  const current = await store.load();
  if (JSON.stringify(current.spent) !== JSON.stringify(state.spent)) {
    throw new Error("熔断记录已变化，请重新查看并核实最新事件后再重置。");
  }
  state = await store.patch({ spent: null, resetAt: new Date().toISOString() });

  const payload = {
    spent: null,
    changed: true,
    at: state.resetAt,
    hint: "下次 node scripts/start.mjs 会重新读取。",
  };
  if (asJson) console.log(JSON.stringify(payload, null, 2));
  else {
    console.log(`已清除熔断记录：${stateFile}`);
    console.log(payload.hint);
  }
} finally { await releaseLease(); }
