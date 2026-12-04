import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PGlite } from "../apps/server/node_modules/@electric-sql/pglite/dist/index.js";
import { pgcrypto } from "../apps/server/node_modules/@electric-sql/pglite/dist/contrib/pgcrypto.js";

// Scenario: the owner installs the new local-only edition on the customer's
// computer and imports the store from the old main device. The new install
// has its own generated terminal ID, which the old store does not contain.
const repo = fileURLToPath(new URL("..", import.meta.url));
const oldTerminal = "10000000-0000-4000-8000-0000000000aa";
const newTerminal = "20000000-0000-4000-8000-0000000000bb";

function runRuntime(runner, env) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [runner], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`runtime timed out: ${stderr}`)); }, 120_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); done({ code, stderr }); });
  });
}

async function withDb(dataDir, fn) {
  const db = new PGlite(dataDir, { extensions: { pgcrypto } });
  try { await db.waitReady; return await fn(db); } finally { await db.close(); }
}

test("a store from the old device imports on a new install (folder and legacy ProgramData) without loss", { timeout: 300_000 }, async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "nabta-store-import-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = resolve(root, "runtime");
  await mkdir(resolve(runtime, "migrations"), { recursive: true });
  await symlink(resolve(repo, "apps", "server", "node_modules", "@electric-sql", "pglite"), resolve(runtime, "pglite"), "junction");
  const runner = resolve(runtime, "runner.mjs");
  await cp(resolve(repo, "scripts", "windows", "embedded-server-runner.mjs"), runner);
  for (const name of await readdir(resolve(repo, "migrations"))) await cp(resolve(repo, "migrations", name), resolve(runtime, "migrations", name));
  await writeFile(resolve(runtime, "server-bundle.mjs"), "console.log(JSON.stringify({ terminal: process.env.NABTA_LOCAL_TERMINAL_ID }));");
  const base = (name, terminal, extra = {}) => ({
    ...process.env,
    NABTA_LOCAL_MODE: "1",
    NABTA_LOCAL_DATA_DIR: resolve(root, name, "local-data"),
    NABTA_LOCAL_TERMINAL_ID: terminal,
    NABTA_LOCAL_PARENT_PID: String(process.pid),
    NABTA_REQUIRE_EXISTING_DATA: "0",
    NABTA_RECOVERY_ARCHIVE: "",
    ProgramData: resolve(root, name, "program-data"),
    BACKUP_DIR: resolve(root, name, "backups"),
    ...extra,
  });

  // 1. The old main device: a configured store with a sale-ready catalogue.
  const created = await runRuntime(runner, base("old", oldTerminal));
  assert.equal(created.code, 0, created.stderr);
  const oldData = resolve(root, "old", "local-data", "pglite");
  const before = await withDb(oldData, async (db) => {
    await db.query("UPDATE system_state SET store_name = 'متجر العميل' WHERE singleton");
    return {
      products: (await db.query("SELECT count(*)::int AS n FROM products")).rows[0].n,
      users: (await db.query("SELECT count(*)::int AS n FROM users")).rows[0].n,
      migrations: (await db.query("SELECT count(*)::int AS n FROM schema_migrations")).rows[0].n,
    };
  });

  // 2. New computer, fresh install, owner selects the copied local-data folder.
  const copied = resolve(root, "usb", "local-data");
  await cp(resolve(root, "old", "local-data"), copied, { recursive: true });
  const imported = await runRuntime(runner, base("new", newTerminal, { NABTA_RECOVERY_ARCHIVE: copied }));
  assert.equal(imported.code, 0, imported.stderr);
  assert.match(imported.stderr, new RegExp(`Continuing as imported terminal ${oldTerminal}`));
  await withDb(resolve(root, "new", "local-data", "pglite"), async (db) => {
    assert.equal((await db.query("SELECT store_name FROM system_state WHERE singleton")).rows[0].store_name, "متجر العميل");
    assert.equal((await db.query("SELECT count(*)::int AS n FROM products")).rows[0].n, before.products);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM users")).rows[0].n, before.users);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM terminals")).rows[0].n, 1, "no new terminal is created");
  });
  // The source folder the owner selected is never modified.
  await withDb(resolve(copied, "pglite"), async (db) => {
    assert.equal((await db.query("SELECT count(*)::int AS n FROM schema_migrations")).rows[0].n, before.migrations);
  });

  // 3. An old Windows-service install kept its store in ProgramData: imported automatically.
  const legacy = resolve(root, "legacy", "program-data", "Nabta", "data", "pglite");
  await cp(oldData, legacy, { recursive: true });
  const upgraded = await runRuntime(runner, base("legacy", newTerminal));
  assert.equal(upgraded.code, 0, upgraded.stderr);
  assert.match(upgraded.stderr, /Importing legacy store/);
  await withDb(resolve(root, "legacy", "local-data", "pglite"), async (db) => {
    assert.equal((await db.query("SELECT store_name FROM system_state WHERE singleton")).rows[0].store_name, "متجر العميل");
  });
});
