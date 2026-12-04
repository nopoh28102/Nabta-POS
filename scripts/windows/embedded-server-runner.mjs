import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import os from "node:os";

const runtimeRoot = path.dirname(fileURLToPath(import.meta.url));
const localMode = process.env.NABTA_LOCAL_MODE === "1";
const localRoot = process.env.NABTA_LOCAL_DATA_DIR;
const programData = process.env.ProgramData ?? "C:\\ProgramData";
if (localMode && !localRoot) throw new Error("NABTA_LOCAL_DATA_DIR is required in local mode");
const serverData = localMode ? path.join(localRoot, "runtime") : path.join(programData, "Nabta", "server");
const dataDir = localMode ? path.join(localRoot, "pglite") : path.join(programData, "Nabta", "data", "pglite");
// The desktop process supplies a user-visible Documents folder. Keep that
// location if present; it survives application updates and is outside live data.
const backupDir = process.env.BACKUP_DIR
  ? path.resolve(process.env.BACKUP_DIR)
  : (localMode ? path.join(localRoot, "backups") : path.join(programData, "Nabta", "backups"));
// Used when the preferred folder cannot be written, e.g. Windows Defender
// "Controlled folder access" blocks unknown apps from Documents. It lives
// beside (not inside) the live database in the app's own data folder.
const fallbackBackupDir = localMode ? path.join(localRoot, "backups") : path.join(programData, "Nabta", "backups");
const resolvedBackupSubdirs = new Map();

async function probeWritableDir(dir) {
  await mkdir(dir, { recursive: true });
  // mkdir can succeed on an existing folder while file creation is still
  // blocked, so prove that a file can actually be created and removed.
  const probe = path.join(dir, `.nabta-write-test-${process.pid}-${randomUUID()}`);
  await writeFile(probe, "ok", { flag: "wx", mode: 0o600 });
  await rm(probe, { force: true });
}

/**
 * Returns a writable folder for safety archives. Prefers the owner-visible
 * backup folder and falls back to the app data folder instead of refusing to
 * start; a required safety backup is never skipped, only relocated.
 */
async function writableBackupSubdir(name) {
  const cached = resolvedBackupSubdirs.get(name);
  if (cached) return cached;
  const candidates = [...new Set([path.join(backupDir, name), path.join(fallbackBackupDir, name)])];
  const failures = [];
  for (const candidate of candidates) {
    try {
      await probeWritableDir(candidate);
      if (failures.length > 0) {
        process.stderr.write(`[nabta-backup-location] ${failures.join("; ")}; using ${candidate}
`);
      }
      resolvedBackupSubdirs.set(name, candidate);
      return candidate;
    } catch (error) {
      failures.push(`${candidate} is not writable (${error?.code ?? error?.message ?? "error"})`);
    }
  }
  throw new Error(`No writable folder for Nabta safety backups: ${failures.join("; ")}`);
}
const secretPath = path.join(serverData, "server-secrets.json");
let startupShutdownRequested = false;
const markStartupShutdown = () => { startupShutdownRequested = true; };
const onStartupMessage = (message) => {
  if (message === "nabta:shutdown" || message?.type === "nabta:shutdown") markStartupShutdown();
};
if (localMode) {
  process.on("disconnect", markStartupShutdown);
  process.on("message", onStartupMessage);
  process.on("SIGINT", markStartupShutdown);
  process.on("SIGTERM", markStartupShutdown);
}
function ensureParentActive() {
  if (!localMode) return;
  const parentPid = Number(process.env.NABTA_LOCAL_PARENT_PID);
  if (Number.isSafeInteger(parentPid) && parentPid > 0) {
    try { process.kill(parentPid, 0); }
    catch (error) {
      if (error?.code === "ESRCH") markStartupShutdown();
    }
  }
  if (startupShutdownRequested) throw new Error("Nabta stopped startup after its desktop closed, without resetting data.");
}
ensureParentActive();

