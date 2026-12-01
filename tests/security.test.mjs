import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { DATA_DIR, PROJECT_ROOT, DEFAULT_CONFIG, SANDBOX_DIR, loadConfig, sandboxDirs, validate } from "../src/config.mjs";
import { profileForInstance } from "../src/discovery.mjs";
import { createProbe } from "../src/probe.mjs";
import { syncAuthCopy } from "../src/authcopy.mjs";
import { safeRemove } from "../src/safe-path.mjs";
import { processTable, stopService, SERVICE_ENTRY, bearerFor } from "../scripts/lib/process.mjs";
import { acquireRuntimeLease } from "../src/runtime-lease.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { run as runConsole } from "../scripts/lib/console.mjs";

async function fixture(run) {
  await fs.mkdir(path.join(DATA_DIR, "tests"), { recursive: true });
  const root = await fs.mkdtemp(path.join(DATA_DIR, "tests", "security-"));
  try { await run(root); }
  finally { await safeRemove(root); }
}
const configFor = (root) => ({ ...DEFAULT_CONFIG, providerInstanceId: "synthetic", binaryPath: process.execPath,
  profileDirectory: path.join(root, "profile"), acl: "off" });

test("changing instance or T3 userdata invalidates old discovered paths", () => fixture(async (root) => {
  const userdata = path.join(root, "t3", "userdata");
  await fs.mkdir(userdata, { recursive: true });
  const binaryB = path.join(root, "B", "agy.exe");
  await fs.writeFile(path.join(userdata, "settings.json"), JSON.stringify({ providerInstances: {
    B: { driver: "antigravity", config: { binaryPath: binaryB } },
  } }));
  const file = path.join(root, "local.json");
  await fs.writeFile(file, JSON.stringify({ ...configFor(root), providerInstanceId: "A", t3UserdataDirectory: userdata }));
  const switched = await loadConfig({ file, overrides: { providerInstanceId: "B" } });
  assert.equal(switched.profileDirectory, profileForInstance(userdata, "B"));
  assert.equal(switched.binaryPath, binaryB);
  const other = path.join(root, "other", "userdata");
  await fs.mkdir(other, { recursive: true });
  await fs.writeFile(path.join(other, "settings.json"), JSON.stringify({ providerInstances: {
    A: { driver: "antigravity", config: { binaryPath: binaryB } },
  } }));
  const moved = await loadConfig({ file, overrides: { t3UserdataDirectory: other } });
  assert.equal(moved.profileDirectory, profileForInstance(other, "A"));
}));

test("extended-path aliases cannot hide a source inside the cleanup sandbox", () => fixture(async (root) => {
  assert.throws(() => validate({ ...configFor(root), profileDirectory: `\\\\?\\${path.join(SANDBOX_DIR, "source")}` }), /重叠/);
}));

test("a physical source junction cannot target a cleanup directory", () => fixture(async (root) => {
  const physical = path.join(DATA_DIR, "probe-once", "source");
  await fs.mkdir(physical, { recursive: true });
  const link = path.join(root, "source-link");
  await fs.symlink(physical, link, "junction");
  await assert.rejects(() => loadConfig({ file: path.join(root, "absent.json"), overrides: {
    ...configFor(root), profileDirectory: link,
  } }), /重叠|链接/);
}));

test("an existing credential-cache junction is not followed when writing copies", () => fixture(async (root) => {
  const source = path.join(root, "source");
  const dirs = sandboxDirs(path.join(root, "sandbox"));
  const outside = path.join(root, "outside");
  await fs.mkdir(path.join(source, "cache"), { recursive: true });
  await fs.writeFile(path.join(source, "antigravity-oauth-token"), "synthetic");
  await fs.writeFile(path.join(source, "cache", "acp-auth-state.json"), "{}");
  await fs.mkdir(dirs.cliDir, { recursive: true });
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(dirs.cliDir, "cache"), "junction");
  await assert.rejects(() => syncAuthCopy({ sourceAcpDir: source, sandboxDirs: dirs, acl: "off" }), /链接|junction/);
  assert.deepEqual(await fs.readdir(outside), []);
}));

