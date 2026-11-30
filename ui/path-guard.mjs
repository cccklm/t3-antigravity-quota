import fs from "node:fs";
import path from "node:path";

function localPath(value) {
  let resolved = path.resolve(value);
  if (/^\\\\\?\\[a-z]:\\/i.test(resolved)) resolved = resolved.slice(4);
  if (resolved.startsWith("\\\\")) throw new Error("Only local drive paths are supported; device and UNC paths are refused.");
  return resolved;
}

/** Check both the written path and its nearest existing physical ancestor. */
export function assertWriteAllowed(targetPath, allowCDrive) {
  const resolved = localPath(targetPath);
  const protectedDrives = new Set(["c:", String(process.env.SystemDrive ?? "C:").toLowerCase()]);
  const guard = (candidate) => {
    if (protectedDrives.has(path.parse(candidate).root.slice(0, 2).toLowerCase()) && !allowCDrive) {
      throw new Error(`Refusing to write to C: drive or system drive (${candidate}) without explicit --allow-c-drive flag.`);
    }
  };
  guard(resolved);
  let ancestor = resolved;
  for (;;) {
    try { guard(localPath(fs.realpathSync.native(ancestor))); break; }
    catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw new Error("Cannot resolve a physical ancestor of the write path.");
      ancestor = parent;
    }
  }
  return resolved;
}
