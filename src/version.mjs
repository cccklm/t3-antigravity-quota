// CLI 版本解析与最低版本闸门。
// 旧版本不认识 /usage，会把它当成一次对话发给模型（真的会消耗额度），所以版本检查是安全前提。

export const MIN_VERSION = [1, 1, 11];

/** 从 `agy --version` 的输出里取出 [major, minor, patch]；取不到返回 null。 */
export function parseVersion(text) {
  const v = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ""));
  return v ? v.slice(1).map(Number) : null;
}

/** a >= b（按段比较，缺的段按 0）。 */
export function gte(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** 检查版本；不满足要求时抛出带原因的错误。 */
export function assertVersion(parsed, min = MIN_VERSION) {
  if (!parsed) throw new Error("读不出 Antigravity CLI 版本（--version 没有输出版本号）");
  if (!gte(parsed, min)) {
    throw new Error(`Antigravity CLI ${parsed.join(".")} 太旧：/usage 需要 ${min.join(".")} 以上，旧版会把 /usage 当对话发给模型`);
  }
  return parsed;
}