test("dispose waits for an authentication sync already in progress before removing the sandbox", () => fixture(async (root) => {
  const config = configFor(root);
  const source = path.join(config.profileDirectory, "antigravity-acp");
  await fs.mkdir(source, { recursive: true });
  const token = path.join(source, "antigravity-oauth-token");
  await fs.writeFile(token, "synthetic");
  const dirs = sandboxDirs(path.join(root, "sandbox"));
  const probe = createProbe(config, { sandboxDirs: dirs, stateFile: path.join(root, "state.json"),
    run: async () => ({ stdout: "1.5.20", stdoutBytes: 6, durationMs: 1 }) });
  let release, entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const blocked = new Promise((resolve) => { entered = resolve; });
  const read = fs.readFile;
  let reads = 0;
  fs.readFile = async (file, ...args) => {
    if (file === token && ++reads === 4) { entered(); await gate; }
    return read(file, ...args);
  };
  let timer;
  try {
    const reading = probe.readOnce().catch((error) => error);
    await blocked;
    const stopping = probe.dispose();
    const state = await Promise.race([stopping.then(() => "returned-too-early"), new Promise((resolve) => {
      timer = setTimeout(() => resolve("waiting"), 100);
    })]);
    release();
    await Promise.all([reading, stopping]);
    assert.equal(state, "waiting");
    await assert.rejects(() => fs.stat(path.join(dirs.cliDir, "antigravity-oauth-token")), { code: "ENOENT" });
  } finally { clearTimeout(timer); release(); fs.readFile = read; await probe.dispose(); }
}));

test("failed or malformed process queries are errors, not an empty process list", async () => {
  await assert.rejects(() => processTable(async () => ({ code: 1, text: "" })), /进程|process/i);
  await assert.rejects(() => processTable(async () => ({ code: 0, text: "invalid JSON" })), /进程|process/i);
});

test("process query timeouts stay fail-closed and expose only a safe classification", async () => {
  await assert.rejects(() => processTable(async () => ({ code: 1, failure: "timeout", text: "synthetic-private-output" })),
    (error) => error.message.includes("timeout") && !error.message.includes("synthetic-private"));
});

test("a real timed-out system-tool child reports timeout rather than an empty process result", async () => {
  const result = await runConsole(process.execPath, [path.join(PROJECT_ROOT, "tests", "fixtures", "silent.mjs")], { timeout: 300 });
  assert.notEqual(result.code, 0);
  assert.equal(result.failure, "timeout");
});

test("a failed process query cannot delete even a stale PID record", () => fixture(async (root) => {
  const file = path.join(root, "pid.json");
  await fs.writeFile(file, JSON.stringify({ pid: 99999999 }));
  await assert.rejects(() => stopService({ file, getTable: async () => { throw new Error("process query unavailable"); } }), /process query/);
  assert.equal((await fs.stat(file)).isFile(), true);
}));

test("forced stop rechecks creation identity before terminating a reused PID", () => fixture(async (root) => {
  const file = path.join(root, "pid.json");
  await fs.writeFile(file, JSON.stringify({ pid: 12345, port: 1 }));
  let queries = 0, terminated = false;
  const row = { ProcessId: 12345, Name: "node.exe", CommandLine: `node.exe "${SERVICE_ENTRY}"` };
  const result = await stopService({ file, timeoutMs: 0,
    getTable: async () => [{ ...row, CreationDate: ++queries <= 2 ? "first" : "reused" }],
    terminate: async () => { terminated = true; },
  });
  assert.equal(terminated, false);
  assert.equal(result.stopped, false);
  assert.match(result.reason, /身份|identity/);
}));

test("management commands accept a BOM-prefixed bearer configuration", () => fixture(async (root) => {
  const file = path.join(root, "config.json");
  await fs.writeFile(file, '\uFEFF{"token":"synthetic-bearer"}');
  assert.equal(bearerFor(null, [], {}, file), "synthetic-bearer");
}));

