// 服务级测试：读者（缓存/退避/熔断/账号变化）、真实服务生命周期、假 CLI 的进程收尾。
// 不联网、不读 C: 上的登录文件；假 CLI 是 tests/fixtures 里的脚本，用当前 node 跑。

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_DIR, sandboxDirs, validate, DEFAULT_CONFIG } from "../src/config.mjs";
import { createReader } from "../src/reader.mjs";
import { ProbeError } from "../src/probe.mjs";
import { runCli, CliTimeoutError, CliOutputTooLargeError } from "../src/run.mjs";
import { start, parseArgs } from "../src/service.mjs";
import { cliEnv } from "../src/env.mjs";
import { createServer as createQuotaServer, listen } from "../src/server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(here, "fixtures");
const TMP = path.join(DATA_DIR, "tests", `run-${process.pid}`);

const results = { passed: 0, failed: 0 };
const test = async (name, fn) => {
  try {
    await fn();
    results.passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (error) {
    results.failed++;
    process.stdout.write(`  FAIL ${name}\n       ${String(error?.message ?? error).split("\n")[0]}\n`);
  }
};

/**
 * 假 probe：readOnce / identity 都由测试脚本控制。
 * 注意：生产 probe 的 identity 是**方法**（reader 用 p.identity() 取当前登录身份），
 * 所以测试桩也必须留出 identity()；设置身份走独立的 setIdentity，不能和它同名
 * （同名 setter 会被方法本身覆盖，测试里 probe.identity = "id-2" 只会把方法变成字符串）。
 */
function fakeProbe({ windows = [{ id: "gemini-weekly", kind: "weekly", label: "w", usedPercent: 10 }], identity = "id-1", error = null } = {}) {
  let calls = 0;
  let currentIdentity = identity;
  let currentError = error;
  return {
    get calls() {
      return calls;
    },
    set error(v) {
      currentError = v;
    },
    /** 测试用：换账号。 */
    setIdentity(v) {
      currentIdentity = String(v);
    },
    identityState: () => currentIdentity,
    state: { version: [1, 5, 20], lastRun: { ms: 1, endedBy: "quiet", stdoutBytes: 10 }, lastAcl: null },
    get spent() {
      return null;
    },
    identity: async () => currentIdentity,
    async readOnce() {
      calls++;
      if (currentError) throw currentError;
      return { windows, skipped: {}, identity: currentIdentity, copyRefreshed: false };
    },
    async dispose() {
      return { killedChildren: 0, sandboxRemoved: true };
    },
  };
}

const baseConfig = (over = {}) => validate({ ...DEFAULT_CONFIG, binaryPath: process.execPath,
  profileDirectory: path.join(TMP, "synthetic-profile"), ...over, providerInstanceId: "antigravity", label: "antigravity" });
const dirsFor = (name) => sandboxDirs(path.join(TMP, name, "sandbox"));
const stateFor = (name) => path.join(TMP, name, "state.json");

// 测试里起的服务都登记在这里，收尾统一关掉（否则进程退出前会把汇总行再打一次）。
const openServers = new Set();
async function closeServer(server) {
  if (!server || !openServers.has(server)) return;
  openServers.delete(server);
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
}

async function serve(reader, token = "") {
  const server = createQuotaServer({ token, reader, log: () => {} });
  await listen(server, { host: "127.0.0.1", port: 0 });
  openServers.add(server);
  return server;
}

function get(server, pathname, headers = {}) {
  const port = server.address().port;
  return new Promise((resolve) => {
    http
      .get({ host: "127.0.0.1", port, path: pathname, headers, timeout: 5000 }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json, text });
        });
      })
      .on("error", (e) => resolve({ status: 0, error: e.code }));
  });
}

await fs.mkdir(TMP, { recursive: true });

process.stdout.write("\n[reader] 冷/热/过期/失败\n");

