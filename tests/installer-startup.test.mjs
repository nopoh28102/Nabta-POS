// The installer window must not wait for a data backup on a first install,
// and an update must explain the wait instead of showing nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const nsh = readFileSync("apps/desktop/build/installer.nsh", "utf8").replace(/\r\n/g, "\n");

test("the pre-install backup runs only when a previous version (and its uninstaller) exists", () => {
  const init = /!macro customInit\n([\s\S]*?)!macroend/.exec(nsh)?.[1] ?? "";
  assert.match(init, /!insertmacro NabtaHasPreviousInstall \$R8\n\s*\$\{If\} \$R8 == "1"\n\s*!insertmacro NabtaCreatePreInstallBackup/);
  const detect = /!macro NabtaHasPreviousInstall[\s\S]*?!macroend/.exec(nsh)?.[0] ?? "";
  for (const hive of ["HKLM", "HKCU"]) assert.ok(detect.includes(`ReadRegStr $R9 ${hive} "\${UNINSTALL_REGISTRY_KEY}" UninstallString`), `${hive} uninstall key must be checked`);
});

test("the backup shows a banner in interactive installs and removes it before any error dialog", () => {
  const backup = /!macro NabtaCreatePreInstallBackup[\s\S]*?!macroend/.exec(nsh)?.[0] ?? "";
  const show = backup.indexOf("Banner::show");
  const run = backup.indexOf("nsExec::ExecToStack");
  const destroy = backup.indexOf("Banner::destroy");
  const error = backup.indexOf("MessageBox");
  assert.ok(show > 0 && show < run && run < destroy && destroy < error, "banner must wrap only the backup command");
  assert.match(backup, /\$\{IfNot\} \$\{Silent\}\n\s*Banner::show/);
});
