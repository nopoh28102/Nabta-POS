// Regression: Windows Defender "Controlled folder access" blocked writes to
// Documents\Nabta Backups, so the mandatory pre-update backup failed and the
// register refused to open. The runner must relocate (never skip) the
// verified safety backup to the app data folder and then apply the update.
import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PGlite } from "../apps/server/node_modules/@electric-sql/pglite/dist/index.js";
import { pgcrypto } from "../apps/server/node_modules/@electric-sql/pglite/dist/contrib/pgcrypto.js";

const repo = fileURLToPath(new URL("..", import.meta.url));
const terminalId = "10000000-0000-4000-8000-000000000002";
const pendingMigration = "042_history_read_path_indexes.sql";

function runRuntime(runner, env) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [runner], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    const timer = setTimeout(() => { child.kill(); reject(new Error("runtime test timed out")); }, 120_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { clearTimeout(timer); resolveRun({ code, stdout, stderr }); });
  });
}

test("an unwritable backup folder relocates the verified pre-update backup instead of blocking startup", { timeout: 240_000 }, async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), "nabta-backup-fallback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = resolve(root, "runtime");
  const migrationDir = resolve(runtime, "migrations");
  await mkdir(migrationDir, { recursive: true });
  await symlink(resolve(repo, "apps", "server", "node_modules", "@electric-sql", "pglite"), resolve(runtime, "pglite"), "junction");
  const runner = resolve(runtime, "runner.mjs");
  await cp(resolve(repo, "scripts", "windows", "embedded-server-runner.mjs"), runner);
  for (const name of await readdir(resolve(repo, "migrations"))) {
    if (name !== pendingMigration) await cp(resolve(repo, "migrations", name), resolve(migrationDir, name));
  }
  await writeFile(resolve(runtime, "server-bundle.mjs"), "console.log('server-started');\n");

  const localRoot = resolve(root, "store");
  // A regular file where a folder is expected: neither the folder nor any
  // file inside it can be created, like a blocked Documents folder.
  const blockedParent = resolve(root, "Documents-blocked");
  await writeFile(blockedParent, "not a folder");
  const env = {
    ...process.env,
    NABTA_LOCAL_MODE: "1",
    NABTA_LOCAL_DATA_DIR: localRoot,
    NABTA_LOCAL_TERMINAL_ID: terminalId,
    NABTA_REQUIRE_EXISTING_DATA: "0",
    NABTA_LOCAL_PARENT_PID: String(process.pid),
    NABTA_RECOVERY_ARCHIVE: "",
    ProgramData: resolve(root, "program-data"),
    BACKUP_DIR: resolve(blockedParent, "Nabta Backups"),
  };

  const first = await runRuntime(runner, env);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /server-started/);

  const dataDir = resolve(localRoot, "pglite");
  const seed = new PGlite(dataDir, { extensions: { pgcrypto } });
  await seed.waitReady;
  await seed.exec("INSERT INTO products(name_ar, search_name, category, unit_kind, price_minor) VALUES ('صنف محفوظ', 'kept-product', 'اختبار', 'PIECE', 777)");
  await seed.close();

  await cp(resolve(repo, "migrations", pendingMigration), resolve(migrationDir, pendingMigration));
  const updated = await runRuntime(runner, { ...env, NABTA_REQUIRE_EXISTING_DATA: "1" });
  assert.equal(updated.code, 0, updated.stderr);
  assert.match(updated.stdout, /server-started/);
  assert.match(updated.stderr, /\[nabta-backup-location\]/);
  assert.match(updated.stderr, /Verified backup before 1 migration/);

  const guards = await readdir(resolve(localRoot, "backups", "update-guard"));
  assert.equal(guards.filter((name) => name.endsWith(".dump")).length, 1);
  assert.equal(guards.filter((name) => name.startsWith(".nabta-write-test")).length, 0);

  const db = new PGlite(dataDir, { extensions: { pgcrypto } });
  try {
    await db.waitReady;
    assert.equal((await db.query("SELECT version FROM schema_migrations WHERE version = '042_history_read_path_indexes'")).rows.length, 1);
    assert.equal(Number((await db.query("SELECT price_minor FROM products WHERE search_name = 'kept-product'")).rows[0].price_minor), 777);
  } finally {
    await db.close();
  }
});