await test("冷启动：/usage 503，刷新一次后 200", async () => {
  const probe = fakeProbe();
  const reader = createReader(baseConfig(), { sandboxDirs: dirsFor("cold"), stateFile: stateFor("cold"), probe, watchAuthMs: 0 });
  const server = await serve(reader);
  try {
    assert.equal((await get(server, "/usage")).status, 503);
    await reader.refresh({ force: true });
    const ok = await get(server, "/usage");
    assert.equal(ok.status, 200);
    assert.equal(ok.json.accounts[0].windows.length, 1);
  } finally {
    await closeServer(server);
    reader.disposeWatcher();
  }
});

await test("成功后 cacheMs 内不再跑 CLI；过期后再跑", async () => {
  const probe = fakeProbe();
  let t = 1_000_000;
  const reader = createReader(baseConfig({ cacheMs: 60_000 }), {
    sandboxDirs: dirsFor("ttl"),
    stateFile: stateFor("ttl"),
    probe,
    clock: () => t,
    watchAuthMs: 0,
  });
  const server = await serve(reader);
  try {
    await reader.refresh({ force: true });
    assert.equal(probe.calls, 1);
    t += 10_000;
    await get(server, "/usage");
    reader.kick();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(probe.calls, 1, "TTL 内不该再跑 CLI");
    t += 60_000;
    assert.equal((await get(server, "/usage")).status, 503, "TTL 过后必须是 503，不能拿旧数据冒充实时");
    await reader.refresh();
    assert.equal(probe.calls, 2);
  } finally {
    await closeServer(server);
    reader.disposeWatcher();
  }
});

await test("失败：503 + 退避期内自动触发不再跑 CLI，退避后重试", async () => {
  const probe = fakeProbe({ error: new ProbeError("cli", "boom") });
  let t = 1_000_000;
  const reader = createReader(baseConfig({ retryAfterErrorMs: 30_000 }), {
    sandboxDirs: dirsFor("fail"),
    stateFile: stateFor("fail"),
    probe,
    clock: () => t,
    watchAuthMs: 0,
  });
  const server = await serve(reader);
  try {
    await reader.refresh({ force: true });
    assert.equal((await get(server, "/usage")).status, 503);
    t += 5_000;
    reader.kick();
    await reader.refresh();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(probe.calls, 1, "退避期内不该重试");
    t += 30_000;
    await reader.refresh({ allowRetry: true });
    assert.equal(probe.calls, 2);
  } finally {
    await closeServer(server);
    reader.disposeWatcher();
  }
});

await test("熔断：spent 不排重试时间，kick 也不会再跑 CLI（必须人工 reset）", async () => {
  const probe = fakeProbe({ error: new ProbeError("spent", "疑似消耗", { reason: "tokens" }) });
  let t = 1_000_000;
  const reader = createReader(baseConfig(), { sandboxDirs: dirsFor("spent"), stateFile: stateFor("spent"), probe, clock: () => t, watchAuthMs: 0 });
  const server = await serve(reader);
  try {
    await reader.refresh({ force: true });
    const st = reader.status();
    assert.equal(st.error.kind, "spent");
    assert.equal(st.nextRetryAt, null, "熔断不设自动重试时间");
    t += 10_000;
    const before = probe.calls;
    reader.kick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(probe.calls, before, "熔断状态下 kick 不能再跑 CLI");
    assert.equal(st.usageHttpStatus, 503);
  } finally {
    await closeServer(server);
    reader.disposeWatcher();
  }
});

await test("失败时旧窗口立刻消失（不挂在出错的账号下面）", async () => {
  const probe = fakeProbe();
  const reader = createReader(baseConfig(), { sandboxDirs: dirsFor("drop"), stateFile: stateFor("drop"), probe, watchAuthMs: 0 });
  const server = await serve(reader);
  try {
    await reader.refresh({ force: true });
    assert.equal((await get(server, "/usage")).status, 200);
    probe.error = new ProbeError("timeout", "超时", { reason: "timeout" });
    await reader.refresh({ force: true });
    const r = await get(server, "/usage");
    assert.equal(r.status, 503);
    assert.equal(r.json.accounts.length, 0);
    assert.equal(reader.status().lastGood, null);
  } finally {
    await closeServer(server);
    reader.disposeWatcher();
  }
});

