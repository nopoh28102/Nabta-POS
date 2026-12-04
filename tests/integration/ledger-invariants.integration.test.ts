// Accounting identities that must hold after any mix of daily operations.
// Disposable PGlite database with SYNTHETIC data only.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../apps/server/src/app.js";
import { createEmbeddedDatabase, type Database } from "../../apps/server/src/db.js";

const config = {
  NODE_ENV: "test" as const, HOST: "127.0.0.1", PORT: 7443, DATABASE_MODE: "embedded" as const,
  DATABASE_DIR: "", SETUP_TOKEN: "ledger-audit-setup-token-2026-secure", SESSION_TTL_MINUTES: 480,
  BACKUP_RETENTION_DAYS: 30, DATA_RESET_PIN: "135790", LOG_LEVEL: "silent" as const, BACKUP_DIR: undefined,
  NABTA_LOCAL_MODE: "1" as const, PG_DUMP_PATH: undefined, TERMINAL_ENROLLMENT_PIN: "135790",
};

const cairoDate = (offsetDays = 0): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(Date.now() + offsetDays * 86_400_000));

describe("ledger invariants across a trading day", () => {
  let db: Database;
  let app: FastifyInstance;
  let headers: Record<string, string>;
  let terminalId = "";
  let shiftId = "";
  let warehouseId = "";
  let ownerId = "";

  async function call(method: "GET" | "POST" | "PUT", url: string, payload?: unknown, extra: Record<string, string> = {}) {
    const response = await app.inject({ method, url, headers: { ...headers, ...extra }, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: response.statusCode, body: response.body, json: () => response.json() as Record<string, unknown> & any };
  }
  async function ok(method: "GET" | "POST" | "PUT", url: string, payload?: unknown, extra: Record<string, string> = {}) {
    const response = await call(method, url, payload, extra);
    expect(response.status, `${method} ${url}: ${response.body}`).toBeLessThan(300);
    return response.json();
  }
  async function sell(lines: Array<{ productId: string; qtyMilli: number }>, payments: (total: number) => unknown[], customerId?: string) {
    const quote = await ok("POST", "/v1/quotes", { terminalId, shiftId, lines, discountMinor: 0 });
    return ok("POST", "/v1/sales", { terminalId, shiftId, quoteId: quote.quoteId, ...(customerId ? { customerId } : {}), payments: payments(quote.totalMinor) }, { "idempotency-key": randomUUID() });
  }
  async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
    return (await db.query<T & object>(sql, params)).rows[0] as T;
  }

  /** Every identity the books rely on; returns the list of violations. */
  async function violations(): Promise<string[]> {
    const problems: string[] = [];
    const stock = await db.query<{ product_id: string; qty: string; value: string; ledger_qty: string; ledger_value: string; last_qty: string | null; last_value: string | null; lots: string }>(`
      SELECT sb.product_id, sb.qty_milli::text qty, sb.inventory_value_minor::text value,
        COALESCE((SELECT sum(qty_delta_milli) FROM stock_movements m WHERE m.warehouse_id = sb.warehouse_id AND m.product_id = sb.product_id), 0)::text ledger_qty,
        COALESCE((SELECT sum(value_delta_minor) FROM stock_movements m WHERE m.warehouse_id = sb.warehouse_id AND m.product_id = sb.product_id), 0)::text ledger_value,
        (SELECT balance_qty_milli::text FROM stock_movements m WHERE m.warehouse_id = sb.warehouse_id AND m.product_id = sb.product_id ORDER BY created_at DESC, occurred_at DESC LIMIT 1) last_qty,
        (SELECT balance_value_minor::text FROM stock_movements m WHERE m.warehouse_id = sb.warehouse_id AND m.product_id = sb.product_id ORDER BY created_at DESC, occurred_at DESC LIMIT 1) last_value,
        COALESCE((SELECT sum(qty_milli) FROM stock_lots l WHERE l.warehouse_id = sb.warehouse_id AND l.product_id = sb.product_id), 0)::text lots
      FROM stock_balances sb`);
    for (const row of stock.rows) {
      if (row.qty !== row.ledger_qty) problems.push(`stock qty ${row.product_id}: balance ${row.qty} != ledger ${row.ledger_qty}`);
      if (row.value !== row.ledger_value) problems.push(`stock value ${row.product_id}: balance ${row.value} != ledger ${row.ledger_value}`);
      if (row.last_qty !== null && row.last_qty !== row.qty) problems.push(`stock running balance ${row.product_id}: last ${row.last_qty} != ${row.qty}`);
      if (row.last_value !== null && row.last_value !== row.value) problems.push(`stock running value ${row.product_id}: last ${row.last_value} != ${row.value}`);
      if (row.lots !== row.qty) problems.push(`stock lots ${row.product_id}: lots ${row.lots} != balance ${row.qty}`);
    }
    const sales = await db.query<{ id: string; bad: string }>(`
      SELECT s.id, concat_ws(',',
        CASE WHEN s.subtotal_minor - s.discount_minor <> s.total_minor THEN 'subtotal-discount<>total' END,
        CASE WHEN (SELECT COALESCE(sum(net_minor),0) FROM sale_lines WHERE sale_id = s.id) <> s.total_minor THEN 'lines<>total' END,
        CASE WHEN (SELECT COALESCE(sum(cost_minor),0) FROM sale_lines WHERE sale_id = s.id) <> s.cost_minor THEN 'line cost<>cost' END,
        CASE WHEN (SELECT COALESCE(sum(amount_minor),0) FROM payments WHERE sale_id = s.id) <> s.total_minor THEN 'payments<>total' END) bad
      FROM sales s`);
    for (const row of sales.rows) if (row.bad) problems.push(`sale ${row.id}: ${row.bad}`);
    const lines = await db.query<{ id: string }>("SELECT id FROM sale_lines WHERE returned_qty_milli > qty_milli OR refunded_minor > net_minor OR returned_cost_minor > cost_minor");
    for (const row of lines.rows) problems.push(`sale line ${row.id}: returned more than sold`);
    const returns = await db.query<{ id: string }>(`
      SELECT sr.id FROM sale_returns sr
      WHERE sr.total_refund_minor <> (SELECT COALESCE(sum(amount_minor),0) FROM refund_payments WHERE return_id = sr.id)
         OR sr.total_refund_minor <> (SELECT COALESCE(sum(refund_minor),0) FROM sale_return_lines WHERE return_id = sr.id)
         OR sr.cost_reversal_minor <> (SELECT COALESCE(sum(cost_minor),0) FROM sale_return_lines WHERE return_id = sr.id)`);
    for (const row of returns.rows) problems.push(`return ${row.id}: refund/lines mismatch`);
    const customers = await db.query<{ id: string; ledger: string; expected: string }>(`
      SELECT c.id, COALESCE((SELECT sum(amount_minor) FROM customer_ledger WHERE customer_id = c.id), 0)::text ledger,
        (c.opening_balance_minor
          + COALESCE((SELECT sum(p.amount_minor) FROM payments p JOIN sales s ON s.id = p.sale_id WHERE s.customer_id = c.id AND p.method = 'CREDIT'), 0)
          - COALESCE((SELECT sum(rp.amount_minor) FROM refund_payments rp JOIN sale_returns sr ON sr.id = rp.return_id JOIN sales s ON s.id = sr.sale_id WHERE s.customer_id = c.id AND rp.method = 'CREDIT'), 0)
          + COALESCE((SELECT sum(amount_minor) FROM customer_ledger WHERE customer_id = c.id AND type IN ('COLLECTION', 'ADJUSTMENT')), 0))::text expected
      FROM customers c`);
    for (const row of customers.rows) if (row.ledger !== row.expected) problems.push(`customer ${row.id}: ledger ${row.ledger} != documents ${row.expected}`);
    const closed = await db.query<{ id: string }>("SELECT id FROM shifts WHERE status = 'CLOSED' AND difference_minor <> actual_cash_minor - expected_cash_minor");
    for (const row of closed.rows) problems.push(`shift ${row.id}: difference does not equal actual - expected`);
    return problems;
  }

  beforeAll(async () => {
    config.DATABASE_DIR = await mkdtemp(resolve(tmpdir(), "nabta-ledger-audit-"));
    db = await createEmbeddedDatabase(config.DATABASE_DIR);
    for (const file of (await readdir(resolve(process.cwd(), "migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
      await db.exec(await readFile(resolve(process.cwd(), "migrations", file), "utf8"));
    }
    app = buildApp(config as never, db, { logger: false });
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/v1/setup", payload: {
      setupToken: config.SETUP_TOKEN, storeName: "متجر تجريبي", branchName: "فرع تجريبي", ownerName: "مالك تجريبي",
      username: "ledger_owner", password: "Ledger-Password-2026!", terminalName: "كاشير تجريبي",
    } });
    expect(setup.statusCode, setup.body).toBe(201);
    terminalId = (setup.json() as { terminalId: string }).terminalId;
    const login = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { username: "ledger_owner", password: "Ledger-Password-2026!", terminalId } });
    headers = { authorization: `Bearer ${(login.json() as { token: string }).token}` };
    shiftId = (await ok("POST", "/v1/shifts", { terminalId, openingMinor: 20_000 })).id;
    warehouseId = (await one<{ warehouse_id: string }>("SELECT warehouse_id FROM terminals WHERE id = $1", [terminalId])).warehouse_id;
    ownerId = (await one<{ id: string }>("SELECT id FROM users WHERE username = 'ledger_owner'")).id;
    await db.query("UPDATE branches SET credit_sales_enabled = true");
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await rm(config.DATABASE_DIR, { recursive: true, force: true }).catch(() => undefined);
  });

  it("keeps stock, sales, returns, customer balances and the drawer consistent", async () => {
    const piece = (await ok("POST", "/v1/products", { nameAr: "صنف قطعة تجريبي", category: "اختبار", unitKind: "PIECE", priceMinor: 1_500, reorderLevelMilli: 0, barcodes: ["2900000000011"], openingQtyMilli: 20_000, openingUnitCostMinor: 900 })).id as string;
    const weighed = (await ok("POST", "/v1/products", { nameAr: "صنف وزن تجريبي", category: "اختبار", unitKind: "WEIGHT", priceMinor: 8_000, reorderLevelMilli: 0, barcodes: ["2900000000028"], openingQtyMilli: 5_000, openingUnitCostMinor: 5_000 })).id as string;
    expect(await violations()).toEqual([]);

    await ok("POST", "/v1/purchase-receipts", {
      warehouseId, supplierName: "مورد تجريبي", supplierInvoiceNo: "AUD-1", supplyExpensesMinor: 300,
      lines: [{ productId: piece, qtyMilli: 10_000, unitCostMinor: 1_000, wholesalePriceMinor: 1_200, retailPriceMinor: 1_500, lotCode: "AUD-LOT", expiresOn: "2030-01-31" }],
    }, { "idempotency-key": randomUUID() });
    expect(await violations()).toEqual([]);

    const customerId = (await ok("POST", "/v1/partners/customers", { name: "عميل تجريبي", creditLimitMinor: 100_000, openingBalanceMinor: 500 })).id as string;
    const cashSale = await sell([{ productId: piece, qtyMilli: 3_000 }, { productId: weighed, qtyMilli: 1_234 }], (total) => [{ method: "CASH", amountMinor: total, tenderedMinor: total + 1_000 }]);
    const creditSale = await sell([{ productId: piece, qtyMilli: 2_000 }], (total) => [{ method: "CREDIT", amountMinor: total }], customerId);
    const mixedSale = await sell([{ productId: weighed, qtyMilli: 777 }, { productId: piece, qtyMilli: 1_000 }], (total) => [
      { method: "CASH", amountMinor: Math.floor(total / 3), tenderedMinor: Math.floor(total / 3) },
      { method: "CREDIT", amountMinor: total - Math.floor(total / 3) },
    ], customerId);
    expect(await violations()).toEqual([]);

    const lineOf = async (saleId: string, productId: string): Promise<string> =>
      (await one<{ id: string }>("SELECT id FROM sale_lines WHERE sale_id = $1 AND product_id = $2", [saleId, productId])).id;
    const cashPieceLine = await lineOf(cashSale.saleId, piece);
    const cashWeighedLine = await lineOf(cashSale.saleId, weighed);
    await ok("POST", `/v1/sales/${cashSale.saleId}/returns`, { shiftId, reason: "مرتجع جزئي", lines: [{ saleLineId: cashPieceLine, qtyMilli: 1_000, condition: "RESTOCK" }] }, { "idempotency-key": randomUUID() });
    await ok("POST", `/v1/sales/${cashSale.saleId}/returns`, { shiftId, reason: "مرتجع تالف", lines: [{ saleLineId: cashWeighedLine, qtyMilli: 234, condition: "DAMAGED" }] }, { "idempotency-key": randomUUID() });
    await ok("POST", `/v1/sales/${mixedSale.saleId}/returns`, { shiftId, reason: "مرتجع مختلط", lines: [{ saleLineId: await lineOf(mixedSale.saleId, weighed), qtyMilli: 500, condition: "RESTOCK" }] }, { "idempotency-key": randomUUID() });
    // Half a piece can neither be sold nor returned.
    const halfPiece = await call("POST", `/v1/sales/${mixedSale.saleId}/returns`, { shiftId, reason: "نصف قطعة", lines: [{ saleLineId: await lineOf(mixedSale.saleId, piece), qtyMilli: 500, condition: "RESTOCK" }] }, { "idempotency-key": randomUUID() });
    expect(halfPiece.status, halfPiece.body).toBe(422);
    expect(halfPiece.json().code).toBe("PIECE_FRACTION");
    const overReturn = await call("POST", `/v1/sales/${cashSale.saleId}/returns`, { shiftId, reason: "مرتجع زائد", lines: [{ saleLineId: cashPieceLine, qtyMilli: 3_000, condition: "RESTOCK" }] }, { "idempotency-key": randomUUID() });
    expect(overReturn.status).toBe(409);
    await ok("POST", "/v1/partners/customer/collect", { idempotencyKey: randomUUID(), payment: { partnerId: customerId, amountMinor: 1_000, note: "تحصيل" } }, {});
    expect(await violations()).toEqual([]);

    const balance = await one<{ version: number; qty_milli: number }>("SELECT version, qty_milli FROM stock_balances WHERE product_id = $1", [piece]);
    await ok("POST", "/v1/stock-counts/post", { warehouseId, productId: piece, actualQtyMilli: Number(balance.qty_milli) - 2_000, expectedVersion: balance.version, reason: "جرد تجريبي" });
    expect(await violations()).toEqual([]);
    // Item card: newest movement carries the current balance; bad ids are a 400, not a 500.
    const card = await ok("GET", `/v1/stock-movements?productId=${piece}`);
    const current = await one<{ qty_milli: number }>("SELECT qty_milli FROM stock_balances WHERE product_id = $1", [piece]);
    expect(Number(card.movements[0].balance_qty_milli)).toBe(Number(current.qty_milli));
    expect(card.movements.map((movement: { movement_type: string }) => movement.movement_type)).toEqual(expect.arrayContaining(["OPENING", "PURCHASE_RECEIPT", "SALE", "SALE_RETURN", "COUNT_ADJUSTMENT"]));
    expect((await call("GET", "/v1/stock-movements?productId=not-a-uuid")).status).toBe(400);
    void creditSale;
  }, 120_000);

  it("records a drawer expense once even when the request is repeated", async () => {
    const key = randomUUID();
    const movement = { type: "EXPENSE", amountMinor: 700, reason: "مصروف تجريبي", expenseCategory: "مصروفات تشغيل عامة" };
    const first = await ok("POST", `/v1/shifts/${shiftId}/cash-movements`, movement, { "idempotency-key": key });
    const second = await ok("POST", `/v1/shifts/${shiftId}/cash-movements`, movement, { "idempotency-key": key });
    expect(second.id).toBe(first.id);
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM cash_movements WHERE reason = 'مصروف تجريبي'")).n).toBe(1);
    const reused = await call("POST", `/v1/shifts/${shiftId}/cash-movements`, { ...movement, amountMinor: 701 }, { "idempotency-key": key });
    expect(reused.status).toBe(409);
  });

  it("records a cash salary once, and never into a closed month", async () => {
    const month = cairoDate().slice(0, 7);
    const entry = { employeeUserId: ownerId, payrollMonth: month, baseMinor: 1_000, overtimeMinor: 0, bonusMinor: 0, deductionMinor: 0, advanceMinor: 0, paymentMethod: "CASH", shiftId, paidOn: cairoDate() };
    const key = randomUUID();
    const first = await ok("POST", "/v1/payroll", entry, { "idempotency-key": key });
    const second = await ok("POST", "/v1/payroll", entry, { "idempotency-key": key });
    expect(second.id).toBe(first.id);
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM payroll_entries")).n).toBe(1);
    expect((await one<{ n: number }>("SELECT count(*)::int n FROM cash_movements WHERE reason = $1", [`راتب ${month}`])).n).toBe(1);

    const running = await call("POST", "/v1/financial-periods/close", { month });
    expect(running.status, running.body).toBe(422);
    expect(running.json().code).toBe("FINANCIAL_PERIOD_NOT_ENDED");

    const [year, monthNumber] = month.split("-").map(Number);
    const previous = new Date(Date.UTC(year!, monthNumber! - 2, 1)).toISOString().slice(0, 7);
    await ok("POST", "/v1/financial-periods/close", { month: previous });
    const again = await call("POST", "/v1/financial-periods/close", { month: previous });
    expect(again.status).toBe(409);
    const intoClosed = await call("POST", "/v1/payroll", { ...entry, payrollMonth: previous, paymentMethod: "BANK_TRANSFER", shiftId: undefined }, { "idempotency-key": randomUUID() });
    expect(intoClosed.status, intoClosed.body).toBe(409);
    expect(intoClosed.json().code).toBe("FINANCIAL_PERIOD_CLOSED");
  });

  it("deducts a return on the day it is posted, even for a sale from an earlier day", async () => {
    const product = (await ok("POST", "/v1/products", { nameAr: "صنف مرتجع أمس", category: "اختبار", unitKind: "PIECE", priceMinor: 2_000, reorderLevelMilli: 0, barcodes: ["2900000000035"], openingQtyMilli: 5_000, openingUnitCostMinor: 1_000 })).id as string;
    const sale = await sell([{ productId: product, qtyMilli: 2_000 }], (total) => [{ method: "CASH", amountMinor: total, tenderedMinor: total }]);
    // Move this synthetic sale to yesterday (Cairo) to model a next-day return.
    await db.query("UPDATE sales SET posted_at = posted_at - interval '1 day' WHERE id = $1", [sale.saleId]);
    const today = cairoDate();
    const before = await ok("GET", `/v1/reports/summary?from=${today}&to=${today}`);
    const line = (await ok("GET", `/v1/sales/lookup?invoiceNo=${encodeURIComponent(sale.invoiceNo)}`)).lines[0];
    const refunded = await ok("POST", `/v1/sales/${sale.saleId}/returns`, { shiftId, reason: "مرتجع فاتورة أمس", lines: [{ saleLineId: line.id, qtyMilli: 1_000, condition: "RESTOCK" }] }, { "idempotency-key": randomUUID() });
    const after = await ok("GET", `/v1/reports/summary?from=${today}&to=${today}`);
    expect(Number(after.returns_minor) - Number(before.returns_minor)).toBe(refunded.totalRefundMinor);
    expect(Number(before.net_sales_minor) - Number(after.net_sales_minor)).toBe(refunded.totalRefundMinor);
    expect(Number(after.returned_cogs_minor) - Number(before.returned_cogs_minor)).toBe(refunded.costReversalMinor);
    expect(await violations()).toEqual([]);
  });

  it("quick return: the invoice lookup carries barcodes, and scanned items post as one return back to stock", async () => {
    const tea = (await ok("POST", "/v1/products", { nameAr: "شاي مرتجع سريع", category: "اختبار", unitKind: "PIECE", priceMinor: 3_000, reorderLevelMilli: 0, barcodes: ["2900000000042"], openingQtyMilli: 10_000, openingUnitCostMinor: 2_000 })).id as string;
    const rice = (await ok("POST", "/v1/products", { nameAr: "أرز مرتجع سريع", category: "اختبار", unitKind: "WEIGHT", priceMinor: 4_000, reorderLevelMilli: 0, barcodes: ["2900000000059"], openingQtyMilli: 10_000, openingUnitCostMinor: 2_500 })).id as string;
    const sale = await sell([{ productId: tea, qtyMilli: 3_000 }, { productId: rice, qtyMilli: 1_500 }], (total) => [{ method: "CASH", amountMinor: total, tenderedMinor: total }]);
    const found = await ok("GET", `/v1/sales/lookup?invoiceNo=${encodeURIComponent(sale.invoiceNo)}`);
    const teaLine = found.lines.find((line: { barcodes: string[] }) => line.barcodes.includes("2900000000042"));
    const riceLine = found.lines.find((line: { productId: string }) => line.productId === rice);
    expect(teaLine?.productId).toBe(tea);
    expect(riceLine?.barcodes).toEqual(["2900000000059"]);
    const stockBefore = await one<{ qty: string }>("SELECT qty_milli::text qty FROM stock_balances WHERE product_id = $1", [tea]);
    const key = randomUUID();
    const body = { shiftId, reason: "مرتجع عميل", lines: [
      { saleLineId: teaLine.id, qtyMilli: 2_000, condition: "RESTOCK" },
      { saleLineId: riceLine.id, qtyMilli: 1_500, condition: "DAMAGED" },
    ] };
    const posted = await ok("POST", `/v1/sales/${sale.saleId}/returns`, body, { "idempotency-key": key });
    // The window resends the same key if the first answer was lost: no second refund.
    const repeated = await ok("POST", `/v1/sales/${sale.saleId}/returns`, body, { "idempotency-key": key });
    expect(repeated.returnId).toBe(posted.returnId);
    const stockAfter = await one<{ qty: string }>("SELECT qty_milli::text qty FROM stock_balances WHERE product_id = $1", [tea]);
    expect(Number(stockAfter.qty) - Number(stockBefore.qty)).toBe(2_000);
    const again = await ok("GET", `/v1/sales/lookup?invoiceNo=${encodeURIComponent(sale.invoiceNo)}`);
    expect(again.lines.find((line: { id: string }) => line.id === teaLine.id).returnedQtyMilli).toBe(2_000);
    expect(await violations()).toEqual([]);
  });

  it("closes the shift with the drawer total the documents imply", async () => {
    const expected = await one<{ v: string }>(`
      SELECT (s.opening_minor
        + COALESCE((SELECT sum(p.amount_minor) FROM payments p JOIN sales sa ON sa.id = p.sale_id WHERE sa.shift_id = s.id AND p.method = 'CASH'), 0)
        - COALESCE((SELECT sum(rp.amount_minor) FROM refund_payments rp JOIN sale_returns sr ON sr.id = rp.return_id WHERE sr.shift_id = s.id AND rp.method = 'CASH'), 0)
        + COALESCE((SELECT sum(CASE WHEN type = 'DEPOSIT' THEN amount_minor ELSE -amount_minor END) FROM cash_movements WHERE shift_id = s.id), 0))::text v
      FROM shifts s WHERE s.id = $1`, [shiftId]);
    const closed = await ok("POST", `/v1/shifts/${shiftId}/close`, { actualCashMinor: Number(expected.v) - 50, note: "عجز تجريبي" });
    expect(closed.expectedCashMinor).toBe(Number(expected.v));
    expect(closed.differenceMinor).toBe(-50);
    expect(await violations()).toEqual([]);
  });
});
