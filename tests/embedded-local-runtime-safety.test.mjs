import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../scripts/windows/embedded-server-runner.mjs", import.meta.url));
async function fixture(t) {
  const root = await mkdtemp(resolve(tmpdir(), "nabta-runtime-safety-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    NABTA_LOCAL_MODE: "1",
    NABTA_LOCAL_DATA_DIR: resolve(root, "local-data"),
    NABTA_LOCAL_PARENT_PID: String(process.pid),
    NABTA_REQUIRE_EXISTING_DATA: "0",
    ProgramData: resolve(root, "program-data"),
    BACKUP_DIR: resolve(root, "backups"),
    // Don't inherit a recovery action from a developer's active desktop.
    NABTA_RECOVERY_ARCHIVE: "",
  };
  return { root, env, run: (override = {}) => spawnSync(process.execPath, [runner], { env: { ...env, ...override }, encoding: "utf8", timeout: 15_000 }) };
}

test("an upgraded install with no local data stops without making a blank store", async (t) => {
  const { env, run } = await fixture(t);
  const result = run({ NABTA_REQUIRE_EXISTING_DATA: "1" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Recovery is required; no blank database was created/);
  assert.equal(existsSync(env.NABTA_LOCAL_DATA_DIR), false);
  assert.equal(existsSync(env.BACKUP_DIR), false);
});

test("an old ProgramData install is not hidden by a new empty profile", async (t) => {
  const { env, run } = await fixture(t);
  const legacy = resolve(env.ProgramData, "Nabta", "data", "pglite");
  await mkdir(legacy, { recursive: true });
  const sentinel = resolve(legacy, "PG_VERSION");
  await writeFile(sentinel, "17");
  const result = run();
  // The legacy store is imported as a verified copy. This one is not a real
  // database, so the import fails closed: no blank store, original untouched.
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Importing legacy store/);
  assert.equal(await readFile(sentinel, "utf8"), "17");
  assert.equal(existsSync(resolve(env.NABTA_LOCAL_DATA_DIR, "pglite")), false);
});

test("malformed saved secret file is never replaced by generated credentials", async (t) => {
  const { env, run } = await fixture(t);
  const runtime = resolve(env.NABTA_LOCAL_DATA_DIR, "runtime");
  await mkdir(runtime, { recursive: true });
  const secret = resolve(runtime, "server-secrets.json");
  await writeFile(secret, "{corrupt-secret");
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /existing server secret file could not be read; it was preserved/);
  assert.equal(await readFile(secret, "utf8"), "{corrupt-secret");
  assert.equal(existsSync(resolve(env.NABTA_LOCAL_DATA_DIR, "pglite")), false);
});