// Never interpret a missing store as a new one when upgrading or recovering.
// Only an explicit recovery archive may replace data; a secondary device or
// an old ProgramData installation must not accidentally become a blank till.
async function hasDataEntries(directory) {
  try { return (await readdir(directory)).length > 0; }
  catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}
const hasExistingData = await hasDataEntries(dataDir);
let recoveryArchive = process.env.NABTA_RECOVERY_ARCHIVE || "";
if (localMode && !hasExistingData && !recoveryArchive) {
  const legacyDataDir = path.join(programData, "Nabta", "data", "pglite");
  if (await hasDataEntries(legacyDataDir)) {
    // An older Windows-service installation kept the store in ProgramData.
    // Import a verified COPY of it into this profile; the original folder is
    // never modified, so it remains available if anything goes wrong.
    recoveryArchive = legacyDataDir;
    process.stderr.write(`[nabta-recovery] Importing legacy store from ${legacyDataDir}\n`);
  } else if (process.env.NABTA_REQUIRE_EXISTING_DATA === "1") {
    throw new Error("Existing Nabta data is missing from the local profile. Recovery is required; no blank database was created.");
  }
}

if (localMode) {
  await mkdir(serverData, { recursive: true });
  // A blocked backup folder must not stop the register from opening; safety
  // archives fall back to the app data folder (see writableBackupSubdir).
  await mkdir(backupDir, { recursive: true }).catch((error) => {
    process.stderr.write(`[nabta-backup-location] ${backupDir} could not be created (${error?.code ?? error?.message}); safety backups will use ${fallbackBackupDir}
`);
  });
}
let secrets;
if (localMode) {
  let saved = {};
  try {
    saved = JSON.parse((await readFile(secretPath, "utf8")).replace(/^\uFEFF/, ""));
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("invalid secret document");
  } catch (error) {
    if (error?.code !== "ENOENT") throw new Error("The existing server secret file could not be read; it was preserved.", { cause: error });
  }
  // Retain all previous secret material, including keys used for encrypted
  // data. Do not load any Cloudflare connection/token in the local edition.
  secrets = {
    ...saved,
    setupToken: typeof saved.setupToken === "string" && saved.setupToken.length >= 20
      ? saved.setupToken
      : randomBytes(32).toString("base64url"),
  };
  if (!saved.setupToken) {
    const partialSecrets = `${secretPath}.${randomUUID()}.partial`;
    await writeFile(partialSecrets, JSON.stringify(secrets, null, 2), { flag: "wx", encoding: "utf8", mode: 0o600 });
    await rename(partialSecrets, secretPath);
  }
} else {
  secrets = JSON.parse((await readFile(secretPath, "utf8")).replace(/^\uFEFF/, ""));
}

process.chdir(runtimeRoot);
if (localMode) {
  // Avoid inheriting remote DB/relay configuration or an HTTPS listener from
  // an older installation in the loopback-only embedded server.
  for (const key of ["DATABASE_URL", "COMMERCE_API_SHARED_SECRET", "TERMINAL_RELAY_SHARED_SECRET", "TLS_CERT_PATH", "TLS_KEY_PATH", "TLS_PFX_PATH", "TLS_PFX_PASSWORD", "TLS_FINGERPRINT"]) delete process.env[key];
}
Object.assign(process.env, localMode ? {
  NODE_ENV: "development",
  HOST: "127.0.0.1",
  PORT: process.env.NABTA_LOCAL_PORT ?? "17443",
  DISCOVERY_PORT: "47621",
  DATABASE_MODE: "embedded",
  DATABASE_DIR: dataDir,
  BACKUP_DIR: backupDir,
  SETUP_TOKEN: secrets.setupToken,
  LOG_LEVEL: "warn",
} : {
  NODE_ENV: "production",
  HOST: "0.0.0.0",
  PORT: "7443",
  DISCOVERY_PORT: "47620",
  DATABASE_MODE: "embedded",
  DATABASE_DIR: dataDir,
  BACKUP_DIR: backupDir,
  SETUP_TOKEN: secrets.setupToken,
  TLS_PFX_PATH: path.join(serverData, "server.pfx"),
  TLS_PFX_PASSWORD: secrets.pfxPassword,
  TLS_FINGERPRINT: secrets.fingerprint,
  COMMERCE_API_SHARED_SECRET: secrets.commerceApiSharedSecret,
  LOG_LEVEL: "info",
});

