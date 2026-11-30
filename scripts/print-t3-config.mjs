import fs from "node:fs/promises";
import path from "node:path";
import { PROJECT_ROOT } from "../src/config.mjs";

let saved = {};
try { saved = JSON.parse((await fs.readFile(path.join(PROJECT_ROOT, "config.json"), "utf8")).replace(/^\uFEFF/, "")); }
catch (error) { if (error.code !== "ENOENT") throw new Error("config.json 不是可读取的 JSON"); }
const argv = process.argv.slice(2);
const option = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : fallback;
};
const port = Number(option("--port", saved.port ?? 8731));
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port 必须是 1-65535 的整数");
const token = option("--token", process.env.AGY_QUOTA_TOKEN || saved.token || "");
const key = option("--key", "antigravity-local");
const snippet = { usageLimitSources: { [key]: { kind: "http", label: "Antigravity 额度",
  url: `http://127.0.0.1:${port}/usage`, managementKey: token, enabled: true } } };
if (!argv.includes("--json")) console.log("将下面片段合并到 T3 settings.json；本命令只打印，不修改 T3 配置：");
console.log(JSON.stringify(snippet, null, 2));
