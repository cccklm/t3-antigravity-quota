// 运行时数据保存在本项目内，不回写 T3 的安装目录或登录目录。
// 这里只有路径与策略，可以被安全地打印；token 字段打印前会被 redactConfig 抹掉。

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { discoverConfig } from "./discovery.mjs";
import { localPath, pathInside, assertSeparatePaths } from "./path-utils.mjs";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_CONFIG = {
  // 本机 T3 的 Antigravity 实例 id（会原样写进 GET 结果的 providerInstanceId）。
  providerInstanceId: "",
  // 面板上的账号标题；空字符串表示用 providerInstanceId。
  label: "",
  // T3 settings.json 里 providerInstances.antigravity.config.binaryPath 指向的那个文件（只读）。
  binaryPath: "",
  // T3 给该实例的配置目录（只读）。登录文件在其下 antigravity-acp/。
  profileDirectory: "",
  t3UserdataDirectory: path.join(process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"), "userdata"),
  // 只允许通过项目私有副本读取，关闭时停用，不改用原始登录目录。
  authCopy: true,
  // 副本目录的 ACL 收紧：on（默认）。放进令牌之前先断开继承、只给当前用户 SID + SYSTEM；
  // 失败就报 ACL 错误、不以宽权限落盘。off 只用于排查（此时 /status 会如实写「未收紧」）。
  acl: "on",
  host: "127.0.0.1",
  port: 8731,
  // 可选 bearer；空表示不要求 Authorization。T3 的 managementKey 留空即可。
  token: "",
  lang: "zh",
  // 缓存寿命：超过就认为「不再实时」，/usage 会直接 503，直到下一次成功读取。
  cacheMs: 60_000,
  // 失败后多久才允许再次启动 CLI（防止自动重试把进程拖满）。
  retryAfterErrorMs: 30_000,
  // 单次 CLI 读取的墙钟上限；超时立即收进程树。
  // /usage 本身约 6 秒，但首次在一台机器上冷启动（建沙箱、写 builtin 清单）会到 9 秒左右，
  // 40 秒给足余量；真正卡住时靠下面的 quietMs 提前收尾，不会等满 40 秒。
  runTimeoutMs: 40_000,
  // 打印完一轮后 stdout 静默多久算结束（见 run.mjs 的说明）。
  quietMs: 800,
  killGraceMs: 3_000,
  maxOutputBytes: 1 << 20,
  versionTimeoutMs: 15_000,
  // 后台定时刷新间隔；0 表示只在 T3 拉取时按需刷新。
  refreshIntervalMs: 45_000,
  // 疑似消耗额度后的冷却：期间不跑 CLI，也不自动重试（需要人工 reset-spent）。
  spentCooldownMs: 6 * 60 * 60 * 1000,
};

/** 读取 config.json；不存在返回默认值，格式错误直接抛（不带着坏配置跑）。 */
export async function loadConfig({ file = path.join(PROJECT_ROOT, "config.json"), overrides = {} } = {}) {
  let saved = {};
  try {
    saved = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("config.json 读取失败或不是合法 JSON，请检查本机配置。");
  }
  if (saved === null || typeof saved !== "object" || Array.isArray(saved)) throw new Error("config.json 必须是一个 JSON 对象");
  let config = { ...DEFAULT_CONFIG, ...saved };
  const changedScope = ["providerInstanceId", "t3UserdataDirectory"].some((key) =>
    overrides[key] !== undefined && overrides[key] !== config[key]);
  if (changedScope) {
    for (const key of ["binaryPath", "profileDirectory"]) if (overrides[key] === undefined) config[key] = "";
  }
  for (const [k, v] of Object.entries(overrides)) if (v !== undefined) config[k] = v;
  if (!config.binaryPath || !config.profileDirectory) config = await discoverConfig(config);
  if (!config.providerInstanceId) config.providerInstanceId = "antigravity";
  const validated = validate(config);
  for (const root of [SANDBOX_DIR, path.join(DATA_DIR, "probe-once")]) {
    await assertSeparatePaths(path.join(validated.profileDirectory, "antigravity-acp"), root);
  }
  return validated;
}

/** 校验并规范化；出错时抛中文原因，方便脚本直接展示。 */
export function validate(c) {
  const out = { ...c };
  if (typeof out.providerInstanceId !== "string" || !out.providerInstanceId.trim() ||
      out.providerInstanceId.length > 256 || /[\x00-\x1f\x7f]/.test(out.providerInstanceId)) {
    throw new Error("providerInstanceId 必须是非空的 T3 实例 id（最多 256 字符，不能含控制字符）");
  }
  for (const key of ["binaryPath", "profileDirectory"]) {
    if (typeof out[key] !== "string" || !path.isAbsolute(out[key])) throw new Error(`${key} 必须是绝对路径`);
  }
  out.binaryPath = localPath(out.binaryPath);
  out.profileDirectory = localPath(out.profileDirectory);
  const source = path.join(out.profileDirectory, "antigravity-acp");
  for (const location of [SANDBOX_DIR, path.join(DATA_DIR, "probe-once")]) {
    if (pathInside(source, location) || pathInside(location, source)) throw new Error("登录来源不能与会被清理的项目沙箱重叠");
  }
  if (out.host !== "127.0.0.1") throw new Error("host 只能是 127.0.0.1：这个额度源不对外提供服务");
  const port = Number(out.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port 必须是 1-65535 的整数");
  out.port = port;
  if (typeof out.token !== "string") throw new Error("token 必须是字符串（空字符串表示不要求）");
  // token 里有空白的话没有任何 HTTP 客户端能照抄出来，直接拒绝。
  if (/\s/.test(out.token)) throw new Error("token 不能包含空白字符");
  out.lang = out.lang === "en" ? "en" : "zh";
  if (out.label === undefined || out.label === null) out.label = "";
  out.label = out.label || out.providerInstanceId;
  out.authCopy = out.authCopy !== false;
  if (out.acl !== "on" && out.acl !== "off") throw new Error("acl 必须为 on 或 off");
  if (typeof out.label !== "string") throw new Error("label 必须是字符串");
  for (const key of [
    "cacheMs",
    "retryAfterErrorMs",
    "runTimeoutMs",
    "killGraceMs",
    "versionTimeoutMs",
    "refreshIntervalMs",
    "spentCooldownMs",
    "quietMs",
  ]) {
    const n = Number(out[key]);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${key} 必须是非负数`);
    out[key] = n;
  }
  if (!Number.isFinite(out.maxOutputBytes) || out.maxOutputBytes < 1024) throw new Error("maxOutputBytes 至少 1024");
  // 墙钟超时要比 CLI 自己的 --print-timeout 长一点，才有机会走正常退出。
  if (out.runTimeoutMs < 5_000) throw new Error("runTimeoutMs 至少 5000（秒级超时设太小会把正常读取判成超时）");
  if (out.quietMs < 200 || out.quietMs > out.runTimeoutMs) throw new Error("quietMs 必须在 200 和 runTimeoutMs 之间");
  return out;
}

/** 去掉 token，供 status/日志/结果文件使用。 */
export function redactConfig(c) {
  return { ...c, token: c.token ? "<已设置>" : "" };
}

/** 安装目录（沙箱、日志、缓存都放这里，便于整体删除）。 */
export const DATA_DIR = path.join(PROJECT_ROOT, "data");
export const SANDBOX_DIR = path.join(DATA_DIR, "sandbox");
export const LOG_DIR = path.join(DATA_DIR, "logs");
export const STATE_DIR = path.join(DATA_DIR, "state");

/**
 * 沙箱内各目录：全部由 sandbox 推导，绝不接受任意输入。
 * CLI 的 HOME、缓存和临时目录一起指向项目沙箱。
 */
export function sandboxDirs(sandboxDir) {
  const home = path.join(sandboxDir, "home");
  return {
    sandbox: sandboxDir,
    home,
    temp: path.join(home, "AppData", "Local", "Temp"),
    appData: path.join(home, "AppData", "Roaming"),
    localAppData: path.join(home, "AppData", "Local"),
    cache: path.join(home, "AppData", "Local", "Cache"),
    geminiDir: path.join(home, ".gemini"),
    cliDir: path.join(home, ".gemini", "antigravity-cli"),
  };
}
