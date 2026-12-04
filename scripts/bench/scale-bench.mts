// Scale benchmark: does the register stay fast as years of data pile up?
// Disposable PGlite database with SYNTHETIC data only (never a real store).
//
//   pnpm exec tsx scripts/bench/scale-bench.mts [saleCount] [productCount]
//
// Seeds a catalogue, then clones one real, fully posted sale (quote, sale,
// lines, payment, stock movements) into saleCount historical sales spread
// over a year, with a return on every 40th sale. Then times the paths a
// cashier and owner hit every day, including posting a new sale and a return.
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { buildApp } from "../../apps/server/src/app.js";
import { createEmbeddedDatabase } from "../../apps/server/src/db.js";

const saleCount = Number(process.argv[2] ?? 200_000);
const productCount = Number(process.argv[3] ?? 10_000);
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
  return `p50=${pick(0.5).toFixed(1).padStart(7)}ms  p95=${pick(0.95).toFixed(1).padStart(7)}ms`;
}

async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    total += entry.isDirectory() ? await folderBytes(full) : (await stat(full)).size;
  }
  return total;
}

/** Copies every row of `table` matched by `where`, overriding columns from `overrides` (SQL producing jsonb per source row). */
function cloneSql(table: string, from: string, overrides: string): string {
  return `INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table}, to_jsonb(src) || ${overrides})).* FROM ${from}`;
}