process.stdout.write("\n[reader] 账号变化\n");

await test("TTL 内换账号：立刻作废，新账号数据随后可见", async () => {
  const probe = fakeProbe();
  // 两个账号的数据必须能一眼分开：换账号后任何时刻都不能再看到 id-1 的那一份。
  const windowsFor = (owner) => [{ id: `win-${owner}`, kind: "weekly", label: owner, usedPercent: 10 }];
  let owner = "A";
  // identity 必须和这一次返回的数据一致：reader 会把 readOnce 返回的 identity 当成「这次是哪张卡」。
  probe.readOnce = async function readOnce() {
    return { windows: windowsFor(owner), skipped: {}, identity: probe.identityState(), copyRefreshed: false };
  };
  const reader = createReader(baseConfig({ cacheMs: 60_000 }), { sandboxDirs: dirsFor("acct1"), stateFile: stateFor("acct1"), probe, watchAuthMs: 0 });
  const server = await serve(reader);
  const ownerOf = async (r) => (r.status === 200 ? (r.json.accounts[0].windows[0].label ?? null) : null);
  try {
    await reader.refresh({ force: true });
    assert.equal(await ownerOf(await get(server, "/usage")), "A");

    // 情况一：监听器（定时身份检查 / /status）先发现变化 -> 后台马上读新账号。
    owner = "B";
    probe.setIdentity("B");
    await reader.checkIdentity();
    // 变化当场生效：缓存里已经没有任何旧窗口。
    assert.equal(reader.cache.windows, null, "换账号后的第一刻就不能再有旧窗口");
    // 后台可能在这一个 tick 里就把 B 读回来了，所以这一次 GET 允许 503，也允许是已绑定的 B 数据，
    // 但绝不允许再出现 A 的窗口。
    const r1 = await get(server, "/usage");
    const who1 = await ownerOf(r1);
    assert.ok(r1.status === 503 || who1 === "B", `换账号后的第一响应只能是 503 或新账号数据，实际 ${r1.status}/${who1}`);
    if (who1 === "B") assert.equal(reader.cache.identity, "B", "200 必须是新账号的数据");

    await reader.wait(2000);
    assert.equal(await ownerOf(await get(server, "/usage")), "B");

    // 情况二：只有 /usage 的 GET（它自己发现变化）-> 第一次 503，读完新账号后 200。
    owner = "C";
    probe.setIdentity("C");
    const first = await get(server, "/usage");
    assert.equal(first.status, 503);
    assert.equal(first.json.accounts.length, 0);
    await reader.wait(2000);
    assert.equal(await ownerOf(await get(server, "/usage")), "C");
  } finally {
    await closeServer(server);
    reader.disposeWatcher();
  }
});

await test("读取期间账号变了：这次结果丢弃并作废", async () => {
  let identity = "id-1";
  let reads = 0;
  const probe = {
    state: {},
    get spent() {
      return null;
    },
    identity: async () => identity,
    async readOnce() {
      reads++;
      identity = "id-2"; // 读的过程中换了账号
      return { windows: [{ id: "x", kind: "other", label: "x", usedPercent: 1 }], skipped: {}, identity: "id-2" };
    },
    async dispose() {},
  };
  const reader = createReader(baseConfig(), { sandboxDirs: dirsFor("acct2"), stateFile: stateFor("acct2"), probe, watchAuthMs: 0 });
  const server = await serve(reader);
  try {
    await reader.refresh({ force: true });
    await new Promise((res) => setTimeout(res, 30));
    assert.equal(reads >= 1, true);
    assert.equal(reader.status().error?.reason, "auth-changed", "读取期间换账号必须作废");
    assert.equal((await get(server, "/usage")).status, 503);
  } finally {
    await closeServer(server);
    reader.disposeWatcher();
  }
});

