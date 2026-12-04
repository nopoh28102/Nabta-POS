// Windows "Controlled folder access" blocks unknown programs from writing to
// Documents and showed cashiers an "Unauthorized changes blocked" alert on
// every start. Nabta must never write there on its own.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { savedDestinationOrDefault } from "../apps/server/src/backup.js";
import type { AppConfig } from "../apps/server/src/config.js";

const root = resolve(tmpdir(), "nabta-backup-location");
const config = {
  BACKUP_DIR: resolve(root, "profile", "Nabta Backups"),
  DATABASE_DIR: resolve(root, "appdata", "local-data", "pglite"),
  NABTA_LEGACY_BACKUP_DIR: resolve(root, "profile", "Documents", "Nabta Backups"),
} as AppConfig;

describe("backup location", () => {
  it("moves the old Documents default to the new folder and keeps any folder the owner chose", () => {
    expect(savedDestinationOrDefault(null, config)).toBe(config.BACKUP_DIR);
    expect(savedDestinationOrDefault(config.NABTA_LEGACY_BACKUP_DIR!, config)).toBe(config.BACKUP_DIR);
    expect(savedDestinationOrDefault(config.NABTA_LEGACY_BACKUP_DIR! + sep, config)).toBe(config.BACKUP_DIR);
    if (process.platform === "win32") {
      expect(savedDestinationOrDefault(config.NABTA_LEGACY_BACKUP_DIR!.toUpperCase(), config)).toBe(config.BACKUP_DIR);
    }
    const chosen = resolve(root, "E-drive", "store backups");
    expect(savedDestinationOrDefault(chosen, config)).toBe(chosen);
  });

  it("the desktop app reads Documents only to find old checkpoints, never as a write target", () => {
    const main = readFileSync("apps/desktop/src/electron/main.ts", "utf8");
    const uses = main.match(/app\.getPath\("documents"\)/gu) ?? [];
    expect(uses).toHaveLength(1);
    expect(main).toMatch(/function legacyDocumentsBackupDir\(\): string \{\s*return resolve\(app\.getPath\("documents"\), "Nabta Backups"\);/u);
    expect(main).toMatch(/BACKUP_DIR: nabtaBackupDir\(\),/u);
    expect(main).toMatch(/return resolve\(app\.getPath\("home"\), "Nabta Backups"\);/u);
    // The legacy folder is only passed as the policy alias and read for checkpoints.
    const legacyUses = main.match(/legacyDocumentsBackupDir\(\)/gu) ?? [];
    expect(legacyUses).toHaveLength(3); // definition + policy alias + checkpoint read
  });
});
