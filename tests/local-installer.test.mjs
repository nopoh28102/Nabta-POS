import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const desktop = JSON.parse(readFileSync("apps/desktop/package.json", "utf8"));
const verifier = resolve("scripts/verify-windows-package.mjs");

test("desktop upgrade preserves installer identity and excludes tunnel resources", () => {
  assert.equal(desktop.build.appId, "eg.nabta.pos");
  assert.equal(desktop.name, "@nabta/desktop");
  assert.equal(desktop.build.productName, "نبتة");
  assert.equal(desktop.build.nsis.perMachine, true);
  assert.equal(desktop.build.nsis.deleteAppDataOnUninstall, false);
  assert.equal(desktop.build.directories.output, "release");
  assert.equal(desktop.scripts["package:primary:win"], undefined);
  assert.doesNotMatch(desktop.scripts["package:win"], /cloudflared|primary-bootstrap/);
  assert.doesNotMatch(JSON.stringify(desktop.build.extraResources), /cloudflared|primary-bootstrap/);
  assert.match(desktop.scripts["package:win"], /prepare-installer-tools/);
  const nsh = readFileSync("apps/desktop/build/installer.nsh", "utf8");
  assert.match(nsh, /!macro customInit[\s\S]*?!insertmacro NabtaCreatePreInstallBackup/);
  assert.doesNotMatch(nsh, /provision-primary-cloudflare/);
});

function makeFixture() {
  const base = mkdtempSync(join(tmpdir(), "nabta-package-"));
  const unpacked = join(base, "win-unpacked");
  const resources = join(unpacked, "resources");
  const make = (path) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "fixture"); };
  for (const runtime of [join(resources, "server-runtime")]) {
    make(join(runtime, "runner.mjs"));
    make(join(runtime, "server-bundle.mjs"));
    make(join(runtime, "pglite", "dist", "index.js"));
    for (const migration of readdirSync("migrations").filter(name => /^\d+_.+\.sql$/.test(name))) {
      make(join(runtime, "migrations", migration));
    }
  }
  make(join(resources, "installer-tools", "create-preinstall-backup.ps1"));
  make(join(unpacked, `${desktop.build.productName}.exe`));
  const installer = join(base, `Nabta-POS-${desktop.version}-x64.exe`);
  make(installer);
  truncateSync(installer, 51 * 1024 * 1024);
  return { base, unpacked, resources };
}

test("package guard accepts complete local-only resources and rejects missing backup, migration, tunnel and stale installers", () => {
  const f = makeFixture();
  const run = () => execFileSync(process.execPath, [verifier, f.base], { stdio: "pipe" });
  try {
    run();
    const backup = join(f.resources, "installer-tools", "create-preinstall-backup.ps1");
    rmSync(backup);
    assert.throws(run, /create-preinstall-backup/);
    writeFileSync(backup, "fixture");
    mkdirSync(join(f.resources, "cloudflared"));
    assert.throws(run, /Local-only installer must not bundle/);
    rmSync(join(f.resources, "cloudflared"), { recursive: true });
    const firstMigration = readdirSync("migrations").filter(name => /^\d+_.+\.sql$/.test(name))[0];
    const migration = join(f.resources, "server-runtime", "migrations", firstMigration);
    rmSync(migration);
    assert.throws(run, /migrations/);
    writeFileSync(migration, "fixture");
    const duplicate = join(f.resources, "app.asar.unpacked", "server-runtime");
    mkdirSync(duplicate, { recursive: true });
    assert.throws(run, /Duplicate server runtime/);
    rmSync(duplicate, { recursive: true });
    rmSync(join(f.base, `Nabta-POS-${desktop.version}-x64.exe`));
    writeFileSync(join(f.base, "Nabta-POS-0.2.36-x64.exe"), "stale");
    assert.throws(run, /<installer>\.exe/);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});
