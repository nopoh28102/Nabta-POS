// Local performance benchmark for the hot cashier paths on embedded PGlite.
// Uses a disposable temp database and SYNTHETIC sample products only.
//
//   pnpm exec tsx scripts/bench/catalog-bench.mts [productCount]
//
// Prints p50/p95 latency per scenario so changes can be compared before/after.
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { buildApp } from "../../apps/server/src/app.js";
import { createEmbeddedDatabase } from "../../apps/server/src/db.js";

const productCount = Number(process.argv[2] ?? 12_000);
const iterations = Number(process.env.BENCH_ITERATIONS ?? 40);

const config = {
  NODE_ENV: "test" as const, HOST: "127.0.0.1", PORT: 7443, DATABASE_MODE: "embedded" as const,
  DATABASE_DIR: "", SETUP_TOKEN: "bench-setup-token-2026-secure-value", SESSION_TTL_MINUTES: 480,
  BACKUP_RETENTION_DAYS: 30, DATA_RESET_PIN: "123456", LOG_LEVEL: "silent" as const, BACKUP_DIR: undefined,
  NABTA_LOCAL_MODE: "1" as const, PG_DUMP_PATH: undefined, TERMINAL_ENROLLMENT_PIN: "123456", DISCOVERY_PORT: 47620,
};

function stats(samples: number[]): string {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return `p50=${pick(0.5).toFixed(1)}ms p95=${pick(0.95).toFixed(1)}ms max=${sorted.at(-1)!.toFixed(1)}ms`;
}

const dir = await mkdtemp(resolve(tmpdir(), "nabta-bench-"));
config.DATABASE_DIR = dir;
const db = await createEmbeddedDatabase(dir);
try {
  const migrations = (await readdir(resolve(process.cwd(), "migrations"))).filter((f) => f.endsWith(".sql")).sort();
  for (const file of migrations) await db.exec(await readFile(resolve(process.cwd(), "migrations", file), "utf8"));
  const app = buildApp(config as never, db, { logger: false });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/v1/setup", payload: {
    setupToken: config.SETUP_TOKEN, storeName: "متجر تجريبي", branchName: "فرع تجريبي", ownerName: "مالك تجريبي",
    username: "bench_owner", password: "Bench-Password-2026!", terminalName: "كاشير تجريبي",
  } });
  if (setup.statusCode !== 201) throw new Error(setup.body);
  const terminalId = (setup.json() as { terminalId: string }).terminalId;
  const login = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username: "bench_owner", password: "Bench-Password-2026!", terminalId } });
  const token = (login.json() as { token: string }).token;
  const headers = { authorization: `Bearer ${token}` };

  const seedStart = performance.now();
  await db.exec(`
    INSERT INTO products (name_ar, search_name, category, unit_kind, price_minor)
    SELECT n, n, (ARRAY['بقالة','ألبان','منظفات','مشروبات','حلويات'])[1 + g % 5], 'PIECE', 100 + g
    FROM (
      SELECT g, (ARRAY['ارز','سكر','زيت','شاي','لبن','جبنه','صابون','مكرونه','عصير','بسكويت','شيبسي','قهوه'])[1 + g % 12]
             || ' ' || (ARRAY['ممتاز','الضحى','جهينه','المراعي','اريال','بيرسيل','ليبتون','كريستال'])[1 + (g / 12) % 8]
             || ' ' || g::text AS n
      FROM generate_series(1, ${productCount}) g
    ) s;
    INSERT INTO product_barcodes (product_id, barcode)
    SELECT id, lpad((6220000000000 + row_number() OVER (ORDER BY id))::text, 13, '0') FROM products;
    INSERT INTO stock_balances (warehouse_id, product_id, qty_milli, inventory_value_minor)
    SELECT t.warehouse_id, p.id, 50000, 5000 FROM products p CROSS JOIN terminals t WHERE t.id = '${terminalId}';
    ANALYZE;
  `);
  console.log(`seeded ${productCount} synthetic products in ${(performance.now() - seedStart).toFixed(0)}ms`);
  const sampleBarcode = (await db.query<{ barcode: string }>("SELECT barcode FROM product_barcodes ORDER BY barcode OFFSET 777 LIMIT 1")).rows[0]!.barcode;

  const scenarios: Array<[string, string]> = [
    ["barcode scan (exact)", `/v1/catalog?query=${sampleBarcode}&limit=20`],
    ["barcode scan (unknown)", `/v1/catalog?query=9999999999999&limit=20`],
    ["name prefix 'زيت'", `/v1/catalog?query=${encodeURIComponent("زيت")}&limit=60`],
    ["two words 'لبن جهينه'", `/v1/catalog?query=${encodeURIComponent("لبن جهينه")}&limit=60`],
    ["typo → fuzzy 'بسكوتت'", `/v1/catalog?query=${encodeURIComponent("بسكوتت")}&limit=60`],
    ["empty browse page", `/v1/catalog?limit=60`],
    ["auth-only (shift current)", `/v1/shifts/current?terminalId=${terminalId}`],
  ];
  for (const [name, url] of scenarios) {
    const warm = await app.inject({ method: "GET", url, headers });
    if (warm.statusCode >= 400) { console.log(`${name}: HTTP ${warm.statusCode} ${warm.body.slice(0, 160)}`); continue; }
    const samples: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      const start = performance.now();
      await app.inject({ method: "GET", url, headers });
      samples.push(performance.now() - start);
    }
    const body = warm.json() as { products?: unknown[] };
    console.log(`${name.padEnd(28)} ${stats(samples)}${body.products ? ` rows=${body.products.length}` : ""}`);
  }
  await app.close();
} finally {
  await db.end();
  await rm(dir, { recursive: true, force: true });
}
