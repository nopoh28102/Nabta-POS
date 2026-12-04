// Benchmark for read paths that grow with sales history (a year of trading).
// Disposable PGlite database, SYNTHETIC sales only.
//
//   pnpm exec tsx scripts/bench/history-bench.mts [saleCount]
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { buildApp } from "../../apps/server/src/app.js";
import { createEmbeddedDatabase } from "../../apps/server/src/db.js";

const saleCount = Number(process.argv[2] ?? 50_000);
const iterations = Number(process.env.BENCH_ITERATIONS ?? 15);
const config = {
  NODE_ENV: "test" as const, HOST: "127.0.0.1", PORT: 7443, DATABASE_MODE: "embedded" as const,
  DATABASE_DIR: "", SETUP_TOKEN: "bench-setup-token-2026-secure-value", SESSION_TTL_MINUTES: 480,
  BACKUP_RETENTION_DAYS: 30, DATA_RESET_PIN: "123456", LOG_LEVEL: "silent" as const, BACKUP_DIR: undefined,
  NABTA_LOCAL_MODE: "1" as const, PG_DUMP_PATH: undefined, TERMINAL_ENROLLMENT_PIN: "123456", DISCOVERY_PORT: 47620,
};

function stats(samples: number[]): string {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return `p50=${pick(0.5).toFixed(1)}ms p95=${pick(0.95).toFixed(1)}ms`;
}

const dir = await mkdtemp(resolve(tmpdir(), "nabta-history-bench-"));
config.DATABASE_DIR = dir;
const db = await createEmbeddedDatabase(dir);
try {
  for (const file of (await readdir("migrations")).filter((f) => f.endsWith(".sql")).sort()) await db.exec(await readFile(resolve("migrations", file), "utf8"));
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
  const shift = await app.inject({ method: "POST", url: "/v1/shifts", headers, payload: { terminalId, openingMinor: 10_000 } });
  if (shift.statusCode !== 201) throw new Error(shift.body);

  const seedStart = performance.now();
  // ~300 closed historical shifts, each with saleCount/300 cash sales.
  await db.exec(`
    CREATE TEMP TABLE ctx AS
      SELECT t.id AS terminal_id, t.branch_id, t.warehouse_id, u.id AS user_id
      FROM terminals t CROSS JOIN users u WHERE t.id = '${terminalId}' LIMIT 1;
    INSERT INTO shifts (terminal_id, user_id, status, opening_minor, opened_at, closed_at, expected_cash_minor, actual_cash_minor, difference_minor)
    SELECT terminal_id, user_id, 'CLOSED', 0, now() - make_interval(days => g), now() - make_interval(days => g) + interval '8 hours', 0, 0, 0
    FROM ctx, generate_series(1, 300) g;
    CREATE TEMP TABLE old_shifts AS SELECT id, opened_at, row_number() OVER (ORDER BY opened_at) AS n FROM shifts WHERE status = 'CLOSED';
    INSERT INTO quotes (id, terminal_id, shift_id, user_id, subtotal_minor, discount_minor, total_minor, lines_json, created_at, expires_at, consumed_at)
    SELECT gen_random_uuid(), ctx.terminal_id, os.id, ctx.user_id, 1000, 0, 1000, '[]'::jsonb, os.opened_at, os.opened_at + interval '1 hour', os.opened_at
    FROM ctx, generate_series(1, ${saleCount}) g JOIN old_shifts os ON os.n = 1 + g % 300;
    INSERT INTO sales (branch_id, warehouse_id, terminal_id, shift_id, user_id, quote_id, invoice_no, subtotal_minor, discount_minor, total_minor, cost_minor, posted_at)
    SELECT ctx.branch_id, ctx.warehouse_id, ctx.terminal_id, q.shift_id, ctx.user_id, q.id, 'BENCH-' || row_number() OVER (), 1000, 0, 1000, 500, q.created_at
    FROM ctx, quotes q;
    INSERT INTO payments (sale_id, method, amount_minor, tendered_minor, change_minor)
    SELECT id, 'CASH', 1000, 1000, 0 FROM sales;
    ANALYZE;
  `);
  console.log(`seeded ${saleCount} synthetic sales/payments in ${(performance.now() - seedStart).toFixed(0)}ms`);

  const today = new Date().toISOString().slice(0, 10);
  const scenarios: Array<[string, string]> = [
    ["current shift (expected cash)", "/v1/shifts/current"],
    ["shift history (month)", `/v1/shifts/history?month=${today.slice(0, 7)}`],
    ["invoice list (100)", "/v1/invoices?kind=SALE&limit=100"],
    ["reports summary (today)", `/v1/reports/summary?from=${today}&to=${today}`],
    ["pos metrics", "/v1/pos/metrics"],
  ];
  for (const [name, url] of scenarios) {
    const warm = await app.inject({ method: "GET", url, headers });
    if (warm.statusCode >= 400) { console.log(`${name}: HTTP ${warm.statusCode} ${warm.body.slice(0, 200)}`); continue; }
    const samples: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      const start = performance.now();
      await app.inject({ method: "GET", url, headers });
      samples.push(performance.now() - start);
    }
    console.log(`${name.padEnd(32)} ${stats(samples)}`);
  }
  await app.close();
} finally {
  await db.end();
  await rm(dir, { recursive: true, force: true });
}
