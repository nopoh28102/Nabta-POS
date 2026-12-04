import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PGlite } from "../apps/server/node_modules/@electric-sql/pglite/dist/index.js";
import { pgcrypto } from "../apps/server/node_modules/@electric-sql/pglite/dist/contrib/pgcrypto.js";

const repo = fileURLToPath(new URL("..", import.meta.url));
const terminalId = "10000000-0000-4000-8000-000000000001";
const migration40 = "041_local_checkout_indexes.sql";

async function runRuntime(runner, env) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [runner], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    const time = setTimeout(() => { child.kill(); reject(new Error("runtime test timed out")); }, 120_000);
    child.once("error", (err) => { clearTimeout(time); reject(err); });
    child.once("exit", (code) => { clearTimeout(time); resolveRun({ code, stdout, stderr }); });
  });
}

async function withDb(dataDir, fn) {
  const db = new PGlite(dataDir, { extensions: { pgcrypto } });
  try {
    await db.waitReady;
    return await fn(db);
  } finally { await db.close(); }
}

test("fresh local startup, migration backup, credential preservation and explicit recovery", { timeout: 240_000 }, async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "nabta-runtime-pglite-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = resolve(root, "runtime");
  const migrationDir = resolve(runtime, "migrations");
  await mkdir(migrationDir, { recursive: true });
  await symlink(resolve(repo, "apps", "server", "node_modules", "@electric-sql", "pglite"), resolve(runtime, "pglite"), "junction");
  const runner = resolve(runtime, "runner.mjs");
  await cp(resolve(repo, "scripts", "windows", "embedded-server-runner.mjs"), runner);
  for (const name of await readdir(resolve(repo, "migrations"))) {
    if (name === migration40) continue;
    await cp(resolve(repo, "migrations", name), resolve(migrationDir, name));
  }
  // Do not leave a service or external connection running in this test.
  // The actual runner still opens/migrates the real PGlite database.
  await writeFile(resolve(runtime, "server-bundle.mjs"), `
    console.log(JSON.stringify({
      host: process.env.HOST,
      mode: process.env.DATABASE_MODE,
      commerce: process.env.COMMERCE_API_SHARED_SECRET ?? null,
      relay: process.env.TERMINAL_RELAY_SHARED_SECRET ?? null,
      tls: process.env.TLS_PFX_PATH ?? null
    }));
  `);
  const localRoot = resolve(root, "store");
  const dataDir = resolve(localRoot, "pglite");
  const backupDir = resolve(root, "backups");
  const env = {
    ...process.env,
    NABTA_LOCAL_MODE: "1",
    NABTA_LOCAL_DATA_DIR: localRoot,
    NABTA_LOCAL_TERMINAL_ID: terminalId,
    NABTA_REQUIRE_EXISTING_DATA: "0",
    NABTA_LOCAL_PARENT_PID: String(process.pid),
    NABTA_RECOVERY_ARCHIVE: "",
    ProgramData: resolve(root, "program-data"),
    BACKUP_DIR: backupDir,
    COMMERCE_API_SHARED_SECRET: "a".repeat(40),
    TERMINAL_RELAY_SHARED_SECRET: "b".repeat(40),
    TLS_PFX_PATH: "old-remote.pfx",
  };

  const first = await runRuntime(runner, env);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { host: "127.0.0.1", mode: "embedded", commerce: null, relay: null, tls: null });
  assert.match((await readFile(resolve(dataDir, "PG_VERSION"), "utf8")).trim(), /^\d+$/);

  // Simulate real pre-update values and ensure old account/branch credentials
  // and inventory aren't reset or replaced by a demo store.
  await withDb(dataDir, async (db) => {
    await db.exec(`UPDATE system_state SET store_name = 'متجر الاختبار' WHERE singleton;
      UPDATE users SET password_hash = 'existing-owner-hash', discount_limit_bps = 4321 WHERE username = 'admin';
      UPDATE branches SET invoice_counter = 739;
      INSERT INTO products(name_ar, search_name, category, unit_kind, price_minor)
      VALUES ('صنف اختبار', 'test-product', 'اختبار', 'PIECE', 12550);`);
  });
  const existingSecrets = await readFile(resolve(localRoot, "runtime", "server-secrets.json"), "utf8");
  await cp(resolve(repo, "migrations", migration40), resolve(migrationDir, migration40));
  const updated = await runRuntime(runner, { ...env, NABTA_REQUIRE_EXISTING_DATA: "1" });
  assert.equal(updated.code, 0, updated.stderr);
  assert.match(updated.stderr, /Verified backup before 1 migration/);
  assert.equal(await readFile(resolve(localRoot, "runtime", "server-secrets.json"), "utf8"), existingSecrets);

  const verifyStore = async (dir) => withDb(dir, async (db) => {
    assert.equal((await db.query("SELECT store_name FROM system_state")).rows[0].store_name, "متجر الاختبار");
    assert.equal((await db.query("SELECT password_hash, discount_limit_bps FROM users WHERE username='admin'")).rows[0].password_hash, "existing-owner-hash");
    assert.equal((await db.query("SELECT discount_limit_bps FROM users WHERE username='admin'")).rows[0].discount_limit_bps, 4321);
    assert.equal(Number((await db.query("SELECT invoice_counter FROM branches")).rows[0].invoice_counter), 739);
    assert.equal(Number((await db.query("SELECT price_minor FROM products WHERE search_name='test-product'")).rows[0].price_minor), 12550);
    assert.equal((await db.query("SELECT id FROM terminals")).rows[0].id, terminalId);
    assert.equal((await db.query("SELECT version FROM schema_migrations WHERE version='041_local_checkout_indexes'")).rows.length, 1);
  });
  await verifyStore(dataDir);

  const guards = await readdir(resolve(backupDir, "update-guard"));
  assert.equal(guards.filter((name) => name.endsWith(".dump")).length, 1);
  const archive = resolve(backupDir, "update-guard", guards.find((name) => name.endsWith(".dump")));
  const recoveredRoot = resolve(root, "recovered");
  const recovered = await runRuntime(runner, {
    ...env,
    NABTA_LOCAL_DATA_DIR: recoveredRoot,
    NABTA_REQUIRE_EXISTING_DATA: "1",
    NABTA_RECOVERY_ARCHIVE: archive,
  });
  assert.equal(recovered.code, 0, recovered.stderr);
  await verifyStore(resolve(recoveredRoot, "pglite"));

  // A different till (a new computer) imports the store and continues as the
  // store's own register; its previous live folder is kept, never deleted.
  const other = await runRuntime(runner, {
    ...env,
    NABTA_REQUIRE_EXISTING_DATA: "1",
    NABTA_RECOVERY_ARCHIVE: archive,
    NABTA_LOCAL_TERMINAL_ID: "20000000-0000-4000-8000-000000000001",
  });
  assert.equal(other.code, 0, other.stderr);
  assert.match(other.stderr, new RegExp(`Continuing as imported terminal ${terminalId}`));
  assert.match(other.stderr, /previous data kept at/);
  await verifyStore(dataDir);

  // A corrupt file is still refused and leaves the live store untouched.
  const corrupt = resolve(root, "corrupt.dump");
  await writeFile(corrupt, "not a database");
  const wrong = await runRuntime(runner, { ...env, NABTA_REQUIRE_EXISTING_DATA: "1", NABTA_RECOVERY_ARCHIVE: corrupt });
  assert.notEqual(wrong.code, 0);
  assert.match(wrong.stderr, /selected Nabta backup could not be opened safely/);
  await verifyStore(dataDir);
});
