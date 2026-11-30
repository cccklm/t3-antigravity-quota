// 单元测试：解析闸门、环境白名单、安全删除、版本闸门、输出收尾判定。
// 这些都不需要真实 CLI，也不需要网络。

import assert from "node:assert/strict";
import path from "node:path";
import { DATA_DIR, PROJECT_ROOT, loadConfig, redactConfig, sandboxDirs, validate, DEFAULT_CONFIG } from "../src/config.mjs";
import { __internals as envInternals, cliEnv, describeNetworkEnv } from "../src/env.mjs";
import { checkUsageEnvelope, SpentUsageError, UsageFormatError, toWindows } from "../src/parse.mjs";
import { assertVersion, parseVersion, gte, MIN_VERSION } from "../src/version.mjs";
import { looksCompleteJson } from "../src/run.mjs";
import { assertSafeDeleteTarget, isInside } from "../src/safe-path.mjs";
import { decodeOutput, headHex } from "../src/decode.mjs";

const TEST_CONFIG = { ...DEFAULT_CONFIG, providerInstanceId: "antigravity", binaryPath: process.execPath,
  profileDirectory: path.join(DATA_DIR, "tests", "synthetic-profile") };

let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (error) {
    process.stdout.write(`  FAIL ${name}\n       ${String(error?.message ?? error).split("\n")[0]}\n`);
    process.exitCode = 1;
  }
};
const throws = (fn, type, match) => {
  assert.throws(fn, (error) => {
    if (!(error instanceof type)) return false;
    if (match && !match.test(error.message)) return false;
    return true;
  });
};

/** 构造一次「合法」的 /usage 输出（本机真实结构，取自脱敏样例）。 */
function envelope(extra = {}) {
  return JSON.stringify({
    status: "SUCCESS",
    num_turns: 0,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, thoughts_tokens: 0, tool_tokens: 0 },
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.689, reset_time: "2026-12-03T07:05:09Z" },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.92, reset_time: "2026-11-30T12:17:42Z" },
            ],
          },
          {
            name: "Claude and GPT",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
            ],
          },
        ],
      },
    },
    ...extra,
  });
}

process.stdout.write("\n[parse] 零消耗闸门\n");
test("真实结构的 4 个窗口换算正确", () => {
  const groups = checkUsageEnvelope(envelope());
  const { windows, skipped } = toWindows(groups, "zh");
  assert.equal(windows.length, 4);
  assert.deepEqual(Object.keys(skipped), []);
  assert.deepEqual(
    windows.map((w) => [w.id, w.kind, w.usedPercent]),
    [
      ["gemini-weekly", "weekly", 31.1],
      ["gemini-5h", "session", 8],
      ["3p-weekly", "weekly", 0],
      ["3p-5h", "session", 0],
    ],
  );
  // 1970 占位的 reset_time 不能显示成重置时间。
  assert.ok(windows[0].resetsAt && windows[2].resetsAt === undefined);
  assert.equal(windows[2].label, "Claude 与 GPT（共用） · 每周");
});

test("num_turns 非 0 -> SpentUsageError", () => {
  throws(() => checkUsageEnvelope(envelope({ num_turns: 1 })), SpentUsageError, /num_turns/);
});

test("token 非零 -> SpentUsageError", () => {
  throws(() => checkUsageEnvelope(envelope({ usage: { total_tokens: 12 } })), SpentUsageError, /token/);
});

test("usage 字段是字符串 -> SpentUsageError（畸形也算可疑）", () => {
  throws(() => checkUsageEnvelope(envelope({ usage: { total_tokens: "0" } })), SpentUsageError);
});

test("num_turns 缺失 -> SpentUsageError（不可证明为零，必须人工恢复）", () => {
  throws(() => checkUsageEnvelope(JSON.stringify({ status: "SUCCESS", usage: {}, command: { name: "usage", data: { groups: [] } } })), SpentUsageError, /零消耗/);
});

test("num_turns 是字符串 '0' -> SpentUsageError", () => {
  throws(() => checkUsageEnvelope(envelope({ num_turns: "0" })), SpentUsageError);
});

