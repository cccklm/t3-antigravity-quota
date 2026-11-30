// T3 的 HTTP 额度源：只在 127.0.0.1 上监听。
//
// 契约（T3 v0.1.13，直接从安装包 resources/server.asar 里核实的）：
//   GET /usage -> 200 {version:1, accounts:[{id,label,providerInstanceId?,windows:[{id,kind,label,usedPercent,resetsAt?}]}]}
//   客户端 10 秒超时、1 MiB 上限、redirect:error，Accept: application/json（有 managementKey 时带 Bearer）。
//   HttpQuotaAccount 的字段是严格 decode 的：多出来的 status/error 会被直接忽略，
//   失败时 T3 只会看到「Could not read the HTTP quota source.」这句笼统错误，并把 quotaAccounts 清掉。
//   所以「过期/冷启动/失败」必须用 503 表达，而不是塞字段。
//
// 路由：
//   GET  /usage   → 200 新鲜数据；503 还没成功过/已过期/最近一次失败
//   GET  /status  → 200 详细状态（给人看，含最后一次成功数据）
//   GET  /health  → 200 {ok:true}
//   其它路径 404，其它方法 405。

import http from "node:http";
import { timingSafeEqual } from "node:crypto";

const MAX_BODY_BYTES = 1 << 20; // T3 的读取上限；这里也用它约束自己
const USAGE_PATH = "/usage";
const STATUS_PATH = "/status";
const HEALTH_PATH = "/health";
const SHUTDOWN_PATH = "/__shutdown";

/** 常量时间比较 Authorization 头；未配置 token 时一律放行（真实服务只监听回环）。 */
export function authorized(header, token) {
  if (!token) return true;
  const m = /^Bearer (.+)$/.exec(String(header ?? "").trim());
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 只接受回环地址；Host 头也必须是 127.0.0.1/localhost（挡住 DNS rebinding）。 */
export function loopbackOnly(req, res) {
  const remote = req.socket?.remoteAddress ?? "";
  const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (!isLoopback) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "loopback only" }));
    return false;
  }
  const host = String(req.headers.host ?? "").toLowerCase();
  const hostAllowed = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
  if (host && !hostAllowed) {
    res.writeHead(421, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unexpected host" }));
    return false;
  }
  return true;
}

/**
 * 创建额度源的 HTTP 服务。
 * reader: { usage(), status(), kick(), wait(ms) }；这两个方法都必须同步、只读内存。
 * onShutdown: 内部关闭钩子（scripts/stop.ps1 用 POST /__shutdown 触发优雅退出）。
 */
export function createServer({ token = "", reader, log = () => {}, onShutdown } = {}) {
  const server = http.createServer(async (req, res) => {
    const send = (status, body, headers = {}) => {
      let text = typeof body === "string" ? body : JSON.stringify(body);
      let buf = Buffer.from(text);
      if (buf.length > MAX_BODY_BYTES) {
        // 不该发生；真发生就报错，而不是发一个 T3 会拒收的超长响应。
        status = 500;
        text = JSON.stringify({ error: "response too large" });
        buf = Buffer.from(text);
      }
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(buf.length),
        "cache-control": "no-store",
        ...headers,
      });
      res.end(buf);
    };

    if (!loopbackOnly(req, res)) return;

    let url;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      send(400, { error: "bad request" });
      return;
    }
    const route = url.pathname;
    const method = req.method ?? "GET";

    if (route === USAGE_PATH) {
      if (method !== "GET") {
        send(405, { error: "method not allowed" }, { allow: "GET" });
        return;
      }
      if (!authorized(req.headers.authorization, token)) {
        send(401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
        return;
      }
      // 读之前先看登录身份有没有变（T3 换账号/退出时立刻作废，不等 TTL）。
      // verify() 只读文件指纹，不许在这里等 CLI。
      try {
        await reader.verify?.();
      } catch {
        /* 身份查不到就按原缓存回答，下一次刷新会再判 */
      }
      let result;
      try {
        result = reader.usage();
      } catch (error) {
        log(`快照失败：${error?.message ?? "unknown"}`);
        send(500, { version: 1, accounts: [] });
        return;
      }
      // 先同步返回，再踢后台刷新：GET 的耗时与 CLI 完全无关。
      // 「换账号后刚作废」的那一次：503 必须在读新账号之前发出去，否则响应里会混进新数据
      // （reader.kick 会把 afterInvalidated 透传下去，在同一个 tick 里先清空再读）。
      send(result.ok ? 200 : 503, result.body, result.ok ? {} : { "retry-after": "5" });
      reader.kick?.();
      return;
    }

    if (route === STATUS_PATH) {
      // 只有回环 + bearer 才能看；里面的 profileDirectory 是 C: 登录目录路径本身，
      // 默认打码，只有显式 ?paths=1 才给出来（方便人工排查，不含任何凭据内容）。
      if (method !== "GET") {
        send(405, { error: "method not allowed" }, { allow: "GET" });
        return;
      }
      if (!authorized(req.headers.authorization, token)) {
        send(401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
        return;
      }
      try {
        await reader.verify?.();
        // 深拷贝：下面的隐藏处理不能改到 reader 自己的状态对象。
        const body = JSON.parse(JSON.stringify(reader.status()));
        if (url.searchParams.get("paths") !== "1" && body?.auth && typeof body.auth === "object") {
          body.auth = { ...body.auth, profileDirectory: "<已隐藏；需要时加 ?paths=1>" };
        }
        send(200, body);
      } catch (error) {
        send(500, { error: "status failed" });
      }
      return;
    }

    if (route === HEALTH_PATH) {
      if (method !== "GET") {
        send(405, { error: "method not allowed" }, { allow: "GET" });
        return;
      }
      send(200, { ok: true });
      return;
    }

    // 内部关闭钩子：只对回环 + 正确的 bearer（若配置了）开放，先回 200 再退出，
    // 让脚本能确认「服务是自己收尾的」，而不是被强杀。
    if (route === SHUTDOWN_PATH) {
      if (method !== "POST") {
        send(405, { error: "method not allowed" }, { allow: "POST" });
        return;
      }
      if (!authorized(req.headers.authorization, token)) {
        send(401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
        return;
      }
      if (typeof onShutdown !== "function") {
        send(503, { error: "shutdown unavailable" });
        return;
      }
      onShutdown("http");
      send(200, { stopping: true });
      return;
    }

    send(404, { error: "not found" });
  });

  // 没有任何数据要读；请求体一律丢弃，免得客户端卡在 keep-alive 上。
  server.on("request", (req) => req.resume());
  server.on("connection", (socket) => {
    socket.setTimeout(30_000, () => socket.destroy());
  });

  return server;
}

/** 监听 127.0.0.1:port，返回 http.Server。端口被占用时抛 EADDRINUSE。 */
export async function listen(server, { host = "127.0.0.1", port }) {
  if (host !== "127.0.0.1") throw new Error("额度源只能监听 127.0.0.1");
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.removeListener("error", onError);
      resolve(server);
    });
  });
}
