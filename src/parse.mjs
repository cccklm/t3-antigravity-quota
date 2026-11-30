// 把 CLI `-p /usage --output-format json` 的输出解析成 T3 的额度窗口。
//
// 这里是安全闸门，不是格式美化：
// - 任何「可能真的发了一轮对话」的迹象都必须抛 SpentUsageError，由上层熔断、停止自动读取；
// - 所有错误信息都分类脱敏，绝不回显 CLI 原文。raw 里可能有账号邮箱、token、内部提示，
//   所以这里既不返回 raw，也不把它拼进 message；排查用到的只有「分类 + 长度」。

export class SpentUsageError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = "SpentUsageError";
    this.detail = detail;
  }
}

/** 解析失败/输出不完整；不同于「疑似消耗」。 */
export class UsageFormatError extends Error {
  constructor(reason, message, detail = {}) {
    super(message);
    this.name = "UsageFormatError";
    this.reason = reason; // not-json | not-object | status | command | groups | empty | encoding
    this.detail = detail;
  }
}

// CLI 的额度分组前缀 → T3 面板里的家族名。
// `gemini-` 覆盖 Gemini 各档；`3p-` 是 Claude 与 GPT 共用的一组。
const FAMILY = [
  ["gemini-", { zh: "Gemini", en: "Gemini" }],
  ["3p-", { zh: "Claude 与 GPT（共用）", en: "Claude & GPT (shared)" }],
];

// CLI 的 window 字段 → T3 契约里的 kind（契约只认 session|weekly|monthly|other）。
const WINDOWS = {
  weekly: { kind: "weekly", label: { zh: "每周", en: "Weekly" } },
  "5h": { kind: "session", label: { zh: "5 小时", en: "5-hour" } },
  daily: { kind: "other", label: { zh: "每日", en: "Daily" } },
  monthly: { kind: "monthly", label: { zh: "每月", en: "Monthly" } },
};

const QUOTA = { zh: "额度", en: "Quota" };
const UNKNOWN = { zh: "未知窗口", en: "Unknown window" };
// 没用过的额度 reset_time 是 1970 占位，不要显示成重置时间。
const MIN_RESET_MS = Date.UTC(2000, 0, 1);
// T3 contracts：id/label 是 TrimmedNonEmptyString，窗口 id 还与 kind 一起作为 key。
const ID_RE = /^[\w.:-]{1,80}$/;
const MAX_LABEL = 80;

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
// 只允许「固定分类」进入日志：out.status / out.command.name 都是模型可见的原文，
// 把它们（哪怕截断）拼进 message 就等于把原始响应回显到日志里，所以这里只给类型。
const shape = (v) => (typeof v === "string" ? "string" : typeOf(v));

/**
 * 校验 JSON 是否是「零消耗」的一次 /usage，返回 groups 数组。
 * 参数可以是 Buffer（原始字节）或字符串。任何一项不满足都抛错。
 */
export function checkUsageEnvelope(input) {
  const raw = typeof input === "string" ? input : input?.toString?.("utf8") ?? "";
  let out;
  try {
    out = JSON.parse(raw);
  } catch {
    // 只报「不是 JSON」，不报内容：raw 可能含账号或凭据。
    throw new UsageFormatError("not-json", "CLI 没有输出合法 JSON（常见原因：未登录、被网络中断、参数不被这个版本支持）", {
      bytes: raw.length,
    });
  }
  if (!out || typeof out !== "object" || Array.isArray(out)) {
    throw new UsageFormatError("not-object", "CLI 输出的 JSON 不是对象", { type: typeOf(out) });
  }

  // 1) 先判「疑似消耗」：只要有任何非零迹象就熔断，且不区分其它字段是否正常。
  const usage = out.usage && typeof out.usage === "object" && !Array.isArray(out.usage) ? out.usage : null;
  const nonZero = usage
    ? Object.entries(usage).filter(([, v]) => (typeof v === "number" && v !== 0) || (typeof v === "string" && v.trim() !== "" && v.trim() !== "0"))
    : [];
  const turns = out.num_turns;
  if (turns !== 0 && turns !== undefined && turns !== null) {
    throw new SpentUsageError("CLI 这次 /usage 返回的 num_turns 不是 0：可能真的发了一轮对话，已停止自动读取", {
      reason: "num_turns",
      numTurnsType: typeOf(turns),
    });
  }
  const malformedUsage = Boolean(usage) && Object.values(usage).some((v) => typeof v !== "number");
  if (nonZero.length > 0 || malformedUsage) {
    throw new SpentUsageError("CLI 这次 /usage 返回的 token 统计不是全零（或不是数字）：可能真的发了一轮对话，已停止自动读取", {
      reason: malformedUsage ? "tokens-malformed" : "tokens",
      fields: nonZero.map(([k]) => k).slice(0, 6),
    });
  }

  // 2) 「不可证明为零」= 按可能消耗处理，必须熔断并要求人工确认，而不是当成一次普通的格式错误。
  //    之前这里抛的是 UsageFormatError：probe 不写 spent，服务会在 30 秒后自动再跑一次 CLI，
  //    和「已停止自动读取」的文案不一致。现在 num_turns 缺失/不是数字、usage 缺失/畸形、
  //    usage 里出现非数字字段，全部走 SpentUsageError。
  const totalTokens = usage?.total_tokens;
  if (!usage || typeof totalTokens !== "number" || turns !== 0) {
    throw new SpentUsageError(
      "CLI 的响应不足以证明「零消耗」（num_turns 必须是数字 0，usage.total_tokens 必须是数字 0）：按可能消耗处理，已停止自动读取",
      {
        reason: "unverified",
        numTurnsType: typeOf(turns),
        hasUsage: Boolean(usage),
        fields: usage ? Object.keys(usage).slice(0, 6) : [],
      },
    );
  }
  if (out.status !== "SUCCESS") {
    // out.error/out.response 常带账号或原始提示：只报状态类型，不回显。
    throw new UsageFormatError("status", `CLI 返回的状态不是 SUCCESS（实际类型：${shape(out.status)}）`, {
      statusType: shape(out.status),
    });
  }
  const commandName = out.command?.name;
  if (commandName !== "usage") {
    throw new UsageFormatError("command", `CLI 返回的不是 /usage 的结果（command.name 类型：${shape(commandName)}）`, {
      commandType: shape(commandName),
    });
  }
  const groups = out.command?.data?.groups;
  if (!Array.isArray(groups)) {
    throw new UsageFormatError("groups", "CLI 的 /usage 输出里没有额度分组（command.data.groups）", {
      groupsType: typeOf(groups),
    });
  }
  return groups;
}