// A fresh installation must be usable without a separate migration command.
// Apply the bundled migrations before the HTTP service starts.
const { PGlite } = await import("./pglite/dist/index.js");
const { pgcrypto } = await import("./pglite/dist/contrib/pgcrypto.js");

const legacyLocalTerminalId = "00000000-0000-4000-8000-000000000003";
let localTerminalId = process.env.NABTA_LOCAL_TERMINAL_ID || legacyLocalTerminalId;
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(localTerminalId)) {
  throw new Error("NABTA_LOCAL_TERMINAL_ID must be a UUID");
}
// A configured archive must be a real store, not a raw PGlite image or
// an empty schema. Prove the data and identity before switching folders.
async function assertConfiguredStore(db, { checkTerminal = false } = {}) {
  const state = await db.query("SELECT setup_completed FROM system_state WHERE singleton");
  if (state.rows[0]?.setup_completed !== true) throw new Error("The database does not contain a configured Nabta store.");
  for (const table of ["schema_migrations", "products", "stock_balances", "sales", "users", "terminals"]) {
    await db.query(`SELECT 1 FROM ${table} LIMIT 1`);
  }
  if (checkTerminal && localMode) {
    const terminal = await db.query("SELECT id FROM terminals WHERE id = $1 AND active", [localTerminalId]);
    if (!terminal.rows[0]) throw new Error("The saved terminal ID is not an active terminal in this store. The original terminal must be restored; a new terminal was not created.");
  }
}

/**
 * A store imported from another computer (the old main device, or a backup
 * taken there) does not contain the terminal ID this new installation
 * generated. Continue as the store's own register instead of refusing the
 * import: keep the saved ID when present, else the published local ID, else
 * the active terminal that issued the most sales. No terminal is created.
 */
async function adoptTerminalFromStore(db) {
  const saved = await db.query("SELECT id FROM terminals WHERE id = $1 AND active", [localTerminalId]);
  if (saved.rows[0]) return localTerminalId;
  const chosen = await db.query(`
    SELECT t.id FROM terminals t
    WHERE t.active
    ORDER BY (t.id = $1) DESC, (SELECT count(*) FROM sales s WHERE s.terminal_id = t.id) DESC, t.id
    LIMIT 1`, [legacyLocalTerminalId]);
  const id = chosen.rows[0]?.id;
  if (!id) throw new Error("The imported store has no active cash register terminal.");
  return String(id);
}

/** Locate a PGlite data directory inside a folder the owner selected. */
async function findPGliteDirectory(folder) {
  for (const candidate of [folder, path.join(folder, "pglite"), path.join(folder, "local-data", "pglite"), path.join(folder, "data", "pglite")]) {
    const marker = await stat(path.join(candidate, "PG_VERSION")).catch(() => null);
    if (marker?.isFile()) return candidate;
  }
  throw new Error("The selected folder does not contain Nabta data (PG_VERSION was not found).");
}