test("usage.total_tokens 缺失 -> SpentUsageError", () => {
  throws(() => checkUsageEnvelope(envelope({ usage: { prompt_tokens: 0 } })), SpentUsageError);
});

test("num_turns=0 且 usage 为空对象 -> SpentUsageError（就是主控跑红的那条）", () => {
  throws(() => checkUsageEnvelope(JSON.stringify({ num_turns: 0, usage: {}, status: "SUCCESS", command: { name: "usage", data: { groups: [] } } })), SpentUsageError);
});

test("status 不是 SUCCESS -> UsageFormatError，且不回显 status 原文", () => {
  try {
    checkUsageEnvelope(envelope({ status: "SENSITIVE_TEST_MARKER" }));
    assert.fail("应当抛错");
  } catch (error) {
    assert.ok(error instanceof UsageFormatError);
    assert.equal(error.message.includes("SENSITIVE_TEST_MARKER"), false, "message 里出现了原始响应");
    assert.equal(JSON.stringify(error.detail).includes("SENSITIVE_TEST_MARKER"), false, "detail 里出现了原始响应");
    assert.equal(error.detail.statusType, "string");
  }
});

test("command.name 不是 usage -> UsageFormatError，且不回显原文", () => {
  const raw = envelope().replace('"name":"usage"', '"name":"SENSITIVE_TEST_MARKER"');
  try {
    checkUsageEnvelope(raw);
    assert.fail("应当抛错");
  } catch (error) {
    assert.ok(error instanceof UsageFormatError);
    assert.equal(error.message.includes("SENSITIVE_TEST_MARKER"), false);
    assert.equal(JSON.stringify(error.detail).includes("SENSITIVE_TEST_MARKER"), false);
  }
});

test("不是 JSON -> UsageFormatError(not-json)，message 不含输入内容", () => {
  try {
    checkUsageEnvelope("SENSITIVE_TEST_MARKER not json");
    assert.fail("应当抛错");
  } catch (error) {
    assert.equal(error instanceof UsageFormatError, true);
    assert.equal(error.reason, "not-json");
    assert.equal(error.message.includes("SENSITIVE_TEST_MARKER"), false);
  }
});

test("同样输入下 SpentUsageError 与 UsageFormatError 可区分（熔断 vs 格式）", () => {
  const spent = (() => {
    try {
      checkUsageEnvelope(envelope({ num_turns: 2 }));
    } catch (e) {
      return e;
    }
  })();
  const format = (() => {
    try {
      checkUsageEnvelope(envelope({ status: "ERROR" }));
    } catch (e) {
      return e;
    }
  })();
  assert.equal(spent instanceof SpentUsageError, true);
  assert.equal(format instanceof SpentUsageError, false);
});

test("未知窗口：kind=other，且不会把含邮箱/长串的名字带进标签", () => {
  const raw = JSON.stringify({
    status: "SUCCESS",
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: {
      name: "usage",
      data: {
        groups: [
          { name: "sample@example.invalid", buckets: [{ id: "other-1", window: "7d hourly", remaining_fraction: 0.5 }] },
          { name: "Odd", buckets: [{ id: "x-weekly", window: "weekly", name: "ops-very-long-internal-bucket-name", remaining_fraction: 0.25 }] },
        ],
      },
    },
  });
  const { windows } = toWindows(checkUsageEnvelope(raw), "en");
  assert.equal(windows[0].label, "other · Unknown window");
  assert.equal(windows[1].label, "Odd · Weekly");
  for (const w of windows) assert.equal(/@/.test(w.label), false);
  // 普通的产品名照常显示；6h/1d 这类短窗口名也保留。
  const ok = JSON.stringify({
    status: "SUCCESS",
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-1d", window: "1d", name: "daily", remaining_fraction: 0.5 }] }] } },
  });
  assert.equal(toWindows(checkUsageEnvelope(ok), "en").windows[0].label, "Gemini · Unknown window · daily");
});

