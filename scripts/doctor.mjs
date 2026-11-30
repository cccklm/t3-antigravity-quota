import fs from "node:fs/promises";
import path from "node:path";
import { loadConfig, DATA_DIR } from "../src/config.mjs";
import { portFree } from "./lib/process.mjs";

try {
  const config = await loadConfig();
  const binary = (await fs.stat(config.binaryPath).catch(() => null))?.isFile() ?? false;
  const signedIn = (await fs.stat(path.join(config.profileDirectory, "antigravity-acp", "antigravity-oauth-token")).catch(() => null))?.size > 0;
  const result = { ok: process.platform === "win32" && binary && signedIn,
    platform: process.platform, node: process.versions.node, providerInstanceId: config.providerInstanceId,
    binaryExists: binary, signInFilePresent: signedIn, portAvailable: await portFree(config.port),
    runtimeDirectory: DATA_DIR, cliVersion: "not probed; run npm run probe" };
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