test("runtime lease excludes concurrent readers and releases only its own record", () => fixture(async (root) => {
  const file = path.join(root, "runtime.lock");
  const release = await acquireRuntimeLease(file);
  await assert.rejects(() => acquireRuntimeLease(file), /locked/);
  await release();
  await release();
  const second = await acquireRuntimeLease(file);
  await fs.writeFile(file, '{"nonce":"different-owner"}');
  await assert.rejects(second, /ownership/);
}));

test("repeated one-shot probes preserve and obey the service circuit breaker", () => fixture(async (root) => {
  for (const dir of ["src", "scripts"]) await fs.cp(path.join(PROJECT_ROOT, dir), path.join(root, dir), { recursive: true });
  await fs.writeFile(path.join(root, "config.json"), JSON.stringify(configFor(root)));
  const stateDir = path.join(root, "data", "state");
  await fs.mkdir(stateDir, { recursive: true });
  const st = await fs.stat(process.execPath);
  const spent = { identity: `${path.resolve(process.execPath)}\0${st.size}\0${st.mtimeMs}`, at: Date.now(), reason: "synthetic-regression" };
  const stateFile = path.join(stateDir, "probe.json");
  await fs.writeFile(stateFile, JSON.stringify({ spent }));
  for (let i = 0; i < 2; i++) {
    const result = await promisify(execFile)(process.execPath, [path.join(root, "scripts", "probe-once.mjs"), "--json"], { windowsHide: true })
      .catch((error) => error);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.error.kind, "spent");
    assert.deepEqual(JSON.parse(await fs.readFile(stateFile, "utf8")).spent, spent);
  }
}));

test("stop fallback cannot clean a sandbox while another reader holds the lease", () => fixture(async (root) => {
  for (const dir of ["src", "scripts"]) await fs.cp(path.join(PROJECT_ROOT, dir), path.join(root, dir), { recursive: true });
  const { acquireRuntimeLease: acquire } = await import(pathToFileURL(path.join(root, "src", "runtime-lease.mjs")));
  const release = await acquire();
  const sentinel = path.join(root, "data", "sandbox", "sentinel");
  await fs.mkdir(path.dirname(sentinel), { recursive: true });
  await fs.writeFile(sentinel, "active reader");
  try {
    const result = await promisify(execFile)(process.execPath, [path.join(root, "scripts", "stop.mjs"), "--json"], { windowsHide: true }).catch((error) => error);
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stdout).sandboxError, /locked/);
    assert.equal(await fs.readFile(sentinel, "utf8"), "active reader");
  } finally { await release(); }
}));

test("reset refuses a newly changed breaker and preserves the latest state", () => fixture(async (root) => {
  for (const dir of ["src", "scripts"]) await fs.cp(path.join(PROJECT_ROOT, dir), path.join(root, dir), { recursive: true });
  const file = path.join(root, "data", "state", "probe.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ spent: { identity: "first", at: 1, reason: "first" }, metadata: "old" }));
  const latest = { spent: { identity: "second", at: 2, reason: "new-event" }, metadata: "latest" };
  const entry = path.join(root, "scripts", "reset-spent.mjs");
  const code = `import fs from 'node:fs/promises'; const open=fs.open; fs.open=async(file,...args)=>{if(file.endsWith('runtime.lock')) await fs.writeFile(${JSON.stringify(file)},${JSON.stringify(JSON.stringify(latest))}); return open(file,...args);}; process.argv=[process.execPath,${JSON.stringify(entry)},'--force','--json']; await import(${JSON.stringify(pathToFileURL(entry).href)});`;
  const result = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", code], { windowsHide: true }).catch((error) => error);
  assert.equal(result.code, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), latest);
}));