process.stdout.write("\n[service] 真实生命周期\n");

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

const serviceOverrides = (port, extra = {}) => ({
  // 一个不存在的 CLI 路径：确保测试不会真跑 agy。
  binaryPath: path.join(TMP, "no-such-binary", "agy.exe"),
  profileDirectory: path.join(TMP, "no-such-profile"),
  port,
  refreshIntervalMs: 0,
  retryAfterErrorMs: 0,
  cacheMs: 60_000,
  ...extra,
});

async function stopServiceInstance(svc) {
  await svc.shutdown("test");
  svc.reader.disposeWatcher();
  await fs.rm(path.join(DATA_DIR, "service.json"), { force: true }).catch(() => {});
}

await test("真实服务：端口被占用时直接失败，且一个 CLI 都不起", async () => {
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, "127.0.0.1", r));
  const port = blocker.address().port;
  try {
    await assert.rejects(() => start({ overrides: serviceOverrides(port) }), /已被占用/);
  } finally {
    await new Promise((r) => blocker.close(r));
  }
});

await test("真实服务：监听成功后才起读取器；/usage 冷启动 503，/status 与 /health 可用", async () => {
  const port = await freePort();
  const svc = await start({ overrides: serviceOverrides(port) });
  try {
    assert.equal((await get(svc.server, "/usage")).status, 503);
    const status = await get(svc.server, "/status");
    assert.equal(status.status, 200);
    assert.ok(["cold", "error"].includes(status.json.state));
    assert.equal((await get(svc.server, "/health")).status, 200);
  } finally {
    await stopServiceInstance(svc);
  }
});

await test("同目录第二个服务不能清除首个服务的 PID 文件", async () => {
  const svc = await start({ overrides: serviceOverrides(await freePort()) });
  try {
    const file = path.join(DATA_DIR, "service.json");
    const before = await fs.readFile(file, "utf8");
    await assert.rejects(async () => start({ overrides: serviceOverrides(await freePort()) }), /locked/);
    assert.equal(await fs.readFile(file, "utf8"), before);
    assert.equal((await get(svc.server, "/health")).status, 200);
  } finally { await stopServiceInstance(svc); }
});

await test("启动获取锁途中收到关闭时，必须完成清理而不留下 PID 或锁", async () => {
  const port = await freePort();
  const open = fs.open;
  const write = fs.writeFile;
  let release, entered, releasePid, enteredPid;
  const gate = new Promise((resolve) => { release = resolve; });
  const waiting = new Promise((resolve) => { entered = resolve; });
  const pidGate = new Promise((resolve) => { releasePid = resolve; });
  const pidWaiting = new Promise((resolve) => { enteredPid = resolve; });
  fs.open = async (file, ...args) => {
    if (file === path.join(DATA_DIR, "state", "runtime.lock")) { entered(); await gate; }
    return open(file, ...args);
  };
  fs.writeFile = async (file, ...args) => {
    if (file === path.join(DATA_DIR, "service.json")) { enteredPid(); await pidGate; }
    return write(file, ...args);
  };
  let svc;
  try {
    const starting = start({ overrides: serviceOverrides(port) });
    await waiting;
    const response = await fetch(`http://127.0.0.1:${port}/__shutdown`, { method: "POST" });
    assert.equal(response.status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await pidWaiting;
    assert.equal((await fetch(`http://127.0.0.1:${port}/usage`)).status, 503);
    releasePid();
    svc = await starting;
    await svc.exited;
    assert.equal(svc.reader?.cache.totalRuns ?? 0, 0, "关闭确认后不能再开始读取");
    await assert.rejects(() => fs.stat(path.join(DATA_DIR, "service.json")), { code: "ENOENT" });
    await assert.rejects(() => fs.stat(path.join(DATA_DIR, "state", "runtime.lock")), { code: "ENOENT" });
  } finally { release(); releasePid(); fs.open = open; fs.writeFile = write; if (svc) await svc.shutdown("test"); }
});

await test("真实服务：配 token 时 /usage 需要 bearer（start 把它传给子进程）", async () => {
  const port = await freePort();
  const svc = await start({ overrides: serviceOverrides(port, { token: "svc-token" }) });
  try {
    assert.equal((await get(svc.server, "/usage")).status, 401);
    assert.equal((await get(svc.server, "/usage", { authorization: "Bearer svc-token" })).status, 503);
  } finally {
    await stopServiceInstance(svc);
  }
});

await test("真实服务：TTL 内换账号时 HTTP 入口不能返回旧窗口", async () => {
  const svc = await start({ overrides: serviceOverrides(await freePort()) });
  try {
    await svc.reader.refresh();
    let identity = "owner-a";
    svc.reader.probe.identity = async () => identity;
    svc.reader.probe.readOnce = async () => {
      const owner = identity;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        identity: owner,
        skipped: {},
        windows: [{ id: "weekly", kind: "weekly", label: owner, usedPercent: 10 }],
      };
    };
    await svc.reader.refresh({ force: true });
    assert.equal((await get(svc.server, "/usage")).json.accounts[0].windows[0].label, "owner-a");
    identity = "owner-b";
    const changed = await get(svc.server, "/usage");
    assert.ok(
      changed.status === 503 ||
        (changed.status === 200 && changed.json.accounts[0].windows[0].label === "owner-b"),
      "真实 HTTP 入口在身份变化后仍返回旧账号窗口",
    );
  } finally {
    await stopServiceInstance(svc);
  }
});

