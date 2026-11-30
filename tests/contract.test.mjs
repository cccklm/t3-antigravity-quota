// HTTP 契约测试：完全按 T3 0.1.13 的读取方式检查 /usage、/status 与错误码。
// 用假的 reader（不跑 CLI），只验证 HTTP 层。

import assert from "node:assert/strict";
import http from "node:http";
import { createServer, listen, authorized } from "../src/server.mjs";

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
    process.stdout.write(`  ok   ${name}\n`);
  } catch (error) {
    process.stdout.write(`  FAIL ${name}\n       ${String(error?.message ?? error).split("\n")[0]}\n`);
    process.exitCode = 1;
  }
};

/** 一个可控的假 reader：usage() 返回我们指定的东西。 */
function fakeReader(state) {
  let kicked = 0;
  return {
    get kicked() {
      return kicked;
    },
    verify: async () => {},
    usage: () => state.usage,
    status: () => state.status,
    kick: () => {
      kicked++;
    },
  };
}

const GOOD = {
  ok: true,
  ageMs: 1200,
  body: {
    version: 1,
    accounts: [
      {
        id: "antigravity",
        label: "antigravity",
        providerInstanceId: "antigravity",
        windows: [
          { id: "gemini-weekly", kind: "weekly", label: "Gemini · 每周", usedPercent: 31.1, resetsAt: "2026-12-03T07:05:09.000Z" },
          { id: "gemini-5h", kind: "session", label: "Gemini · 5 小时", usedPercent: 8, resetsAt: "2026-11-30T12:17:42.000Z" },
          { id: "3p-weekly", kind: "weekly", label: "Claude 与 GPT（共用） · 每周", usedPercent: 0 },
          { id: "3p-5h", kind: "session", label: "Claude 与 GPT（共用） · 5 小时", usedPercent: 0 },
        ],
      },
    ],
  },
};
const COLD = { ok: false, ageMs: null, reason: "还没有成功读取过额度", body: { version: 1, accounts: [] } };

/** 发请求；默认带 Host 127.0.0.1（和 T3 一样）。 */
function req(port, path, { method = "GET", headers = {}, body = null, raw = null } = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    const r = http.request({ host: "127.0.0.1", port, path, method, headers, timeout: 5000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json, bytes: Buffer.byteLength(text), ms: Date.now() - started });
      });
    });
    r.on("error", (e) => resolve({ status: 0, error: e.code ?? e.message }));
    if (raw) r.write(raw);
    else if (body) r.write(JSON.stringify(body));
    r.end();
  });
}