// 只放行「像窗口名」的词：不含 @ / \ 等，也不含 3 位以上数字（避免带出时间戳、ID、邮箱）。
const SAFE_NAME = /^(?!.*\d{3})[A-Za-z \-]{1,24}$/;
const SAFE_WINDOW = /^(?!.*\d{3})[A-Za-z0-9 \-]{1,24}$/;

/** T3 的 TrimmedNonEmptyString：裁长、去空白；空则用 fallback。 */
function label(text, fallback) {
  const s = String(text ?? "").trim().slice(0, MAX_LABEL);
  return s || fallback;
}

/** 来自 CLI 原文的家族名：只放过「纯 ASCII 名字」，避免把邮箱/长串带进面板。 */
function familyText(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  return SAFE_NAME.test(s) ? s : "";
}

/** 来自 CLI 原文的窗口名：同上，但允许数字（`7d`、`1h`）；不认识的一律收敛成 other。 */
function windowText(raw) {
  const s = String(raw ?? "").trim();
  return SAFE_WINDOW.test(s) ? s : "";
}

/**
 * 把 groups 换算成 T3 的额度窗口。
 * 单条窗口格式不对就跳过（记入 skipped 的原因计数），不影响其它窗口。
 * 未知窗口不会消失：kind 归为 "other"、标签写「未知窗口 · <名字>」；名字只放行纯 ASCII 短词，
 * 其余一律写「未知窗口」，不让 CLI 原文（可能含账号）进入 T3 面板。
 */
export function toWindows(groups, lang = "en") {
  const pick = (labels) => labels[lang === "zh" ? "zh" : "en"];
  const windows = [];
  const skipped = {};
  const seen = new Set();
  const skip = (why) => {
    skipped[why] = (skipped[why] ?? 0) + 1;
  };
  for (const group of Array.isArray(groups) ? groups : []) {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : null;
    if (!buckets) {
      skip("buckets");
      continue;
    }
    for (const b of buckets) {
      if (typeof b?.id !== "string") {
        skip("id-type");
        continue;
      }
      if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) {
        skip("fraction");
        continue;
      }
      const id = b.id.trim().slice(0, 80);
      if (!ID_RE.test(id)) {
        skip("id-shape");
        continue;
      }
      if (seen.has(id)) {
        skip("duplicate");
        continue;
      }
      seen.add(id);
      const known = FAMILY.find(([prefix]) => id.startsWith(prefix));
      const idFamily = id.split(/[-_:.]/)[0].slice(0, 24) || pick(QUOTA);
      const family = known ? pick(known[1]) : familyText(group?.name) || idFamily;
      const win = windowText(b.window);
      const w = WINDOWS[win];
      // 未知窗口的名字只取 bucket.name；b.window 已经是没有映射的原始值（如 `7d`），不再重复显示。
      const unknownWhen = [pick(UNKNOWN), windowText(b.name)].filter(Boolean).join(" · ");
      const when = w ? pick(w.label) : unknownWhen;
      const reset = Date.parse(b.reset_time ?? "");
      const fraction = Math.max(0, Math.min(1, b.remaining_fraction));
      windows.push({
        id,
        label: label(`${family} · ${when}`, id),
        kind: w?.kind ?? "other",
        usedPercent: Math.round((1 - fraction) * 1000) / 10,
        ...(Number.isFinite(reset) && reset > MIN_RESET_MS ? { resetsAt: new Date(reset).toISOString() } : {}),
      });
    }
  }
  if (!windows.length) {
    throw new UsageFormatError("empty", "CLI 的 /usage 结果里没有任何可显示的额度窗口", { skipped });
  }
  return { windows, skipped };
}

/** 一步到位：校验 + 换算。 */
export function parseUsage(input, lang = "en") {
  return toWindows(checkUsageEnvelope(input), lang);
}
