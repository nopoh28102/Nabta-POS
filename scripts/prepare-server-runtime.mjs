import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = path.join(root, "apps", "desktop", "server-runtime");
await rm(target, { recursive: true, force: true });
await mkdir(path.dirname(target), { recursive: true });
// esbuild is a pinned desktop workspace dependency, not a root-level CLI.
// Resolve it explicitly so pnpm's isolated node_modules layout works on CI.
const desktopRequire = createRequire(path.join(root, "apps", "desktop", "package.json"));
const { build } = desktopRequire("esbuild");
await build({
  entryPoints: [path.join(root, "apps", "server", "dist", "index.js")],
  bundle: true, platform: "node", format: "esm", external: ["@electric-sql/pglite", "@electric-sql/pglite/contrib/pgcrypto"],
  outfile: path.join(target, "server-bundle.mjs"),
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
await cp(path.join(root, "migrations"), path.join(target, "migrations"), { recursive: true });
await cp(path.join(root, "scripts", "windows", "embedded-server-runner.mjs"), path.join(target, "runner.mjs"));
await cp(path.join(root, "apps", "server", "node_modules", "@electric-sql", "pglite"), path.join(target, "pglite"), { recursive: true, dereference: true });
const bundlePath = path.join(target, "server-bundle.mjs");
const bundleText = await readFile(bundlePath, "utf8");
await writeFile(bundlePath, bundleText.replaceAll('"@electric-sql/pglite/contrib/pgcrypto"', '"./pglite/dist/contrib/pgcrypto.js"').replaceAll('"@electric-sql/pglite"', '"./pglite/dist/index.js"'));
await writeFile(path.join(target, "package.json"), JSON.stringify({ type: "module" }, null, 2));
await writeFile(path.join(target, "README.txt"), "Nabta embedded server runtime. Managed by the Windows installer.\r\n");