async function withServer(reader, fn, { token = "", onShutdown } = {}) {
  const server = createServer({ token, reader, log: () => {}, onShutdown });
  await listen(server, { host: "127.0.0.1", port: 0 });
  const port = server.address().port;
  try {
    return await fn(port);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

process.stdout.write("\n[contract] GET /usage\n");

await test("200 + version=1 + 4 个窗口，字段只含 T3 认识的那些", async () => {
  const reader = fakeReader({ usage: GOOD, status: {} });
  await withServer(reader, async (port) => {
    const r = await req(port, "/usage");
    assert.equal(r.status, 200);
    assert.equal(r.json.version, 1);
    assert.equal(r.json.accounts.length, 1);
    const [a] = r.json.accounts;
    assert.deepEqual(Object.keys(a).sort(), ["id", "label", "providerInstanceId", "windows"]);
    assert.equal(a.providerInstanceId, "antigravity");
    for (const w of a.windows) {
      assert.deepEqual(Object.keys(w).sort().filter((k) => !["resetsAt"].includes(k)), ["id", "kind", "label", "usedPercent"]);
      assert.ok(["session", "weekly", "monthly", "other"].includes(w.kind));
      assert.ok(w.usedPercent >= 0 && w.usedPercent <= 100);
    }
    assert.equal(r.bytes < 1024 * 1024, true);
    assert.match(r.headers["content-type"], /application\/json/);
    assert.equal(r.headers["cache-control"], "no-store");
  });
});

await test("T3 每次 GET /usage 后都会踢一次刷新（但 GET 本身不等 CLI）", async () => {
  const reader = fakeReader({ usage: GOOD, status: {} });
  await withServer(reader, async (port) => {
    await req(port, "/usage");
    await req(port, "/usage");
    assert.equal(reader.kicked, 2);
  });
});

await test("冷启动 -> 503 + 空 accounts（不能只加 meta 字段）", async () => {
  await withServer(fakeReader({ usage: COLD, status: {} }), async (port) => {
    const r = await req(port, "/usage");
    assert.equal(r.status, 503);
    assert.deepEqual(r.json, { version: 1, accounts: [] });
    assert.equal(r.headers["retry-after"], "5");
  });
});

await test("过期/失败同样是 503 + 空 accounts，不夹带旧窗口", async () => {
  const expired = { ok: false, ageMs: 90000, reason: "缓存已过期", body: { version: 1, accounts: [] } };
  await withServer(fakeReader({ usage: expired, status: {} }), async (port) => {
    const r = await req(port, "/usage");
    assert.equal(r.status, 503);
    assert.equal(r.json.accounts.length, 0);
  });
});

await test("25 个并发 GET 都是 200 且结构一致", async () => {
  await withServer(fakeReader({ usage: GOOD, status: {} }), async (port) => {
    const all = await Promise.all(Array.from({ length: 25 }, () => req(port, "/usage")));
    assert.equal(all.filter((r) => r.status === 200).length, 25);
    for (const r of all) assert.equal(r.json.accounts[0].windows.length, 4);
  });
});

await test("20 个并发请求每个都在 1 秒内返回（GET 不阻塞在 CLI 上）", async () => {
  await withServer(fakeReader({ usage: GOOD, status: {} }), async (port) => {
    const all = await Promise.all(Array.from({ length: 20 }, () => req(port, "/usage")));
    assert.equal(Math.max(...all.map((r) => r.ms)) < 1000, true);
  });
});

await test("方法不是 GET -> 405 + Allow", async () => {
  await withServer(fakeReader({ usage: GOOD, status: {} }), async (port) => {
    for (const method of ["POST", "PUT", "DELETE", "HEAD"]) {
      const r = await req(port, "/usage", { method });
      assert.equal(r.status, 405, `${method} 应当是 405`);
      assert.equal(r.headers.allow, "GET");
    }
  });
});

await test("未知路径 -> 404", async () => {
  await withServer(fakeReader({ usage: GOOD, status: {} }), async (port) => {
    assert.equal((await req(port, "/nope")).status, 404);
    assert.equal((await req(port, "/usage/extra")).status, 404);
    assert.equal((await req(port, "/")).status, 404);
  });
});

await test("配了 token：无 bearer 401，错 bearer 401，对 bearer 200", async () => {
  await withServer(
    fakeReader({ usage: GOOD, status: {} }),
    async (port) => {
      assert.equal((await req(port, "/usage")).status, 401);
      assert.equal((await req(port, "/usage", { headers: { authorization: "Bearer wrong" } })).status, 401);
      const ok = await req(port, "/usage", { headers: { authorization: "Bearer right-token" } });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.accounts[0].windows.length, 4);
    },
    { token: "right-token" },
  );
});

await test("配了 token：/status 也要 bearer", async () => {
  await withServer(
    fakeReader({ usage: GOOD, status: { state: "ok" } }),
    async (port) => {
      assert.equal((await req(port, "/status")).status, 401);
      assert.equal((await req(port, "/status", { headers: { authorization: "Bearer t" } })).status, 200);
    },
    { token: "t" },
  );
});

await test("verify() 在读之前被调用（账号变化立刻作废）", async () => {
  let verified = 0;
  const reader = fakeReader({ usage: GOOD, status: {} });
  reader.verify = async () => {
    verified++;
  };
  await withServer(reader, async (port) => {
    await req(port, "/usage");
    assert.equal(verified, 1);
  });
});

await test("Host 头不是回环 -> 421（挡 DNS rebinding）", async () => {
  await withServer(fakeReader({ usage: GOOD, status: {} }), async (port) => {
    const r = await req(port, "/usage", { headers: { host: "evil.example.com" } });
    assert.equal(r.status, 421);
  });
});

await test("/health 不需要 bearer，其它方法 405", async () => {
  await withServer(
    fakeReader({ usage: GOOD, status: {} }),
    async (port) => {
      assert.equal((await req(port, "/health")).status, 200);
      assert.equal((await req(port, "/health", { method: "POST" })).status, 405);
    },
    { token: "t" },
  );
});

process.stdout.write("\n[contract] GET /status\n");

await test("/status 带人看的诊断信息，但默认不暴露 C: 登录目录路径", async () => {
  const status = {
    state: "ok",
    lastSuccessAt: "2026-11-30T10:00:00.000Z",
    auth: { profileDirectory: "C:\\Users\\x\\.t3\\userdata\\providers\\antigravity\\abc", identity: "abc123", acl: null },
    cli: { version: "1.5.20", lastRun: { ms: 5326, endedBy: "quiet", stdoutBytes: 2036 } },
    spent: null,
    error: null,
  };
  await withServer(fakeReader({ usage: GOOD, status }), async (port) => {
    const r = await req(port, "/status");
    assert.equal(r.status, 200);
    // JSON 里反斜杠会被转义成 \\，所以按目录名判断，不按原始路径串。
    assert.equal(r.text.includes("userdata"), false, "默认不应出现登录目录");
    assert.equal(r.json.auth.profileDirectory, "<已隐藏；需要时加 ?paths=1>");
    const withPaths = await req(port, "/status?paths=1");
    assert.equal(withPaths.json.auth.profileDirectory.includes("userdata"), true);
    // 诊断里不该出现任何凭据字段
    for (const key of ["token", "managementKey", "authorization", "accessToken", "refreshToken"]) {
      assert.equal(new RegExp(`"${key}"`, "i").test(r.text), false, `status 里出现了 ${key}`);
    }
  });
});

await test("/status 在 READER 抛错时 500，但 /usage 不受影响", async () => {
  const reader = fakeReader({ usage: GOOD, status: {} });
  reader.status = () => {
    throw new Error("boom");
  };
  await withServer(reader, async (port) => {
    assert.equal((await req(port, "/status")).status, 500);
    assert.equal((await req(port, "/usage")).status, 200);
  });
});

process.stdout.write("\n[contract] POST /__shutdown\n");

await test("/__shutdown 只接受 POST + 回环，调用后触发 onShutdown", async () => {
  let called = 0;
  const reader = fakeReader({ usage: GOOD, status: {} });
  await withServer(reader, async (port) => {
    assert.equal((await req(port, "/__shutdown")).status, 405);
    const r = await req(port, "/__shutdown", { method: "POST" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { stopping: true });
  }, { onShutdown: () => called++ });
  // setImmediate 之后才调用
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(called, 1);
});

await test("/__shutdown 需要 bearer（配了 token 时）", async () => {
  const reader = fakeReader({ usage: GOOD, status: {} });
  // 这里不挂 onShutdown：调用后不应触发真正的关闭，只看状态码。
  const server = createServer({ token: "k", reader, log: () => {} });
  await listen(server, { host: "127.0.0.1", port: 0 });
  const port = server.address().port;
  try {
    assert.equal((await req(port, "/__shutdown", { method: "POST" })).status, 401);
    assert.equal((await req(port, "/__shutdown", { method: "POST", headers: { authorization: "Bearer k" } })).status, 503, "没挂 onShutdown 时应当是 503");
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

process.stdout.write("\n[contract] authorized()\n");

await test("无 token 一律放行；有 token 时大小写/前缀都严格", () => {
  assert.equal(authorized(undefined, ""), true);
  assert.equal(authorized("Bearer x", ""), true);
  assert.equal(authorized("Bearer abc", "abc"), true);
  assert.equal(authorized("bearer abc", "abc"), false);
  assert.equal(authorized("Bearer abcd", "abc"), false);
  assert.equal(authorized("Bearer abc ", "abc"), true); // 头尾空白会被 trim
  assert.equal(authorized("Token abc", "abc"), false);
});

process.stdout.write(`\n${passed} 项通过\n`);
