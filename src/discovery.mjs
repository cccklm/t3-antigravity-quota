import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

/** T3 v0.1.13 uses SHA-256(instanceId), preserving case. No login file is read here. */
export function profileForInstance(userdata, instanceId) {
  const key = createHash("sha256").update(instanceId, "utf8").digest("hex");
  return path.join(userdata, "providers", "antigravity", key);
}

async function findBinary(env) {
  for (const directory of String(env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory.replace(/^"|"$/g, ""), "agy.exe");
    if ((await fs.stat(candidate).catch(() => null))?.isFile()) return path.resolve(candidate);
  }
  return "";
}

async function managedBinary(userdata) {
  const root = path.join(path.dirname(userdata), "tools", "antigravity-acp", `win32-${process.arch}`);
  let raw;
  try { raw = await fs.readFile(path.join(root, "active.json"), "utf8"); }
  catch (error) { if (error.code === "ENOENT") return ""; throw new Error("无法读取 T3 托管 CLI 状态，请显式配置 binaryPath。"); }
  try {
    const active = JSON.parse(raw);
    if (!/^[a-f0-9]{64}$/.test(active.releaseId)) throw new Error();
    const directory = path.join(root, "versions", active.releaseId);
    const record = JSON.parse(await fs.readFile(path.join(directory, ".install-complete.json"), "utf8"));
    const binary = path.join(directory, "agy.exe");
    const stat = await fs.stat(binary);
    if (record.releaseId !== active.releaseId || record.executable?.name !== "agy.exe" ||
        !stat.isFile() || stat.size <= 0 || stat.size !== record.executable.bytes) throw new Error();
    return binary;
  } catch { throw new Error("T3 托管 CLI 状态不完整或版本已改变，请在 T3 中修复安装或显式配置 binaryPath。"); }
}

export async function discoverConfig(config, { env = process.env } = {}) {
  let settings;
  try {
    settings = JSON.parse((await fs.readFile(path.join(config.t3UserdataDirectory, "settings.json"), "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("无法读取 T3 设置。请确认 t3UserdataDirectory，或在 config.json 显式填写 binaryPath、profileDirectory 和 providerInstanceId。");
  }
  const instances = Object.entries(settings.providerInstances ?? {}).filter(([, value]) =>
    value && value.driver === "antigravity");
  const explicit = config.providerInstanceId;
  const eligible = explicit
    ? instances.filter(([id]) => id === explicit)
    : instances.filter(([, value]) => value.enabled !== false);
  if (eligible.length !== 1) {
    throw new Error(eligible.length > 1
      ? `检测到多个 Antigravity 实例：${eligible.map(([id]) => id).join(", ")}。请在 config.json 指定 providerInstanceId。`
      : "未找到所选 Antigravity 实例。请先在 T3 中启用并登录，或显式填写 CLI 与登录目录。");
  }
  const [id, instance] = eligible[0];
  const binaryPath = config.binaryPath || instance.config?.binaryPath ||
    await managedBinary(config.t3UserdataDirectory) || await findBinary(env);
  if (!binaryPath) throw new Error("找不到 agy.exe。请在 config.json 填写 binaryPath，或在 T3 的 Antigravity 设置中指定 CLI 路径。");
  return {
    ...config,
    providerInstanceId: id,
    binaryPath,
    profileDirectory: config.profileDirectory || profileForInstance(config.t3UserdataDirectory, id),
  };
}
