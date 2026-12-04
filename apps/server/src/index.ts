import { readFile } from "node:fs/promises";
import { X509Certificate } from "node:crypto";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createConfiguredDatabase } from "./db.js";
import { startBackupScheduler } from "./backup.js";
import { startDiscoveryResponder } from "./discovery.js";

const config = loadConfig();
const db = await createConfiguredDatabase(config);
if (config.NODE_ENV === "production" && ((!config.TLS_CERT_PATH || !config.TLS_KEY_PATH) && !config.TLS_PFX_PATH)) {
  throw new Error("TLS_CERT_PATH/TLS_KEY_PATH or TLS_PFX_PATH are required in production");
}
const https = config.TLS_CERT_PATH && config.TLS_KEY_PATH
  ? { cert: await readFile(config.TLS_CERT_PATH), key: await readFile(config.TLS_KEY_PATH) }
  : config.TLS_PFX_PATH
    ? { pfx: await readFile(config.TLS_PFX_PATH), ...(config.TLS_PFX_PASSWORD ? { passphrase: config.TLS_PFX_PASSWORD } : {}) }
    : undefined;
const app = buildApp(config, db, { ...(https ? { https } : {}) });

await app.listen({ host: config.HOST, port: config.PORT });
const stopBackupScheduler = startBackupScheduler(db, config);
let stopDiscovery: (() => Promise<void>) | null = null;
if (process.env.NABTA_LOCAL_MODE !== "1") {
  try {
    const fingerprint = config.TLS_FINGERPRINT ?? (config.TLS_CERT_PATH ? new X509Certificate(await readFile(config.TLS_CERT_PATH)).fingerprint256 : undefined);
    stopDiscovery = await startDiscoveryResponder({ apiPort: config.PORT, discoveryPort: config.DISCOVERY_PORT, tls: Boolean(https), ...(fingerprint ? { certificateFingerprint: fingerprint } : {}) });
  } catch (error) {
    app.log.warn({ error }, "LAN discovery is unavailable; manual connection remains available in Settings");
  }
}

let shutdownPromise: Promise<void> | null = null;
let parentWatch: NodeJS.Timeout | null = null;

function shutdown(): Promise<void> {
  if (!shutdownPromise) {
    shutdownPromise = (async () => {
      if (parentWatch) clearInterval(parentWatch);
      // Stop scheduled work before closing the database. Fastify waits for
      // in-flight requests; the backup scheduler waits for any archive that
      // was already being written.
      const stopBackup = stopBackupScheduler?.();
      try {
        if (stopDiscovery) await stopDiscovery();
      } finally {
        try { await app.close(); }
        finally {
          await stopBackup;
          await db.end();
        }
      }
    })();
  }
  return shutdownPromise;
}

function requestShutdown(): void {
  void shutdown().then(() => {
    // A packaged Electron child may still have its GUI event loop and IPC
    // channel open. Exit only after all database and HTTP work has drained.
    if (config.NABTA_LOCAL_MODE === "1") process.exit(0);
  }).catch((error) => {
    console.error("[nabta-host] graceful shutdown failed", error);
    process.exitCode = 1;
  });
}

process.once("SIGINT", requestShutdown);
process.once("SIGTERM", requestShutdown);
if (config.NABTA_LOCAL_MODE === "1") {
  process.once("disconnect", requestShutdown);
  process.on("message", (message: unknown) => {
    if (message === "nabta:shutdown" || (
      typeof message === "object" && message !== null &&
      "type" in message && message.type === "nabta:shutdown"
    )) requestShutdown();
  });
  // Electron IPC availability varies by launch mode. The parent PID's
  // existence is a fallback liveness check only; no signal is sent to it.
  const parentPid = Number(process.env.NABTA_LOCAL_PARENT_PID);
  if (Number.isSafeInteger(parentPid) && parentPid > 0) {
    const checkParent = (): void => {
      try { process.kill(parentPid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") requestShutdown();
      }
    };
    parentWatch = setInterval(checkParent, 2_000);
    parentWatch.unref();
    checkParent();
  }
}