async function restoreLocalDataFromArchive(archivePath) {
  if (!localMode) throw new Error("Recovery archive is available only for the local desktop database.");
  const resolvedArchive = path.resolve(archivePath);
  const sourceIsFolder = (await stat(resolvedArchive)).isDirectory();
  if (!sourceIsFolder && !resolvedArchive.toLowerCase().endsWith(".dump")) throw new Error("The selected recovery file is not a Nabta .dump backup.");
  const sourceFolder = sourceIsFolder ? await findPGliteDirectory(resolvedArchive) : null;
  if (sourceFolder && path.resolve(sourceFolder).toLowerCase() === path.resolve(dataDir).toLowerCase()) {
    throw new Error("The selected folder is already the live Nabta data folder.");
  }

  // Restore into a sibling directory first.  The live data directory is not
  // renamed until PGlite has opened the archive and the essential tables have
  // been queried successfully.  This avoids a reset or a partially restored
  // database if a user accidentally selects a wrong/corrupt file.
  const candidateDir = `${dataDir}.recovering-${randomUUID()}`;
  const preservedDir = `${dataDir}.pre-recovery-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
  let candidate;
  try {
    if (sourceFolder) {
      // Work on an exact copy: the owner's original folder is never opened
      // or modified, so it remains a fallback whatever happens next.
      await cp(sourceFolder, candidateDir, { recursive: true, errorOnExist: true, force: false });
      candidate = new PGlite(candidateDir, { extensions: { pgcrypto } });
    } else {
      const archive = await readFile(resolvedArchive);
      candidate = new PGlite(candidateDir, {
        extensions: { pgcrypto },
        loadDataDir: new Blob([archive]),
      });
    }
    await candidate.waitReady;
    await assertConfiguredStore(candidate);
    const adopted = await adoptTerminalFromStore(candidate);
    if (adopted !== localTerminalId) {
      process.stderr.write(`[nabta-recovery] Continuing as imported terminal ${adopted}\n`);
      localTerminalId = adopted;
      process.env.NABTA_LOCAL_TERMINAL_ID = adopted;
      // The desktop stores this ID so sign-in uses the imported register.
      process.send?.({ type: "nabta:terminal-adopted", terminalId: adopted });
    }
  } catch (error) {
    await candidate?.close().catch(() => undefined);
    candidate = null;
    await rm(candidateDir, { recursive: true, force: true }).catch(() => undefined);
    throw new Error("The selected Nabta backup could not be opened safely; the current data was left unchanged.", { cause: error });
  } finally {
    await candidate?.close();
  }

  // The previous folder remains available for later forensic recovery.
  // Never switch a validated candidate after the desktop has closed.
  ensureParentActive();
  let preserved = false;
  try {
    await rename(dataDir, preservedDir);
    preserved = true;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  try {
    await rename(candidateDir, dataDir);
  } catch (error) {
    // Keep the previous database usable if Windows refuses the second rename.
    if (preserved) await rename(preservedDir, dataDir).catch(() => undefined);
    throw new Error(`Nabta could not activate the restored data directory; previous data was kept at ${preservedDir}.`, { cause: error });
  }
  process.stderr.write(`[nabta-recovery] Restored ${path.basename(resolvedArchive)}${preserved ? `; previous data kept at ${preservedDir}` : ""}\n`);
}

if (recoveryArchive) {
  await restoreLocalDataFromArchive(recoveryArchive);
}
await mkdir(dataDir, { recursive: true });

async function openLocalPGlite(stage) {
  if (hasExistingData || recoveryArchive) {
    // PGlite would otherwise initialize a fresh database in some malformed
    // directories. An existing store must have the engine's version marker.
    const marker = await stat(path.join(dataDir, "PG_VERSION")).catch((error) => {
      throw new Error("The existing Nabta data directory is incomplete; it was not initialized again.", { cause: error });
    });
    if (!marker.isFile()) throw new Error("The existing Nabta database version marker is invalid.");
  }
  const db = new PGlite(dataDir, { extensions: { pgcrypto } });
  try {
    await db.waitReady;
    return db;
  } catch (error) {
    // Preserve the database in place. The desktop logger records this
    // context, allowing recovery from a backup rather than an unsafe reset.
    throw new Error(`PGlite could not open the local data directory during ${stage}: ${dataDir}`, { cause: error });
  }
}

/**
 * A database engine can open successfully while an upcoming schema change
 * still fails (for example after a power loss).  Before applying any pending
 * migration, create a portable archive and prove that it opens in a fresh
 * PGlite directory.  The migration is not attempted if this guard fails.
 */
async function createVerifiedPreMigrationBackup(db, pendingMigrations) {
  if (pendingMigrations.length === 0) return null;
  const guardDir = await writableBackupSubdir("update-guard");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const finalPath = path.join(guardDir, `nabta-before-schema-${stamp}.dump`);
  const partialPath = `${finalPath}.partial`;
  let verificationDir = null;
  let verificationDb = null;
  try {
    const dump = await db.dumpDataDir();
    const archive = dump instanceof Uint8Array ? dump : new Uint8Array(await dump.arrayBuffer());
    if (archive.byteLength === 0) throw new Error("database backup is empty");
    await writeFile(partialPath, archive, { flag: "wx", mode: 0o600 });
    const fileStat = await stat(partialPath);
    if (fileStat.size !== archive.byteLength) throw new Error("database backup size mismatch");

    const persistedArchive = await readFile(partialPath);
    if (createHash("sha256").update(persistedArchive).digest("hex") !== createHash("sha256").update(archive).digest("hex")) {
      throw new Error("database backup checksum mismatch");
    }
    verificationDir = await mkdtemp(path.join(os.tmpdir(), "nabta-update-guard-"));
    verificationDb = new PGlite(verificationDir, { extensions: { pgcrypto }, loadDataDir: new Blob([persistedArchive]) });
    await verificationDb.waitReady;
    await assertConfiguredStore(verificationDb, { checkTerminal: true });
    await verificationDb.close();
    verificationDb = null;
    await rename(partialPath, finalPath);
    process.stderr.write(`[nabta-update-guard] Verified backup before ${pendingMigrations.length} migration(s): ${finalPath}\n`);
    return finalPath;
  } catch (error) {
    await rm(partialPath, { force: true }).catch(() => undefined);
    throw new Error("Nabta stopped before changing the database because the pre-update backup could not be verified.", { cause: error });
  } finally {
    await verificationDb?.close().catch(() => undefined);
    if (verificationDir) await rm(verificationDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Keep a small, independently openable recovery point whenever the local
 * store has started cleanly.  It is not a substitute for a UPS, but gives the
 * recovery screen a known-good local archive after an abrupt power loss.
 */
let startupCheckpointDir = path.join(backupDir, "recovery-checkpoints");
// Creating and verifying a full archive costs several PGlite start-ups and
// grows with the store. Doing it on every launch made opening the POS slower
// as data accumulated, so a recent verified checkpoint is reused instead.
const STARTUP_CHECKPOINT_INTERVAL_MS = 12 * 60 * 60 * 1000;

async function startupCheckpointDue() {
  try {
    startupCheckpointDir = await writableBackupSubdir("recovery-checkpoints");
    const names = (await readdir(startupCheckpointDir)).filter((name) => /^nabta-startup-.*\.dump$/.test(name));
    const stats = await Promise.all(names.map((name) => stat(path.join(startupCheckpointDir, name)).catch(() => null)));
    const newest = Math.max(0, ...stats.filter(Boolean).map((entry) => entry.mtimeMs));
    return Date.now() - newest >= STARTUP_CHECKPOINT_INTERVAL_MS;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
}

/** Phase 1 (on the startup path): dump the open database to a .partial file. */
async function writeStartupRecoveryArchive(db) {
  startupCheckpointDir = await writableBackupSubdir("recovery-checkpoints");
  // A previous run may have closed during background verification.
  const stale = (await readdir(startupCheckpointDir)).filter((name) => /^nabta-startup-.*\.dump\.partial$/.test(name));
  await Promise.all(stale.map((name) => rm(path.join(startupCheckpointDir, name), { force: true }).catch(() => undefined)));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const finalPath = path.join(startupCheckpointDir, `nabta-startup-${stamp}.dump`);
  const partialPath = `${finalPath}.partial`;
  try {
    const dump = await db.dumpDataDir();
    const archive = dump instanceof Uint8Array ? dump : new Uint8Array(await dump.arrayBuffer());
    if (archive.byteLength === 0) throw new Error("startup recovery archive is empty");
    await writeFile(partialPath, archive, { flag: "wx", mode: 0o600 });
    return { finalPath, partialPath, sha256: createHash("sha256").update(archive).digest("hex") };
  } catch (error) {
    await rm(partialPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Phase 2 (after the HTTP service is ready): prove the archive opens in an
 * isolated PGlite directory, then publish it. Only verified archives lose the
 * .partial suffix, so the recovery screen never offers an unverified file.
 */
async function verifyStartupRecoveryArchive({ finalPath, partialPath, sha256 }) {
  const checkpointDir = startupCheckpointDir;
  let verificationDir = null;
  let verificationDb = null;
  try {
    const persistedArchive = await readFile(partialPath);
    if (createHash("sha256").update(persistedArchive).digest("hex") !== sha256) throw new Error("startup archive checksum mismatch");
    verificationDir = await mkdtemp(path.join(os.tmpdir(), "nabta-startup-recovery-"));
    verificationDb = new PGlite(verificationDir, { extensions: { pgcrypto }, loadDataDir: new Blob([persistedArchive]) });
    await verificationDb.waitReady;
    await assertConfiguredStore(verificationDb, { checkTerminal: true });
    await verificationDb.close();
    verificationDb = null;
    await rename(partialPath, finalPath);

    // Keep the newest fourteen successful-start checkpoints. These are only
    // safety points; the owner's normal automatic/manual backups are never
    // removed by this cleanup.
    const checkpoints = (await readdir(checkpointDir))
      .filter((name) => /^nabta-startup-.*\.dump$/.test(name))
      .sort()
      .reverse();
    await Promise.all(checkpoints.slice(14).map((name) => rm(path.join(checkpointDir, name), { force: true })));
    process.stderr.write(`[nabta-recovery] Verified startup checkpoint: ${finalPath}\n`);
    return finalPath;
  } catch (error) {
    await rm(partialPath, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await verificationDb?.close().catch(() => undefined);
    if (verificationDir) await rm(verificationDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// One PGlite instance serves both migration and the local bootstrap; every
// extra open of the WASM engine adds seconds to opening the register.
const migrationDb = await openLocalPGlite("migration");
const bootstrapDb = migrationDb;
let pendingStartupCheckpoint = null;
try {
  if (localMode && (hasExistingData || recoveryArchive)) {
    // Check before even creating a migration metadata table, to fail closed
    // rather than applying the initial schema to an unrelated/empty store.
    await assertConfiguredStore(migrationDb, { checkTerminal: true });
  }
  ensureParentActive();
  await migrationDb.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  const applied = new Set((await migrationDb.query("SELECT version FROM schema_migrations")).rows.map((row) => row.version));
  const entries = (await import("node:fs/promises")).readdir(runtimeRoot + "/migrations");
  const pendingMigrations = (await entries).filter((name) => /^\d+_.+\.sql$/.test(name)).sort().filter((file) => !applied.has(file.replace(/\.sql$/, "")));
  if (hasExistingData || recoveryArchive) await createVerifiedPreMigrationBackup(migrationDb, pendingMigrations);
  for (const file of pendingMigrations) {
    ensureParentActive();
    const version = file.replace(/\.sql$/, "");
    try {
      await migrationDb.exec("BEGIN");
      // A few legacy SQL files include their own BEGIN/COMMIT wrappers.
      // Strip only the outer boundary to keep the SQL and migration ledger
      // entry in the same transaction.
      const sql = (await readFile(path.join(runtimeRoot, "migrations", file), "utf8"))
        .replace(/^\s*BEGIN;\s*/i, "").replace(/\s*COMMIT;\s*$/i, "");
      await migrationDb.exec(sql);
      await migrationDb.query("INSERT INTO schema_migrations(version) VALUES ($1) ON CONFLICT (version) DO NOTHING", [version]);
      await migrationDb.exec("COMMIT");
    } catch (error) {
      await migrationDb.exec("ROLLBACK").catch(() => undefined);
      throw new Error(`Schema migration ${version} was rolled back; the previous data remains intact.`, { cause: error });
    }
  }

// Local desktop mode: create a deterministic terminal and the requested first-run
// account so the user never has to configure a server or complete a setup wizard.
// The password is still stored as a scrypt hash; it is never sent to the renderer.
const localBranchId = "00000000-0000-4000-8000-000000000001";
const localWarehouseId = "00000000-0000-4000-8000-000000000002";
const localAdminId = "00000000-0000-4000-8000-000000000004";
const localAdminHash = "scrypt$65536$8$1$MduoiBabZ8Cg9IlK3LA0CVYsO6Nd4vfZ$gLFHl6S6-lL3qPrzrKgi_L-44TmR-l8aS9YkpAH2fqZvNpKBFiDtCK3ifiuTdZtAH4Xe3x0XCiGMeMqDUR-G0A";
ensureParentActive();
  if (localMode && !hasExistingData && !recoveryArchive) await bootstrapDb.exec(`
    INSERT INTO branches(id, name) VALUES ('${localBranchId}', 'المتجر الرئيسي') ON CONFLICT (id) DO NOTHING;
    INSERT INTO warehouses(id, branch_id, name, is_default) VALUES ('${localWarehouseId}', '${localBranchId}', 'المخزن الرئيسي', true) ON CONFLICT (id) DO NOTHING;
    INSERT INTO terminals(id, branch_id, warehouse_id, name, active) VALUES ('${localTerminalId}', '${localBranchId}', '${localWarehouseId}', 'كاشير 1', true) ON CONFLICT (id) DO NOTHING;
    INSERT INTO users(id, display_name, username, password_hash, role, discount_limit_bps)
      VALUES ('${localAdminId}', 'المدير العام', 'admin', '${localAdminHash}', 'OWNER', 10000)
      ON CONFLICT DO NOTHING;
    UPDATE system_state SET setup_completed = true, store_name = COALESCE(NULLIF(store_name, ''), 'نبتة') WHERE singleton;
  `);
  // Do not serve the register until the core business tables answer normally.
  // If this fails after an unclean power loss, the live folder is preserved and
  // the desktop recovery screen can restore a verified checkpoint or backup.
  if (localMode) await assertConfiguredStore(bootstrapDb, { checkTerminal: true });
  if (localMode && await startupCheckpointDue().catch(() => true)) {
    pendingStartupCheckpoint = await writeStartupRecoveryArchive(bootstrapDb).catch((error) => {
      process.stderr.write(`[nabta-recovery] Startup checkpoint skipped: ${error instanceof Error ? error.message : String(error)}\n`);
      return null;
    });
  }
} finally {
  await migrationDb.close();
}

ensureParentActive();
await import(pathToFileURL(path.join(runtimeRoot, "server-bundle.mjs")).href);
// The imported server now owns shutdown/parent liveness handling.
process.off("disconnect", markStartupShutdown);
process.off("message", onStartupMessage);
process.off("SIGINT", markStartupShutdown);
process.off("SIGTERM", markStartupShutdown);
// The desktop may have closed while importing the HTTP service. Forward the
// recorded request to its now-registered graceful shutdown handler.
if (startupShutdownRequested) process.emit("SIGTERM");
else if (pendingStartupCheckpoint) {
  // The register is already serving; verify the recovery point in the background.
  void verifyStartupRecoveryArchive(pendingStartupCheckpoint).catch((error) => {
    process.stderr.write(`[nabta-recovery] Startup checkpoint skipped: ${error instanceof Error ? error.message : String(error)}\n`);
  });
}
