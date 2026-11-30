import fs from "node:fs/promises";
import path from "node:path";
import { loadConfig, PROJECT_ROOT } from "../src/config.mjs";

const argv = process.argv.slice(2);
if (argv.includes("--help")) {
  console.log("node scripts/configure.mjs [--instance ID] [--binary PATH] [--profile PATH] [--t3-userdata PATH] [--port PORT] [--force]");
  process.exit(0);
}
const keys = { "--instance": "providerInstanceId", "--binary": "binaryPath", "--profile": "profileDirectory",
  "--t3-userdata": "t3UserdataDirectory", "--port": "port" };
const overrides = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--force") continue;
  const key = keys[argv[i]];
  if (!key || !argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error("未知参数或缺少值；运行 --help 查看用法。");
  overrides[key] = argv[++i];
}
const config = await loadConfig({ overrides });
const destination = path.join(PROJECT_ROOT, "config.json");
const previous = JSON.parse((await fs.readFile(destination, "utf8").catch((error) => {
  if (error.code === "ENOENT") return "{}";
  throw error;
})).replace(/^\uFEFF/, ""));
const saved = { ...previous, ...Object.fromEntries(["providerInstanceId", "binaryPath", "profileDirectory", "t3UserdataDirectory", "port", "lang", "acl", "authCopy"]
  .map((key) => [key, config[key]]))
};
await fs.writeFile(destination, JSON.stringify(saved, null, 2) + "\n", { flag: argv.includes("--force") ? "w" : "wx", mode: 0o600 });
console.log("已保存本机 config.json（已忽略，不会加入发布包）。下一步：npm run doctor，然后 npm run probe。");
