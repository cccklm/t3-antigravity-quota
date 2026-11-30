import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { STATE_DIR } from "./config.mjs";
import { assertNoLinkedParents } from "./safe-path.mjs";

// Service and one-shot probes share a circuit breaker. Permit one writer per checkout.
// A crash leaves the lease in place deliberately: recovery requires an explicit check.
export async function acquireRuntimeLease(file = path.join(STATE_DIR, "runtime.lock")) {
  await assertNoLinkedParents(file, { includeTarget: true });
  await fs.mkdir(path.dirname(file), { recursive: true });
  let handle;
  try { handle = await fs.open(file, "wx"); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error("Runtime is already locked. Stop this checkout's service/probe first; see README for crash recovery.");
    throw error;
  }
  const owner = { pid: process.pid, nonce: randomUUID() };
  try { await handle.writeFile(JSON.stringify(owner)); await handle.sync(); }
  catch (error) { await handle.close(); await fs.rm(file, { force: true }); throw error; }
  await handle.close();
  let released = false;
  return async () => {
    if (released) return;
    const current = JSON.parse(await fs.readFile(file, "utf8"));
    if (current.nonce !== owner.nonce) throw new Error("Runtime lease ownership changed; refusing removal.");
    await fs.rm(file);
    released = true;
  };
}