await test("真实服务：后台刷新在缓存到期前更新额度", async () => {
  const svc = await start({ overrides: serviceOverrides(await freePort(), { refreshIntervalMs: 40, cacheMs: 1000 }) });
  try {
    await svc.reader.refresh();
    let reads = 0;
    svc.reader.probe.identity = async () => "background-owner";
    svc.reader.probe.readOnce = async () => {
      reads++;
      return { identity: "background-owner", skipped: {}, windows: [{ id: "weekly", kind: "weekly", label: "background-owner", usedPercent: reads }] };
    };
    await svc.reader.refresh({ force: true });
    const first = reads;
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(reads > first, "后台定时器不能因为旧缓存尚未过期就跳过刷新");
    assert.equal((await get(svc.server, "/usage")).status, 200);
  } finally {
    await stopServiceInstance(svc);
  }
});

await test("parseArgs：--port / --port= / --token / 环境变量", () => {
  assert.deepEqual(parseArgs(["--port", "9000"]), { port: 9000 });
  assert.deepEqual(parseArgs(["--port=9001"]), { port: 9001 });
  assert.deepEqual(parseArgs(["--token", "abc"]), { token: "abc" });
  assert.deepEqual(parseArgs(["--token=abc"]), { token: "abc" });
  assert.deepEqual(parseArgs([], { AGY_QUOTA_TOKEN: "env-token" }), { token: "env-token" });
  assert.deepEqual(parseArgs([], {}), {});
});

process.stdout.write("\n[run] 假 CLI 的收尾\n");

const fake = (name) => path.join(FIXTURES, name);
const fakeArgs = (file, args, opts = {}) =>
  runCli(process.execPath, [fake(file), ...args], {
    env: cliEnv({ base: process.env, home: TMP }),
    cwd: TMP,
    killGraceMs: 1000,
    ...opts,
  });

await test("打印完不退出：凭完整 JSON + 静默提前收尾，人不等满超时", async () => {
  const t = Date.now();
  const out = await fakeArgs("hang-after-print.mjs", [], { timeoutMs: 30_000, quietMs: 300 });
  const ms = Date.now() - t;
  assert.equal(out.endedBy, "quiet");
  assert.match(out.stdout, /"num_turns": 0/);
  assert.ok(ms < 5_000, `应当在 5 秒内收尾，实际 ${ms}ms`);
});