test("重复 id / 坏 fraction 被跳过并计数", () => {
  const raw = JSON.stringify({
    status: "SUCCESS",
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5 },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.4 },
              { id: "gemini-5h", window: "5h", remaining_fraction: "0.9" },
              { id: "bad id with spaces", window: "5h", remaining_fraction: 0.9 },
            ],
          },
        ],
      },
    },
  });
  const { windows, skipped } = toWindows(checkUsageEnvelope(raw), "en");
  assert.equal(windows.length, 1);
  assert.deepEqual(skipped, { duplicate: 1, fraction: 1, "id-shape": 1 });
});

test("没有任何窗口 -> UsageFormatError(empty)", () => {
  const raw = JSON.stringify({ status: "SUCCESS", num_turns: 0, usage: { total_tokens: 0 }, command: { name: "usage", data: { groups: [] } } });
  throws(() => toWindows(checkUsageEnvelope(raw)), UsageFormatError, /额度窗口/);
});

test("usedPercent 落在 0..100 并且最多一位小数", () => {
  const raw = JSON.stringify({
    status: "SUCCESS",
    num_turns: 0,
    usage: { total_tokens: 0 },
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.12345 },
              { id: "gemini-5h", window: "5h", remaining_fraction: -3 },
              { id: "gemini-monthly", window: "monthly", remaining_fraction: 9 },
            ],
          },
        ],
      },
    },
  });
  const { windows } = toWindows(checkUsageEnvelope(raw), "en");
  assert.deepEqual(
    windows.map((w) => w.usedPercent),
    [87.7, 100, 0],
  );
});

process.stdout.write("\n[env] CLI 环境白名单\n");
const { PRESERVE, DROP } = envInternals;
test("代理变量被保留（本机实测：没有代理时 /usage 会一直卡到超时）", () => {
  const env = cliEnv({ base: { PATH: "x", HTTPS_PROXY: "http://127.0.0.1:7890", https_proxy: "http://127.0.0.1:7890" }, home: "D:\\h" });
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(env.https_proxy, "http://127.0.0.1:7890");
  assert.deepEqual(describeNetworkEnv(env).sort(), ["HTTPS_PROXY", "https_proxy"]);
});

test("T3/MCP 与其它模型的密钥一律不进 CLI 环境", () => {
  const env = cliEnv({
    base: {
      PATH: "x",
      AGY_ACP_HOME: "1",
      T3_ACP_MCP_NODE: "1",
      T3_TOKEN: "1",
      DSH_HOME: "1",
      GEMINI_API_KEY: "1",
      GOOGLE_APPLICATION_CREDENTIALS: "1",
      ANTHROPIC_API_KEY: "1",
      OPENAI_API_KEY: "1",
      MY_SECRET_VALUE: "1",
      USERNAME: "u",
      ELECTRON_RUN_AS_NODE: "1",
    },
    home: "D:\\h",
  });
  for (const key of ["AGY_ACP_HOME", "T3_ACP_MCP_NODE", "T3_TOKEN", "DSH_HOME", "GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MY_SECRET_VALUE", "USERNAME", "ELECTRON_RUN_AS_NODE"]) {
    assert.equal(env[key], undefined, `${key} 不应传给 CLI`);
  }
  assert.ok(DROP.test("T3_ACP_MCP_ENTRYPOINT"));
  assert.ok(PRESERVE.has("HTTP_PROXY"));
});

