// 安全删除与路径校验。
// 只允许删除本项目 data 下的子路径；不接受盘符根、相对路径或越界路径。

import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR, PROJECT_ROOT } from "./config.mjs";
import { localPath } from "./path-utils.mjs";

const norm = (p) => localPath(p).toLowerCase();

/** target 是否等于 root 或在 root 之下（大小写不敏感，Windows 语义）。 */
export function isInside(target, root) {
  const t = norm(target);
  const r = norm(root);
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/**
 * 断言 p 是本项目 data 目录下的一个真实子路径（不是 data 本身、不是盘符根、没有 .. 逃逸）。
 * 返回规范化后的绝对路径。
 */
export function assertSafeDeleteTarget(p) {
  if (typeof p !== "string" || !p.trim()) throw new Error("删除路径为空");
  if (!path.isAbsolute(p)) throw new Error(`删除路径必须是绝对路径：${p}`);
  const resolved = localPath(p);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) throw new Error("拒绝删除盘符根");
  if (!isInside(resolved, DATA_DIR)) throw new Error(`拒绝删除项目 data 之外的路径：${resolved}`);
  if (norm(resolved) === norm(DATA_DIR)) throw new Error("拒绝删除 data 目录本身");
  if (norm(resolved) === norm(PROJECT_ROOT)) throw new Error("拒绝删除项目根目录");
  return resolved;
}

/** Internal junctions must not redirect cleanup or credential writes outside project data. */
export async function assertNoLinkedParents(target, { includeTarget = false } = {}) {
  const resolved = assertSafeDeleteTarget(target);
  const end = includeTarget ? resolved : path.dirname(resolved);
  const parts = path.relative(DATA_DIR, end).split(path.sep).filter(Boolean);
  let current = DATA_DIR;
  for (const part of [null, ...parts]) {
    if (part !== null) current = path.join(current, part);
    const entry = await fs.lstat(current).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (entry?.isSymbolicLink()) throw new Error("拒绝通过链接或 junction 操作运行时目录");
    if (entry?.isFile() && entry.nlink > 1) throw new Error("拒绝通过硬链接操作运行时文件");
  }
  return resolved;
}

/** 安全删除一个目录/文件；目标不存在时静默返回 false。 */
export async function safeRemove(p) {
  const target = assertSafeDeleteTarget(p);
  await assertNoLinkedParents(target);
  const st = await fs.lstat(target).catch(() => null);
  if (!st) return false;
  if (st.isSymbolicLink()) {
    // 不跟随链接：只删链接本身。项目规则也禁止创建指向 C: 的链接。
    await fs.unlink(target);
    return true;
  }
  await fs.rm(target, { recursive: true, force: true, maxRetries: 3 });
  return true;
}
