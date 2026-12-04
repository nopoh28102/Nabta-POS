import { existsSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const desktopPackage = JSON.parse(await readFile(path.join(root, "apps", "desktop", "package.json"), "utf8"));
const outputDirectory = process.argv[2] ?? desktopPackage.build.directories.output;
const outputRoot = path.resolve(root, "apps", "desktop", outputDirectory);
const unpackedRoot = path.join(outputRoot, "win-unpacked");
const runtimeRoot = path.join(unpackedRoot, "resources", "server-runtime");

const expectedMigrations = (await readdir(path.join(root, "migrations"))).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();

const requiredRuntimeFiles = [
  path.join("runner.mjs"),
  path.join("server-bundle.mjs"),
  path.join("pglite", "dist", "index.js"),
];

async function validateRuntime(runtimePath, label) {
  const missing = requiredRuntimeFiles
    .filter((relative) => !existsSync(path.join(runtimePath, relative)))
    .map((relative) => `${label}/${relative}`);
  const migrationDir = path.join(runtimePath, "migrations");
  const migrations = existsSync(migrationDir) ? await readdir(migrationDir) : [];
  for (const file of expectedMigrations) {
    if (!migrations.includes(file)) missing.push(`${label}/migrations/${file}`);
  }
  return { missing, migrationCount: expectedMigrations.length };
}

if (!existsSync(unpackedRoot)) throw new Error(`لم يُنشأ مجلد التطبيق المفكوك: ${unpackedRoot}`);

const entries = await readdir(unpackedRoot);
const applicationExecutable = entries.includes(`${desktopPackage.build.productName}.exe`);
const installers = (await readdir(outputRoot))
  .filter((name) => name === `Nabta-POS-${desktopPackage.version}-x64.exe`);

const primary = await validateRuntime(runtimeRoot, "resources/server-runtime");
// The runtime ships once, as an extra resource. A second copy inside
// app.asar.unpacked was never used and doubled the files the installer writes.
const duplicateRuntime = path.join(unpackedRoot, "resources", "app.asar.unpacked", "server-runtime");
if (existsSync(duplicateRuntime)) throw new Error("Duplicate server runtime found in app.asar.unpacked; it must ship only in resources/server-runtime.");
const unexpectedCloudResources = ["cloudflared", "primary-bootstrap"].filter(
  (directory) => existsSync(path.join(unpackedRoot, "resources", directory)),
);
if (unexpectedCloudResources.length) {
  throw new Error(`Local-only installer must not bundle: ${unexpectedCloudResources.join(", ")}`);
}
const missing = [
  ...(existsSync(path.join(unpackedRoot, "resources", "installer-tools", "create-preinstall-backup.ps1")) ? [] : ["resources/installer-tools/create-preinstall-backup.ps1"]),
  ...primary.missing,
  ...(applicationExecutable ? [] : ["win-unpacked/<application>.exe"]),
  ...(installers.length ? [] : ["<installer>.exe"]),
];

if (missing.length) {
  throw new Error(`رفض إنشاء مثبت Windows ناقص. الملفات غير الموجودة:\n${missing.map((item) => `- ${item}`).join("\n")}`);
}

const installerStats = await Promise.all(installers.map(async (name) => ({ name, size: (await stat(path.join(outputRoot, name))).size })));
if (installerStats.some((installer) => installer.size < 50 * 1024 * 1024)) {
  throw new Error(`رفض إنشاء مثبت صغير بصورة غير طبيعية: ${installerStats.map((installer) => `${installer.name} (${installer.size})`).join(", ")}`);
}

console.log(`تم التحقق من حزمة Windows: الخادم المحلي موجود، والترحيلات: ${primary.migrationCount}، والمثبت: ${installerStats.map((installer) => installer.name).join(", ")}`);
