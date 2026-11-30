// 额度读取 + 缓存 + 后台刷新 + 并发合并。
//
// T3 对 HTTP 额度源的 GET 有 10 秒超时、1 MiB 上限，冷启动和并发都会打到同一个地址。
// 所以这里 GET 永远只读内存，CLI 永远在后台跑；同一时刻最多一个 CLI 读取。
//
// 「绝不把过期结果伪装成实时」：T3 的 HttpQuotaAccount 契约里没有 status/error 字段，
// 任何多余字段都会被它忽略。因此过期/冷启动/失败一律在 HTTP 层用 503 表达（见 server.mjs），
// 最后一次成功的数据只留给 /status 给人看，不冒充当前值。
//
// 账号变化：T3 换账号/退出登录只改登录文件，不会通知我们。所以两处都查：
//   1) 每次刷新「读之前」看一次身份——变了就立刻作废旧窗口（TTL 内也能立刻生效）；
//   2) 「读之后」再比一次——读取期间变的，这次结果直接丢，并把缓存清空。

import path from "node:path";
import { STATE_DIR } from "./config.mjs";
import { ProbeError, createProbe } from "./probe.mjs";

const now = () => Date.now();

export function createReader(
  config,
  { sandboxDirs, stateFile = path.join(STATE_DIR, "probe.json"), log = () => {}, clock = now, probe, watchAuthMs = 15_000 } = {},
) {
  const p = probe ?? createProbe(config, { sandboxDirs, log, stateFile, clock });
  const cache = {
    at: null, // 最后一次成功读取完成的时间
    dataAt: null, // 该结果对应的读取开始时间（结果更像「那个时刻」的现状）
    windows: null,
    skipped: null,
    identity: null,
    error: null, // { kind, reason, message, at }
    lastAttemptAt: null,
    lastDurationMs: null,
    nextRetryAt: null,
    totalRuns: 0,
    failedRuns: 0,
  };
  let inflight = null;
  let discardInflight = false;
  let authCheck = null;
  let waiters = [];
  let stopped = false;
  let lastAuthFingerprint = null;

  const expired = () => cache.at === null || clock() - cache.at >= config.cacheMs;
  const retryBlocked = () => Boolean(cache.error) && cache.nextRetryAt !== null && clock() < cache.nextRetryAt;

  function settle() {
    const list = waiters;
    waiters = [];
    for (const fn of list) fn();
  }

  // 退避重试只由一个（可重置的）定时器驱动：T3 拉取再频繁也不会变成重试触发点。
  let retryTimer = null;
  function scheduleRetry() {
    if (stopped) return;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!stopped) refresh({ allowRetry: true }).catch(() => {});
    }, config.retryAfterErrorMs);
    retryTimer.unref?.();
  }
  function cancelRetry() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  }

  /** 作废当前窗口（换账号/退出登录/读取期间身份变化时）。 */
  function invalidate(reason, identity, { discardInFlight = false } = {}) {
    // 在飞的读取属于旧身份：结果必须丢弃，不能落进缓存（只针对「正在读的时候发现变化」）。
    if (discardInFlight) discardInflight = true;
    cache.windows = null;
    cache.skipped = null;
    cache.at = null;
    cache.identity = identity ?? null;
    cache.error = { kind: "auth", reason: "auth-changed", message: reason, at: clock() };
    cache.nextRetryAt = null; // 立刻允许按新身份重新读
    // 不是失败（不进制退避），也不该立刻自动重跑：由下一个 /usage 请求或定时刷新来读新账号。
    log(`登录来源发生变化（${reason}），已作废缓存`);
  }

  /** 取当前登录身份（只在 probe 真的实现了 identity 时）。 */
  function readIdentity() {
    if (typeof p.identity !== "function") return Promise.resolve(null);
    return Promise.resolve(p.identity()).catch(() => null);
  }

  /**
   * 查一次登录身份；和上次不同就作废缓存。
   * 并发调用合并成一次（/usage 每个请求都会调它，不能每次都读文件）。
   */
  function checkIdentity(reason = "T3 的登录令牌或账号状态改变") {
    if (authCheck) return authCheck;
    authCheck = (async () => {
      const id = await readIdentity();
      if (id === null) return null;
      if (lastAuthFingerprint === null) {
        lastAuthFingerprint = id;
        cache.identity = cache.identity ?? id;
        return id;
      }
      if (id !== lastAuthFingerprint) {
        lastAuthFingerprint = id;
        invalidate(reason, id);
        // 有监听器（/status、定时器、GET 自身）发现变化时立刻读新账号：旧数据此时已经清掉，
        // 所以即便新数据在这一个 tick 就回来了，也只能是新账号的。
        refresh().catch(() => {});
      }
      return id;
    })().finally(() => {
      authCheck = null;
    });
    return authCheck;
  }

  async function refresh({ force = false, allowRetry = false, afterInvalidated = null } = {}) {
    if (inflight) return inflight;
    if (stopped) return null;
    // 退避只拦自动触发；force（启动/人工）与 allowRetry（退避定时器）本来就要跑。
    if (retryBlocked() && !force && !allowRetry) return null;
    // 出错后只有 force/allowRetry 才重试；成功后的数据只在过期时才重读。
    // 唯一例外：缓存被「换账号」作废时（不是失败，也没数据可显示）允许立刻读新账号。
    const invalidated = cache.error?.reason === "auth-changed";
    const hasError = Boolean(cache.error) && !invalidated;
    const notFresh = cache.windows === null || expired();
    if (!force && !allowRetry && (hasError || !notFresh)) return null;
    const started = clock();
    const takeDiscard = () => {
      const v = discardInflight;
      discardInflight = false;
      return v;
    };
    inflight = (async () => {
      cache.lastAttemptAt = started;
      cache.totalRuns++;
      // 换账号后旧结果必须立刻消失（包括 200 之后紧跟的那次 kick 触发的读取）。
      const wasInvalidated = cache.error?.reason === "auth-changed";
      try {
        const id = await checkIdentity();
        takeDiscard();
        if (wasInvalidated) {
          cache.windows = null;
          cache.at = null;
          // 换账号那一刻起旧数据就作废了：这次 GET 必须先报 503，再在后台读新账号。
          if (typeof afterInvalidated === "function") afterInvalidated();
        }
        const result = await p.readOnce();
        if (takeDiscard()) return null;
        // 读取期间身份变了（T3 里换了账号/退出/刷新令牌）：这份结果不算当前账号的。
        const after = await readIdentity();
        if (id !== null && after !== null && after !== lastAuthFingerprint) {
          lastAuthFingerprint = after;
          invalidate("读取期间 T3 的登录状态发生了变化", after, { discardInFlight: true });
          throw Object.assign(new Error("superseded"), { name: "SupersededRead" });
        }
        cache.windows = result.windows;
        cache.skipped = result.skipped;
        // probe 可能因为「结构上无法读身份」而不带 identity：那就沿用刚查到的指纹。
        cache.identity = result.identity ?? id ?? null;
        lastAuthFingerprint = result.identity ?? id ?? lastAuthFingerprint;
        cache.dataAt = started;
        cache.at = clock();
        cache.error = null;
        cache.nextRetryAt = null;
        if (result.copyRefreshed) log("CLI 刷新了沙箱里的登录副本（来源文件未改动）");
        cancelRetry();
        return result;
      } catch (error) {
        // 作废是「已经处理过的状态变化」，不是一次失败：保留 invalidate() 写下的原因。
        if (error?.name === "SupersededRead" || takeDiscard()) return null;
        cache.failedRuns++;
        const probeError = error instanceof ProbeError ? error : new ProbeError("cli", String(error?.message ?? error));
        cache.error = {
          kind: probeError.kind,
          reason: probeError.reason || "",
          message: probeError.message,
          at: clock(),
        };
        // 旧数据不能挂在「已经出错的账号」下面继续显示。
        cache.windows = null;
        cache.at = null;
        // 疑似消耗/未登录/配置类问题不自动重试：靠人工处理后重启（node scripts/reset-spent.mjs --force）。
        // 其余临时问题（超时、CLI 退出异常）按 retryAfterErrorMs 退避，由这里的定时器驱动。
        const manual = probeError.kind === "spent" || (probeError.kind === "auth" && probeError.reason !== "unstable");
        cache.nextRetryAt = manual ? null : clock() + config.retryAfterErrorMs;
        if (!manual && config.retryAfterErrorMs > 0) scheduleRetry();
        log(`读取额度失败（${probeError.kind}${probeError.reason ? "/" + probeError.reason : ""}）：${probeError.message}`);
        return null;
      } finally {
        cache.lastDurationMs = clock() - started;
        inflight = null;
        settle();
      }
    })();
    return inflight;
  }

  /**
   * 不阻塞地踢一次后台刷新。只有在「还没数据」或「真过期」时才跑 CLI：
   * 出错后的重试由 retryAfterErrorMs 的定时器负责，/usage 的每个请求不能变成重试触发点。
   */
  function kick(options = {}) {
    const { force = false } = options;
    if (inflight || stopped) return;
    // 有错误（熔断/超时/未登录）时 kick 一律不跑 CLI，必须靠定时器或人工处理。
    if (cache.error && cache.error.reason !== "auth-changed") return;
    if (!force && !expired()) return;
    refresh(options).catch(() => {});
  }

  /**
   * 等一次在飞/被排队的刷新结束（脚本与测试用；HTTP 请求不会用它等 CLI）。
   * 依次等待：已登记的 waiters、下一次刷新的完成、兜底超时；轮询期间状态再变就继续等。
   */
  async function wait(ms) {
    const deadline = clock() + ms;
    // 1) 已经登记的等待
    if (waiters.length) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    // 2) 还有在飞的读取就等它；没有就等一次「将要发生」的刷新（换账号后是这种）。
    while (clock() < deadline) {
      if (inflight) {
        await inflight.catch(() => {});
        continue;
      }
      const before = cache.lastAttemptAt;
      refresh().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (!inflight && cache.lastAttemptAt !== before) return;
    }
  }

  /** 此刻是否应该对 T3 给出数据（同步、只读内存）。 */
  function freshNow() {
    const ageMs = cache.at === null ? null : clock() - cache.at;
    return { fresh: ageMs !== null && ageMs < config.cacheMs && cache.windows !== null, ageMs };
  }

  /**
   * /usage 用的判定：只有「新鲜的成功结果」才算 ok。
   * 返回 { ok: true, ageMs, body } 或 { ok: false, ageMs, reason, body }。
   * body 只包含 T3 认识的字段；失败时是空 accounts（配合 HTTP 503）。
   * 注意：返回值是给人/HTTP 层读的快照，不是发给 T3 的原文——extra 只在 /status 里出现。
   */
  function usage() {
    const { fresh, ageMs } = freshNow();
    if (fresh) {
      return {
        ok: true,
        ageMs,
        reason: "",
        body: {
          version: 1,
          accounts: [
            {
              id: config.providerInstanceId,
              label: config.label,
              providerInstanceId: config.providerInstanceId,
              windows: cache.windows,
            },
          ],
        },
      };
    }
    const reason = cache.error
      ? `上一次读取失败：${cache.error.message}`
      : cache.windows === null
        ? "还没有成功读取过额度"
        : "缓存已过期";
    return { ok: false, ageMs, reason, body: { version: 1, accounts: [] } };
  }

  /**
   * /status 用的详细快照：给人排查，可以让它包含最后成功数据，但不给 T3。
   * usageHttpStatus 直接取自 usage()，避免两处各算一次、出现「/usage 503 而 /status 说 200」。
   */
  function status() {
    const { fresh, ageMs } = freshNow();
    const u = usage();
    return {
      version: 1,
      state: u.ok ? "ok" : cache.error ? "error" : "cold",
      usageHttpStatus: u.ok ? 200 : 503,
      usageReason: u.ok ? null : u.reason,
      refreshing: inflight !== null,
      cacheMs: config.cacheMs,
      lastSuccessAt: cache.at ? new Date(cache.at).toISOString() : null,
      ageMs,
      lastAttemptAt: cache.lastAttemptAt ? new Date(cache.lastAttemptAt).toISOString() : null,
      lastDurationMs: cache.lastDurationMs,
      nextRetryAt: cache.nextRetryAt ? new Date(cache.nextRetryAt).toISOString() : null,
      runs: { total: cache.totalRuns, failed: cache.failedRuns },
      error: cache.error
        ? { kind: cache.error.kind, reason: cache.error.reason, message: cache.error.message, at: new Date(cache.error.at).toISOString() }
        : null,
      spent: p.spent ? { reason: p.spent.reason, fields: p.spent.fields, at: new Date(p.spent.at).toISOString() } : null,
      cli: {
        binary: config.binaryPath,
        version: p.state.version ? p.state.version.join(".") : null,
        lastRun: p.state.lastRun ?? null, // { ms, endedBy, stdoutBytes }，不含原文
      },
      auth: {
        profileDirectory: config.profileDirectory,
        identity: lastAuthFingerprint,
        acl: p.state.lastAcl ?? null,
      },
      // 仅供人工排查；永远不会从 /usage 返回。
      lastGood: cache.windows === null ? null : { at: cache.at ? new Date(cache.at).toISOString() : null, stale: !fresh, windows: cache.windows },
    };
  }

  async function stop() {
    stopped = true;
    cancelRetry();
    return p.dispose();
  }

  /**
   * 定时看登录身份：T3 在 TTL 内换账号/退出时，不用等 /usage 或下一次刷新也能立刻作废。
   * 只在服务里用；测试里可以设 watchAuthMs=0 关掉。
   */
  let watchTimer = null;
  if (watchAuthMs > 0) {
    watchTimer = setInterval(() => {
      if (!stopped) checkIdentity().catch(() => {});
    }, watchAuthMs);
    watchTimer.unref?.();
  }

  return {
    usage,
    status,
    kick,
    refresh,
    wait,
    stop,
    cache,
    probe: p,
    checkIdentity,
    /** HTTP 入口在读之前调它：只做文件指纹比较，很快，不会等 CLI。 */
    verify: () => checkIdentity(),
    /** 停掉定时身份检查（服务退出/测试收尾）。 */
    disposeWatcher() {
      if (watchTimer) clearInterval(watchTimer);
      watchTimer = null;
    },
  };
}
