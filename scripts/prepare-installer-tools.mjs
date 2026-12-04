import { copyFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = path.join(root, "apps", "desktop", "build", "installer-tools");
await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });
await copyFile(
  path.join(root, "scripts", "windows", "create-preinstall-backup.ps1"),
  path.join(target, "create-preinstall-backup.ps1"),
);
