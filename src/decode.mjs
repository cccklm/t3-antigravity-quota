// 解码 CLI 输出。
//
// 实测（本机 agy 1.5.16，Node 直接 spawn 采样前 4 字节，见 scripts/experiments/exp3-encoding.mjs）：
//   管道下 `agy --version` 输出 31 2e 35 2e（"1.5."），/usage 输出 7b 22 63 6f（`{"co`）——都是 UTF-8、没有 BOM。
//   之前 scratch/naive.out.json 里的 ff fe 是 PowerShell 5.1 `>` 重定向自己加的 UTF-16LE BOM，不是 CLI 原生编码。
// 所以这里默认按 UTF-8 解码；仍然保留 UTF-16LE/BE 与 BOM 的分支，只为兼容可能被其它 shell/配置包装过的输出，
// 不是「CLI 会输出 UTF-16」的依据。

const utf8Strict = new TextDecoder("utf-8", { fatal: true });
const utf16le = new TextDecoder("utf-16le");

/**
 * 把 CLI 的原始输出（Buffer 或 string）解码成 JS 字符串。
 * 规则：有 BOM 按 BOM；无 BOM 但一半字节是 0x00 视为 UTF-16LE；其余按 UTF-8（失败再按 UTF-16LE）。
 */
export function decodeOutput(input) {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return stripBom(input);
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length === 0) return "";
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return stripBom(utf16le.decode(buf));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf);
    swapped.swap16();
    return stripBom(utf16le.decode(swapped));
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return stripBom(buf.subarray(3).toString("utf8"));
  }
  if (looksUtf16le(buf)) return stripBom(utf16le.decode(buf));
  try {
    return stripBom(utf8Strict.decode(buf));
  } catch {
    return stripBom(utf16le.decode(buf));
  }
}

/** ASCII 文本的 UTF-16LE 里高位字节几乎全是 0：抽样统计即可判断，不必依赖 BOM。 */
export function looksUtf16le(buf, sample = 2048) {
  const n = Math.min(buf.length, sample) & ~1;
  if (n < 4) return false;
  let zeros = 0;
  for (let i = 1; i < n; i += 2) if (buf[i] === 0) zeros++;
  return zeros / (n / 2) > 0.7;
}

function stripBom(text) {
  const s = String(text);
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** 前 N 个字节的十六进制，用于诊断（不含正文，安全）。 */
export function headHex(input, n = 4) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input ?? "");
  return [...buf.subarray(0, n)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
}
