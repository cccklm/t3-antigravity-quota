import path from "node:path";
import fs from "node:fs/promises";

export function localPath(value) {
  let resolved = path.resolve(value);
  if (/^\\\\\?\\[a-z]:\\/i.test(resolved)) resolved = resolved.slice(4);
  if (resolved.startsWith("\\\\")) throw new Error("不支持设备或 UNC 路径");
  return resolved;
}

export function pathInside(target, root) {
  const t = localPath(target).toLowerCase();
  const r = localPath(root).toLowerCase();
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/** Resolve existing parents as well as a not-yet-created suffix. */
export async function physicalPath(value) {
  let current = localPath(value);
  const suffix = [];
  for (;;) {
    try { return path.join(localPath(await fs.realpath(current)), ...suffix); }
    catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

export async function assertSeparatePaths(source, cleanup) {
  const [a, b] = await Promise.all([physicalPath(source), physicalPath(cleanup)]);
  if (pathInside(a, b) || pathInside(b, a)) throw new Error("登录来源不能与会被清理的项目沙箱重叠");
}