for (const stage of ["before-usage", "after-usage", "after-zero-usage"]) {
  test(`${stage}: failed state replacement blocks a second process from running usage`, () => fixture(async (root) => {
    const config = configFor(root);
    const source = path.join(config.profileDirectory, "antigravity-acp");
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, "antigravity-oauth-token"), "synthetic");
    const stateFile = path.join(root, "state.json");
    let usageRuns = 0;
    const options = { sandboxDirs: sandboxDirs(path.join(root, "sandbox")), stateFile,
      run: async (_file, args) => {
        if (args.includes("--version")) return { stdout: "1.5.20" };
        usageRuns++;
        return { stdout: JSON.stringify({ status: "SUCCESS", num_turns: stage === "after-zero-usage" ? 0 : 1,
          usage: { total_tokens: 0 }, command: { name: "usage", data: { groups: [] } } }) };
      } };
    const probe = createProbe(config, options);
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to === stateFile && (stage === "before-usage" || usageRuns)) throw Object.assign(new Error("synthetic lock"), { code: "EBUSY" });
      return rename(from, to);
    };
    try { await assert.rejects(() => probe.readOnce(), (error) => error.kind === "state"); }
    finally { fs.rename = rename; await probe.dispose(); }
    if (stage !== "before-usage") {
      const second = createProbe(config, options);
      await assert.rejects(() => second.readOnce(), (error) => error.kind === "spent");
      await second.dispose();
      assert.equal(usageRuns, 1);
    } else assert.equal(usageRuns, 0);
  }));
}

test("corrupt safety state blocks all CLI execution without echoing file contents", () => fixture(async (root) => {
  const stateFile = path.join(root, "state.json");
  await fs.writeFile(stateFile, "synthetic-private-malformed-state");
  const probe = createProbe(configFor(root), { sandboxDirs: sandboxDirs(path.join(root, "sandbox")), stateFile,
    run: async () => assert.fail("must not execute CLI with unknown safety state") });
  await assert.rejects(() => probe.readOnce(), (error) => error.kind === "state" && !error.message.includes("synthetic-private"));
  await probe.dispose();
}));

test("all malformed breaker structures block before any CLI execution", () => fixture(async (root) => {
  const malformed = [false, 0, "", [], {}, { identity: "", at: 1, reason: "x" },
    { identity: "valid", at: 1 }, { identity: "valid", at: -1, reason: "x" },
    { identity: "valid", at: 1, reason: "x", fields: [5] }];
  for (let i = 0; i < malformed.length; i++) {
    const stateFile = path.join(root, `state-${i}.json`);
    await fs.writeFile(stateFile, JSON.stringify({ spent: malformed[i] }));
    const probe = createProbe(configFor(root), { sandboxDirs: sandboxDirs(path.join(root, `sandbox-${i}`)), stateFile,
      run: async () => assert.fail("malformed breaker cannot execute even --version") });
    await assert.rejects(() => probe.readOnce(), (error) => error.kind === "state");
    await probe.dispose();
  }
}));

test("reset cannot overwrite a hard-linked state target outside its checkout", () => fixture(async (root) => {
  const checkout = path.join(root, "checkout");
  for (const dir of ["src", "scripts"]) await fs.cp(path.join(PROJECT_ROOT, dir), path.join(checkout, dir), { recursive: true });
  const outside = path.join(root, "outside.json");
  const original = JSON.stringify({ spent: { identity: "synthetic", at: 1, reason: "synthetic" } });
  await fs.writeFile(outside, original);
  const stateFile = path.join(checkout, "data", "state", "probe.json");
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  await fs.link(outside, stateFile);
  const result = await promisify(execFile)(process.execPath, [path.join(checkout, "scripts", "reset-spent.mjs"), "--force", "--json"], { windowsHide: true }).catch((error) => error);
  assert.equal(result.code, 1);
  assert.equal(await fs.readFile(outside, "utf8"), original);
}));

test("process termination helper leaves changed PID records for leased cleanup", () => fixture(async (root) => {
  const file = path.join(root, "pid.json");
  await fs.writeFile(file, JSON.stringify({ pid: 99999999, startedAt: "old" }));
  const latest = JSON.stringify({ pid: 99999998, startedAt: "new" });
  let reads = 0;
  await stopService({ file, getTable: async () => { if (++reads === 2) await fs.writeFile(file, latest); return []; } });
  assert.equal(await fs.readFile(file, "utf8"), latest);
}));
