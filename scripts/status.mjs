// 查看额度源状态：进程、端口、/usage 的 HTTP 结果、/status 的详细快照。
// 用法: node scripts/status.mjs [--json] [--token <bearer>] [--paths]
// 退出码：0 正常运行且 /usage 正在给出新鲜数据；2 进程在跑但 /usage 是 503（冷启动/过期/失败）；1 未运行。
// 服务配了 token 时必须带 bearer（--token / AGY_QUOTA_TOKEN / data/service.json），否则只会看到 401。

import { bearerFor, httpJson, readPidFile, serviceStatus } from "./lib/process.mjs";

const asJson = process.argv.includes("--json");
const withPaths = process.argv.includes("--paths");

const service = await serviceStatus();
if (!service.running) {
  const info = await readPidFile();
  const payload = { running: false, reason: service.reason, pidFile: info };
  if (asJson) console.log(JSON.stringify(payload, null, 2));
  else {
    console.log(`未运行：${service.reason}`);
    if (info) console.log(`（残留 pid 文件：pid=${info.pid} ${info.startedAt ?? ""}）`);
  }
  process.exitCode = 1;
} else {
  const { pid, host, port, url, startedAt, tokenRequired } = service.info;
  const secret = bearerFor(service.info);
  if (tokenRequired && !secret) {
    console.error("服务要求 bearer，但拿不到 token：用 --token <bearer> 或设置 AGY_QUOTA_TOKEN 再试。");
    process.exitCode = 1;
  } else {
    const usage = await httpJson(url, { secret });
    const status = await httpJson(`http://${host}:${port}/status${withPaths ? "?paths=1" : ""}`, { secret });
    const payload = {
      running: true,
      pid,
      url,
      startedAt,
      usageHttpStatus: usage.status,
      usageElapsedMs: usage.elapsed,
      windows: Array.isArray(usage.body?.accounts?.[0]?.windows) ? usage.body.accounts[0].windows.length : 0,
      status: status.body ?? null,
    };
    if (asJson) console.log(JSON.stringify(payload, null, 2));
    else {
      console.log(`运行中：pid=${pid} ${url} 自 ${startedAt}`);
      console.log(`GET /usage -> HTTP ${usage.status || usage.error}（${usage.elapsed ?? "-"}ms），窗口数 ${payload.windows}`);
      if (usage.status === 401) console.log("  401：bearer 不对。用 --token <bearer> 或设置 AGY_QUOTA_TOKEN。");
      if (usage.status === 503) {
        const why = status.body?.usageReason ?? "（原因未知）";
        console.log(`  503：${why}`);
        if (status.body?.refreshing) console.log("  后台正在读（冷启动约 6-8 秒），稍等再查一次。");
        if (status.body?.nextRetryAt) console.log(`  下次自动重试：${status.body.nextRetryAt}`);
      }
      if (status.body && typeof status.body === "object") {
        const s = status.body;
        console.log(`  状态：${s.state}，上次成功 ${s.lastSuccessAt ?? "-"}，已过 ${s.ageMs ?? "-"}ms，刷新中=${s.refreshing}`);
        if (s.cli?.lastRun) console.log(`  最近一次 CLI：${s.cli.lastRun.ms}ms，结束方式 ${s.cli.lastRun.endedBy}，输出 ${s.cli.lastRun.stdoutBytes} 字节`);
        if (s.error) console.log(`  最近错误：${s.error.kind}${s.error.reason ? "/" + s.error.reason : ""}：${s.error.message}`);
        if (s.spent) console.log(`  熔断：疑似消耗（${s.spent.reason}）于 ${s.spent.at}；人工恢复：node scripts/reset-spent.mjs --force`);
        console.log(`  登录身份：${s.auth?.identity ?? "-"}；CLI ${s.cli?.version ?? "-"}`);
        if (s.lastGood) {
          for (const w of s.lastGood.windows) {
            console.log(
              `  ${s.lastGood.stale ? "（过期）" : "（当前）"} ${w.id.padEnd(16)} ${w.kind.padEnd(8)} 已用 ${w.usedPercent}%  ${w.resetsAt ?? "-"}  ${w.label}`,
            );
          }
        }
      }
    }
    process.exitCode = usage.status === 200 ? 0 : 2;
  }
}