await test("一直不输出：超时抛 CliTimeoutError，并带上已收到的字节", async () => {
  await assert.rejects(fakeArgs("silent.mjs", [], { timeoutMs: 800 }), (error) => {
    assert.ok(error instanceof CliTimeoutError, `期望 CliTimeoutError，实际 ${error?.name}`);
    assert.equal(error.snapshot.endedBy, "timeout");
    return true;
  });
});

await test("输出超上限：抛 CliOutputTooLargeError 并杀进程", async () => {
  await assert.rejects(fakeArgs("flood.mjs", [], { timeoutMs: 20_000, maxOutputBytes: 4096 }), (error) => {
    assert.ok(error instanceof CliOutputTooLargeError, `期望 CliOutputTooLargeError，实际 ${error?.name}`);
    return true;
  });
});

await test("正常退出：endedBy=exit，stdout/stderr 分得清", async () => {
  const out = await fakeArgs("ok.mjs", [], { timeoutMs: 10_000, quietMs: 5000 });
  assert.equal(out.endedBy, "exit");
  assert.equal(out.stdout.trim(), '{"ok":true}');
  assert.equal(out.stderr.trim(), "warn");
});

await test("早退时子进程（整棵树）被收掉，不留残余", async () => {
  const marker = path.join(TMP, "child.pid");
  await fs.rm(marker, { force: true });
  const out = await fakeArgs("spawns-child-then-hangs.mjs", [marker], { timeoutMs: 30_000, quietMs: 300 });
  assert.equal(out.endedBy, "quiet");
  await new Promise((r) => setTimeout(r, 800));
  const childPid = Number((await fs.readFile(marker, "utf8").catch(() => "0")).trim());
  assert.ok(childPid > 0, "假 CLI 应当写下了子进程 pid");
  let alive = true;
  try {
    process.kill(childPid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, `子进程 ${childPid} 仍然活着`);
});

await test("早退返回结果时，CLI 本体已经退出（调用方才能安全删/换认证副本）", async () => {
  let spawned = null;
  const out = await fakeArgs("lingers-after-complete.mjs", [], {
    timeoutMs: 30_000,
    quietMs: 300,
    onSpawn: (child) => {
      spawned = child;
    },
  });
  assert.equal(out.endedBy, "quiet");
  assert.ok(spawned, "应当登记到子进程");
  assert.notEqual(spawned.exitCode, null, `拿到结果时 CLI 还在跑（exitCode=${spawned.exitCode}）`);
  let alive = true;
  try {
    process.kill(spawned.pid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, `CLI 进程 ${spawned.pid} 仍然活着`);
});

process.stdout.write("\n[probe] 状态文件与熔断持久化\n");

await test("熔断写进 state.json，重启后仍然生效（不会自动恢复）", async () => {
  const { createProbe } = await import("../src/probe.mjs");
  const stateFile = stateFor("trip");
  await fs.rm(path.dirname(stateFile), { recursive: true, force: true }).catch(() => {});
  const fakeBinary = path.join(TMP, "fake-agy.exe");
  await fs.writeFile(fakeBinary, "not a real binary");
  const cfg = baseConfig({
    binaryPath: fakeBinary,
    profileDirectory: path.join(TMP, "p"),
    runTimeoutMs: 6000,
    versionTimeoutMs: 3000,
  });
  const probe = createProbe(cfg, {
    sandboxDirs: dirsFor("trip"),
    stateFile,
    platform: "win32",
    run: async (file, args) => {
      if (args.includes("--version")) return { code: 0, stdout: "1.5.20", stderr: "", stdoutBytes: 6, stderrBytes: 0, headHex: "31 2e", endedBy: "exit" };
      return {
        code: 0,
        stdout: JSON.stringify({ status: "SUCCESS", num_turns: 1, usage: { total_tokens: 5 }, command: { name: "usage", data: { groups: [] } } }),
        stderr: "",
        stdoutBytes: 10,
        stderrBytes: 0,
        headHex: "7b 22",
        endedBy: "exit",
      };
    },
  });
  await fs.mkdir(path.join(cfg.profileDirectory, "antigravity-acp"), { recursive: true });
  await fs.writeFile(path.join(cfg.profileDirectory, "antigravity-acp", "antigravity-oauth-token"), "dummy-not-a-real-token");
  await assert.rejects(() => probe.readOnce(), (e) => e.kind === "spent");
  // 熔断必须先落盘，才有「重启也不会自动恢复」的效果。
  const saved = JSON.parse(await fs.readFile(stateFile, "utf8"));
  assert.equal(saved.spent.reason, "num_turns");

  const probe2 = createProbe(cfg, {
    sandboxDirs: dirsFor("trip2"),
    stateFile,
    platform: "win32",
    run: async () => assert.fail("熔断后不该再跑 CLI"),
  });
  await assert.rejects(() => probe2.readOnce(), (e) => e.kind === "spent");
  await probe2.clearSpent();
  const after = JSON.parse(await fs.readFile(stateFile, "utf8"));
  assert.equal(after.spent, null);
  await fs.rm(path.dirname(stateFile), { recursive: true, force: true }).catch(() => {});
});

process.stdout.write("\n[marker] 日志不回显原始响应\n");

await test("失败信息里不含 CLI 原文（SENSITIVE_TEST_MARKER）", async () => {
  const { createProbe } = await import("../src/probe.mjs");
  const stateFile = stateFor("marker");
  await fs.rm(path.dirname(stateFile), { recursive: true, force: true }).catch(() => {});
  const logs = [];
  const fakeBinary = path.join(TMP, "fake-agy-2.exe");
  await fs.writeFile(fakeBinary, "not a real binary");
  const cfg = baseConfig({
    binaryPath: fakeBinary,
    profileDirectory: path.join(TMP, "marker-profile"),
    runTimeoutMs: 6000,
    versionTimeoutMs: 3000,
  });
  await fs.mkdir(path.join(cfg.profileDirectory, "antigravity-acp"), { recursive: true });
  await fs.writeFile(path.join(cfg.profileDirectory, "antigravity-acp", "antigravity-oauth-token"), "dummy-not-a-real-token");
  const probe = createProbe(cfg, {
    sandboxDirs: dirsFor("marker"),
    stateFile,
    log: (m) => logs.push(m),
    platform: "win32",
    run: async (file, args) => {
      if (args.includes("--version")) return { code: 0, stdout: "1.5.20", stderr: "", stdoutBytes: 6, stderrBytes: 0, headHex: "31 2e", endedBy: "exit" };
      return {
        code: 0,
        stdout: JSON.stringify({
          status: "SENSITIVE_TEST_MARKER",
          num_turns: 0,
          usage: { total_tokens: 0 },
          command: { name: "SENSITIVE_TEST_MARKER", data: {} },
          error: "SENSITIVE_TEST_MARKER",
        }),
        stderr: "SENSITIVE_TEST_MARKER",
        stdoutBytes: 120,
        stderrBytes: 20,
        headHex: "7b 22",
        endedBy: "exit",
      };
    },
  });
  let error = null;
  try {
    await probe.readOnce();
  } catch (e) {
    error = e;
  }
  assert.ok(error, "应当失败");
  const blob = JSON.stringify({ message: error.message, detail: error.detail, logs });
  assert.equal(blob.includes("SENSITIVE_TEST_MARKER"), false, `日志/错误里出现了原始响应：${blob.slice(0, 300)}`);
  await fs.rm(path.dirname(stateFile), { recursive: true, force: true }).catch(() => {});
});

// 收尾：先关测试服务，再删临时目录。
for (const server of [...openServers]) await closeServer(server);
await fs.rm(TMP, { recursive: true, force: true }).catch(() => {});
process.stdout.write(`\n${results.passed} 项通过${results.failed ? `，${results.failed} 项失败` : ""}\n`);
process.exitCode = results.failed ? 1 : 0;