const dir = await mkdtemp(resolve(tmpdir(), "nabta-scale-bench-"));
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
  const headers = { authorization: `Bearer ${(login.json() as { token: string }).token}` };
  const call = async (method: "GET" | "POST", url: string, payload?: object, extra: Record<string, string> = {}) => {
    const response = await app.inject({ method, url, headers: { ...headers, ...extra }, ...(payload ? { payload } : {}) });
    if (response.statusCode >= 300) throw new Error(`${method} ${url}: ${response.statusCode} ${response.body.slice(0, 300)}`);
    return response.json() as Record<string, any>;
  };
  const shiftId = (await call("POST", "/v1/shifts", { terminalId, openingMinor: 10_000 })).id as string;

  // Real products with real stock lots (used for live sales during timing).
  const live: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    live.push((await call("POST", "/v1/products", { nameAr: `صنف حي ${i}`, category: "تجربة", unitKind: "PIECE", priceMinor: 1_500 + i, reorderLevelMilli: 0, barcodes: [`29100000000${10 + i}`], openingQtyMilli: 1_000_000_000, openingUnitCostMinor: 900 })).id as string);
  }
  const sell = async (productIds: string[]) => {
    const quote = await call("POST", "/v1/quotes", { terminalId, shiftId, lines: productIds.map((productId) => ({ productId, qtyMilli: 1_000 })), discountMinor: 0 });
    return call("POST", "/v1/sales", { terminalId, shiftId, quoteId: quote.quoteId, payments: [{ method: "CASH", amountMinor: quote.totalMinor, tenderedMinor: quote.totalMinor }] }, { "idempotency-key": randomUUID() });
  };
  const template = await sell(live);
  const templateLine = (await call("GET", `/v1/sales/lookup?invoiceNo=${encodeURIComponent(template.invoiceNo)}`)).lines[0];
  const templateReturn = await call("POST", `/v1/sales/${template.saleId}/returns`, { shiftId, reason: "قالب مرتجع", lines: [{ saleLineId: templateLine.id, qtyMilli: 1_000, condition: "RESTOCK" }] }, { "idempotency-key": randomUUID() });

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
    SELECT id, lpad((6220000000000 + row_number() OVER (ORDER BY id))::text, 13, '0') FROM products p
    WHERE NOT EXISTS (SELECT 1 FROM product_barcodes b WHERE b.product_id = p.id);
    INSERT INTO stock_balances (warehouse_id, product_id, qty_milli, inventory_value_minor)
    SELECT t.warehouse_id, p.id, 50000, 5000 FROM products p CROSS JOIN terminals t
    WHERE t.id = '${terminalId}' AND NOT EXISTS (SELECT 1 FROM stock_balances sb WHERE sb.product_id = p.id);
    CREATE TEMP TABLE catalogue AS SELECT id, row_number() OVER (ORDER BY id) - 1 AS n FROM products WHERE id NOT IN ('${live.join("','")}');

    INSERT INTO shifts (terminal_id, user_id, status, opening_minor, opened_at, closed_at, expected_cash_minor, actual_cash_minor, difference_minor)
    SELECT terminal_id, user_id, 'CLOSED', 0, now() - make_interval(days => g), now() - make_interval(days => g) + interval '12 hours', 0, 0, 0
    FROM shifts, generate_series(1, 365) g WHERE shifts.id = '${shiftId}';
    CREATE TEMP TABLE old_shifts AS SELECT id, opened_at, row_number() OVER (ORDER BY opened_at) - 1 AS n FROM shifts WHERE status = 'CLOSED';

    CREATE TEMP TABLE plan AS
      SELECT g, gen_random_uuid() AS sale_id, gen_random_uuid() AS quote_id, os.id AS shift_id,
             os.opened_at + make_interval(secs => (g * 7) % 40000) AS at
      FROM generate_series(1, ${saleCount}) g JOIN old_shifts os ON os.n = g % 365;
    ${cloneSql("quotes", "quotes src, plan", `jsonb_build_object('id', plan.quote_id, 'shift_id', plan.shift_id, 'created_at', plan.at, 'expires_at', plan.at + interval '1 hour', 'consumed_at', plan.at)`)}
      WHERE src.id = (SELECT quote_id FROM sales WHERE id = '${template.saleId}');
    ${cloneSql("sales", "sales src, plan", `jsonb_build_object('id', plan.sale_id, 'quote_id', plan.quote_id, 'shift_id', plan.shift_id, 'invoice_no', 'HIST-' || plan.g, 'posted_at', plan.at)`)}
      WHERE src.id = '${template.saleId}';
    CREATE TEMP TABLE line_plan AS
      SELECT plan.g, plan.sale_id, plan.at, l.id AS template_line, gen_random_uuid() AS line_id,
             (SELECT id FROM catalogue WHERE catalogue.n = (plan.g * 3 + k.k) % ${productCount}) AS product_id
      FROM plan CROSS JOIN LATERAL (SELECT id, row_number() OVER (ORDER BY id) - 1 AS k FROM sale_lines WHERE sale_id = '${template.saleId}') l
      CROSS JOIN LATERAL (SELECT l.k) k;
    ${cloneSql("sale_lines", "sale_lines src JOIN line_plan ON line_plan.template_line = src.id", `jsonb_build_object('id', line_plan.line_id, 'sale_id', line_plan.sale_id, 'product_id', line_plan.product_id, 'returned_qty_milli', 0, 'refunded_minor', 0, 'returned_cost_minor', 0)`)};
    ${cloneSql("payments", "payments src, plan", `jsonb_build_object('id', gen_random_uuid(), 'sale_id', plan.sale_id, 'created_at', plan.at)`)}
      WHERE src.sale_id = '${template.saleId}';
    ${cloneSql("stock_movements", "(SELECT * FROM stock_movements WHERE movement_type = 'SALE' ORDER BY created_at DESC LIMIT 1) src, line_plan", `jsonb_build_object('id', gen_random_uuid(), 'product_id', line_plan.product_id, 'occurred_at', line_plan.at, 'created_at', line_plan.at, 'source_id', line_plan.sale_id)`)};

    CREATE TEMP TABLE return_plan AS SELECT plan.*, gen_random_uuid() AS return_id FROM plan WHERE plan.g % 40 = 0;
    ${cloneSql("sale_returns", "sale_returns src, return_plan", `jsonb_build_object('id', return_plan.return_id, 'sale_id', return_plan.sale_id, 'shift_id', return_plan.shift_id, 'posted_at', return_plan.at + interval '1 hour')`)}
      WHERE src.id = '${templateReturn.returnId}';
    ${cloneSql("sale_return_lines", "sale_return_lines src JOIN return_plan ON true JOIN line_plan lp ON lp.sale_id = return_plan.sale_id AND lp.template_line = src.sale_line_id", `jsonb_build_object('id', gen_random_uuid(), 'return_id', return_plan.return_id, 'sale_line_id', lp.line_id)`)}
      WHERE src.return_id = '${templateReturn.returnId}';
    ${cloneSql("refund_payments", "refund_payments src, return_plan", `jsonb_build_object('id', gen_random_uuid(), 'return_id', return_plan.return_id)`)}
      WHERE src.return_id = '${templateReturn.returnId}';
    ANALYZE;
  `);
  const counts = (await db.query<Record<string, string>>(`SELECT
    (SELECT count(*) FROM sales)::text sales, (SELECT count(*) FROM sale_lines)::text lines,
    (SELECT count(*) FROM stock_movements)::text movements, (SELECT count(*) FROM sale_returns)::text returns,
    (SELECT count(*) FROM products)::text products`)).rows[0]!;
  console.log(`seeded in ${((performance.now() - seedStart) / 1000).toFixed(1)}s: ${counts.sales} sales, ${counts.lines} sale lines, ${counts.movements} stock movements, ${counts.returns} returns, ${counts.products} products; database ${(await folderBytes(dir) / 1_048_576).toFixed(0)} MB`);

  const today = new Date().toISOString().slice(0, 10);
  const monthStart = `${today.slice(0, 7)}-01`;
  const yearAgo = new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10);
  const sampleBarcode = (await db.query<{ barcode: string }>(`SELECT barcode FROM product_barcodes ORDER BY barcode OFFSET ${Math.min(777, Math.floor(productCount / 2))} LIMIT 1`)).rows[0]!.barcode;
  const busyProduct = (await db.query<{ id: string }>("SELECT id FROM catalogue WHERE n = 3")).rows[0]!.id;
  const oldInvoice = `HIST-${Math.floor(saleCount / 2)}`;
  const reads: Array<[string, string]> = [
    ["scan barcode (catalogue)", `/v1/catalog?query=${sampleBarcode}&limit=20`],
    ["search by name 'زيت'", `/v1/catalog?query=${encodeURIComponent("زيت")}&limit=60`],
    ["open invoice (quick return)", `/v1/sales/lookup?invoiceNo=${oldInvoice}`],
    ["current shift (drawer total)", "/v1/shifts/current"],
    ["sales screen metrics", "/v1/pos/metrics"],
    ["invoice list (latest 100)", "/v1/invoices?kind=SALE&limit=100"],
    ["item card (stock movements)", `/v1/stock-movements?productId=${busyProduct}`],
    ["report: today", `/v1/reports/summary?from=${today}&to=${today}`],
    ["report: this month", `/v1/reports/summary?from=${monthStart}&to=${today}`],
    ["comprehensive: this month", `/v1/reports/comprehensive?from=${monthStart}&to=${today}`],
    ["comprehensive: whole year", `/v1/reports/comprehensive?from=${yearAgo}&to=${today}`],
    ["shift history (month)", `/v1/shifts/history?month=${today.slice(0, 7)}`],
  ];
  console.log("");
  for (const [name, url] of reads) {
    const warm = await app.inject({ method: "GET", url, headers });
    if (warm.statusCode >= 400) { console.log(`${name.padEnd(30)} HTTP ${warm.statusCode} ${warm.body.slice(0, 160)}`); continue; }
    const samples: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      const start = performance.now();
      await app.inject({ method: "GET", url, headers });
      samples.push(performance.now() - start);
    }
    console.log(`${name.padEnd(30)} ${stats(samples)}`);
  }

  const saleSamples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    await sell(live);
    saleSamples.push(performance.now() - start);
  }
  console.log(`${"post a sale (quote + sale)".padEnd(30)} ${stats(saleSamples)}`);

  const returnSamples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const sale = await sell(live);
    const line = (await call("GET", `/v1/sales/lookup?invoiceNo=${encodeURIComponent(sale.invoiceNo)}`)).lines[0];
    const start = performance.now();
    await call("POST", `/v1/sales/${sale.saleId}/returns`, { shiftId, reason: "مرتجع قياس", lines: [{ saleLineId: line.id, qtyMilli: 1_000, condition: "RESTOCK" }] }, { "idempotency-key": randomUUID() });
    returnSamples.push(performance.now() - start);
  }
  console.log(`${"post a return".padEnd(30)} ${stats(returnSamples)}`);
  await app.close();
} finally {
  await db.end();
  await rm(dir, { recursive: true, force: true });
}
