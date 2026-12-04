import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";

test("packaged runtime serves loopback data, blocks external workflows and shuts down gracefully", { timeout: 180000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "nabta-bundle-smoke-"));
  const socket = createServer();
  await new Promise((done) => socket.listen(0, "127.0.0.1", done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const child = spawn(process.execPath, [resolve("apps/desktop/server-runtime/runner.mjs")], {
    env: { ...process.env, NABTA_LOCAL_MODE: "1", NABTA_LOCAL_DATA_DIR: join(root, "data"), BACKUP_DIR: join(root, "backups"),
      NABTA_LOCAL_PORT: String(port), NABTA_LOCAL_TERMINAL_ID: "10000000-0000-4000-8000-000000000001",
      NABTA_LOCAL_HOST_INSTANCE_ID: "bundle-smoke", NABTA_LOCAL_PARENT_PID: String(process.pid), ProgramData: join(root, "legacy"),
      NABTA_RECOVERY_ARCHIVE: "", NABTA_REQUIRE_EXISTING_DATA: "0" },
    stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
  });
  let exited = false, stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const done = new Promise((resolve) => child.once("exit", (code) => { exited = true; resolve(code); }));
  try {
    const base = `http://127.0.0.1:${port}`;
    let result;
    for (let i = 0; i < 120 && !exited; i++) {
      try {
        const response = await fetch(base + "/v1/health", { signal: AbortSignal.timeout(1000) });
        if (response.ok) { result = await response.json(); break; }
      } catch { /* wait for migration */ }
      await new Promise((done) => setTimeout(done, 500));
    }
    assert.equal(result?.localHostInstanceId, "bundle-smoke", stderr);
    assert.equal(result.setupCompleted, true);
    const blocked = await fetch(base + "/v1/payments/reconcile", { method: "POST" });
    assert.equal(blocked.status, 403);
    assert.equal((await blocked.json()).code, "LOCAL_ONLY");
    child.send({ type: "nabta:shutdown" });
    assert.equal(await done, 0, stderr);
  } finally {
    if (!exited) { child.kill(); await done; }
    await rm(root, { recursive: true, force: true });
  }
});