test("HOME/USERPROFILE/TEMP/TMP/APPDATA/LOCALAPPDATA 全部落在给定沙箱", () => {
  const dirs = sandboxDirs(path.join(DATA_DIR, "t", "sandbox"));
  const env = cliEnv({ base: { PATH: "x", TEMP: "C:\\Windows\\Temp", APPDATA: "C:\\Users\\x\\AppData\\Roaming" }, home: dirs.home, dirs });
  for (const key of ["HOME", "USERPROFILE", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA"]) {
    assert.ok(isInside(env[key], dirs.sandbox), `${key} 应指向项目沙箱`);
  }
  assert.equal(env.TEMP, env.TMP);
});

test("--version / 关闭自动更新等开关不变", () => {
  const env = cliEnv({ base: { PATH: "x" }, home: "D:\\h" });
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(env.BROWSER, "false");
});

process.stdout.write("\n[version] 版本闸门\n");
test("解析 1.5.16，且满足最低版本", () => {
  assert.deepEqual(parseVersion("1.5.16\n"), [1, 5, 16]);
  assert.deepEqual(assertVersion(parseVersion("1.5.16")), [1, 5, 16]);
});

test("1.1.10 被拒绝（旧版会把 /usage 当对话发给模型）", () => {
  assert.throws(() => assertVersion([1, 1, 10]), /太旧/);
  assert.equal(gte([1, 1, 11], MIN_VERSION), true);
  assert.equal(gte([1, 5, 0], [1, 5]), true);
});

test("读不出版本 -> 报错", () => {
  assert.throws(() => assertVersion(parseVersion("no digits here")), /读不出/);
});

process.stdout.write("\n[run] 输出收尾判定\n");
test("完整 JSON 判定", () => {
  assert.equal(looksCompleteJson('{"a":1}'), true);
  assert.equal(looksCompleteJson('{"a":1'), false);
  assert.equal(looksCompleteJson('{"a":"}"}'), true);
  assert.equal(looksCompleteJson('[]'), false);
  assert.equal(looksCompleteJson('{"a":"x\\"}y"}'), true);
  // 配平但解析不了的不算终态：否则会提前收树，把还能补全的输出截掉。
  assert.equal(looksCompleteJson('{"a":}'), false);
  assert.equal(looksCompleteJson('{"a":1,}'), false);
  assert.equal(looksCompleteJson('{"a":1} {"b":2}'), false);
});

process.stdout.write("\n[decode] 解码\n");
test("UTF-8 / BOM / UTF-16LE 都能解开", () => {
  assert.equal(decodeOutput(Buffer.from('{"a":1}', "utf8")), '{"a":1}');
  assert.equal(decodeOutput(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}")])), "{}");
  assert.equal(decodeOutput(Buffer.from('{"a":1}', "utf16le")), '{"a":1}');
  assert.equal(headHex(Buffer.from("1.5.")), "31 2e 35 2e");
});

process.stdout.write("\n[safe-path] 安全删除\n");
test("项目 data 下的子路径可以删", () => {
  const target = path.join(DATA_DIR, "x", "y");
  assert.equal(assertSafeDeleteTarget(target), path.resolve(target));
  assert.equal(isInside(target, DATA_DIR), true);
});

test("C: / 盘符根 / 越界 / data 本身 / 项目根 一律拒绝", () => {
  for (const bad of ["C:\\Users\\x", "C:\\", "D:\\", DATA_DIR, PROJECT_ROOT, path.join(DATA_DIR, "..", "src"), "relative\\path", ""]) {
    assert.throws(() => assertSafeDeleteTarget(bad), /拒绝|必须|为空/);
  }
});

process.stdout.write("\n[config] 配置校验\n");
test("host 只能是 127.0.0.1", () => {
  assert.throws(() => validate({ ...TEST_CONFIG, host: "0.0.0.0" }), /127\.0\.0\.1/);
  assert.throws(() => validate({ ...TEST_CONFIG, host: "localhost" }), /127\.0\.0\.1/);
});

test("端口/超时/quietMs 边界", () => {
  assert.throws(() => validate({ ...TEST_CONFIG, port: 0 }), /port/);
  assert.throws(() => validate({ ...TEST_CONFIG, port: 70000 }), /port/);
  assert.throws(() => validate({ ...TEST_CONFIG, runTimeoutMs: 1000 }), /runTimeoutMs/);
  assert.throws(() => validate({ ...TEST_CONFIG, quietMs: 50 }), /quietMs/);
  assert.equal(validate({ ...TEST_CONFIG, port: "8731" }).port, 8731);
});

test("token 不能含空白；redact 后不出现原值", () => {
  assert.throws(() => validate({ ...TEST_CONFIG, token: "a b" }), /空白/);
  const red = redactConfig({ ...DEFAULT_CONFIG, token: "secret-value" });
  assert.equal(red.token, "<已设置>");
  assert.equal(JSON.stringify(red).includes("secret-value"), false);
});

test("label 为空时回落到 providerInstanceId", () => {
  assert.equal(validate({ ...TEST_CONFIG, label: "" }).label, "antigravity");
});

process.stdout.write(`\n${passed} 项通过\n`);
