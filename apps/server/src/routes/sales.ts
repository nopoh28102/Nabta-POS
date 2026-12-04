import type { FastifyInstance } from "fastify";
import { postSaleRequestSchema } from "@nabta/contracts";
import { calculateInventoryIssueValue } from "@nabta/domain";
import type { Database } from "../db.js";
import { transaction } from "../db.js";
import { ApiError } from "../errors.js";
import { requireAuth, requirePermission } from "../auth.js";
import { audit } from "../audit.js";
import { canonicalJson, sha256 } from "../security.js";

interface QuoteLine {
  lineId: string;
  productId?: string;
  manualItem?: boolean;
  nameAr: string;
  unitKind: "PIECE" | "WEIGHT";
  saleUnit: "UNIT" | "PACKAGE" | "CARTON";
  packageSize?: number;
  qtyMilli: number;
  unitPriceMinor: number;
  grossMinor: number;
  discountMinor: number;
  netMinor: number;
  stockVersion?: number;
  weightedLabelBarcode?: string;
}

interface QuoteRow {
  id: string;
  terminal_id: string;
  shift_id: string;
  user_id: string;
  subtotal_minor: number;
  discount_minor: number;
  total_minor: number;
  lines_json: QuoteLine[];
  expires_at: Date;
  consumed_at: Date | null;
}

interface BalanceRow {
  product_id: string;
  qty_milli: number;
  available_qty_milli: number;
  inventory_value_minor: number;
  version: number;
  price_minor: number;
  carton_price_minor: number | null;
  purchase_pack_size: number;
  retail_package_price_minor: number | null;
  retail_package_size: number | null;
  active: boolean;
  prevent_expired_sales: boolean;
  warehouse_id: string;
  branch_id: string;
}

interface LotRow {
  id: string;
  qty_milli: number;
  expires_on: string | null;
}

interface IdempotencyRow {
  payload_hash: string;
  status: "PROCESSING" | "COMPLETED";
  response_status: number | null;
  response_body: unknown | null;
}

interface PaymentIntentRow {
  id: string;
  quote_id: string;
  terminal_id: string;
  shift_id: string;
  user_id: string;
  method: string;
  status: string;
  amount_minor: number;
  sale_id: string | null;
}

const electronicMethods = new Set([
  "KASHIER_POS_CARD", "FAWRY_REFERENCE", "ONLINE_CARD", "MOBILE_WALLET", "PAYMENT_LINK",
  "INSTAPAY_QR", "INSTAPAY_R2P", "BANK_INSTALLMENTS", "BNPL", "MEEZA_CARD",
]);

export function registerSaleRoutes(app: FastifyInstance, db: Database): void {
  app.post("/v1/sales", async (request, reply) => {
    const auth = requirePermission(request, "SALE_POST");
    const keyHeader = request.headers["idempotency-key"];
    if (typeof keyHeader !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(keyHeader)) {
      throw new ApiError(400, "IDEMPOTENCY_REQUIRED", "مفتاح العملية مطلوب ويجب أن يكون UUID صالحًا");
    }
    const body = postSaleRequestSchema.parse(request.body);
    if (body.terminalId !== auth.terminalId) throw new ApiError(403, "TERMINAL_MISMATCH", "الجلسة مرتبطة بنقطة بيع أخرى");
    const payloadHash = sha256(canonicalJson(body));

    const result = await transaction(db, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${auth.userId}:${keyHeader}`]);
      const existing = await client.query<IdempotencyRow>("SELECT payload_hash, status, response_status, response_body FROM idempotency_requests WHERE user_id = $1 AND key = $2 FOR UPDATE", [auth.userId, keyHeader]);
      if (existing.rows[0]) {
        if (existing.rows[0].payload_hash !== payloadHash) throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "استُخدم مفتاح العملية نفسه مع بيانات مختلفة");
        if (existing.rows[0].status === "COMPLETED") return { status: existing.rows[0].response_status ?? 201, body: existing.rows[0].response_body, replay: true };
        throw new ApiError(409, "OPERATION_IN_PROGRESS", "العملية ما زالت قيد التنفيذ؛ استعلم عنها بالمفتاح نفسه");
      }
      await client.query("INSERT INTO idempotency_requests(user_id, key, payload_hash) VALUES ($1, $2, $3)", [auth.userId, keyHeader, payloadHash]);

      const quoteResult = await client.query<QuoteRow>("SELECT * FROM quotes WHERE id = $1 FOR UPDATE", [body.quoteId]);
      const quote = quoteResult.rows[0];
      if (!quote || quote.terminal_id !== auth.terminalId || quote.shift_id !== body.shiftId || quote.user_id !== auth.userId) {
        throw new ApiError(404, "QUOTE_NOT_FOUND", "عرض السعر غير موجود لهذه الجلسة");
      }
      if (quote.consumed_at) throw new ApiError(409, "QUOTE_CONSUMED", "تم استخدام عرض السعر من قبل");
      if (quote.expires_at <= new Date()) throw new ApiError(409, "PRICE_CHANGED", "انتهت صلاحية التسعير؛ أعد تقييم السلة");
      const shift = await client.query("SELECT id FROM shifts WHERE id = $1 AND terminal_id = $2 AND user_id = $3 AND status = 'OPEN' FOR UPDATE", [body.shiftId, auth.terminalId, auth.userId]);
      if (!shift.rows[0]) throw new ApiError(409, "SHIFT_CLOSED", "الوردية مغلقة أو لا تخص هذا الكاشير");

      const paymentTotal = body.payments.reduce((sum, payment) => sum + payment.amountMinor, 0);
      const requestedElectronic = body.payments.filter((payment) => electronicMethods.has(payment.method));
      let confirmedIntent: PaymentIntentRow | null = null;
      if (requestedElectronic.length > 0) {
        if (!body.paymentIntentId) throw new ApiError(422, "PAYMENT_INTENT_REQUIRED", "لا يمكن تسجيل دفع إلكتروني من دون تأكيد Kashier موثوق");
        const intent = await client.query<PaymentIntentRow>(`SELECT id, quote_id, terminal_id, shift_id, user_id, method, status, amount_minor, sale_id
          FROM payment_intents WHERE id = $1 FOR UPDATE`, [body.paymentIntentId]);
        confirmedIntent = intent.rows[0] ?? null;
        if (!confirmedIntent || confirmedIntent.quote_id !== quote.id || confirmedIntent.terminal_id !== auth.terminalId || confirmedIntent.shift_id !== body.shiftId || confirmedIntent.user_id !== auth.userId) {
          throw new ApiError(409, "PAYMENT_INTENT_MISMATCH", "طلب الدفع لا يخص هذه الفاتورة أو نقطة البيع");
        }
        if (confirmedIntent.status !== "SUCCEEDED" || confirmedIntent.sale_id) throw new ApiError(409, "PAYMENT_NOT_CONFIRMED", "لم يصل تأكيد موثوق لنجاح الدفع الإلكتروني بعد");
        if (requestedElectronic.length !== 1 || requestedElectronic[0]!.method !== confirmedIntent.method || requestedElectronic[0]!.amountMinor !== confirmedIntent.amount_minor) {
          throw new ApiError(422, "PAYMENT_INTENT_ALLOCATION_MISMATCH", "توزيع الدفع لا يطابق العملية الإلكترونية المؤكدة");
        }
      } else if (body.paymentIntentId) {
        throw new ApiError(422, "PAYMENT_INTENT_NOT_USED", "لا تستخدم طلب دفع إلكتروني مع وسيلة دفع مختلفة");
      }
      if (paymentTotal !== quote.total_minor) throw new ApiError(422, "PAYMENT_MISMATCH", "مجموع وسائل الدفع لا يساوي إجمالي الفاتورة");
      const branchSettings = await client.query<{ credit_sales_enabled: boolean }>(`
        SELECT b.credit_sales_enabled FROM terminals t JOIN branches b ON b.id = t.branch_id WHERE t.id = $1
      `, [auth.terminalId]);
      const creditMinor = body.payments.filter((payment) => payment.method === "CREDIT").reduce((sum, payment) => sum + payment.amountMinor, 0);
      if (creditMinor > 0 && !body.customerId) throw new ApiError(422, "CUSTOMER_REQUIRED", "العميل مطلوب للبيع الآجل");
      if (creditMinor > 0 && body.customerId) {
        const customer = await client.query<{ id: string; credit_limit_minor: number; opening_balance_minor: number }>("SELECT id, credit_limit_minor, opening_balance_minor FROM customers WHERE id = $1 AND active FOR UPDATE", [body.customerId]);
        if (!customer.rows[0]) throw new ApiError(404, "CUSTOMER_NOT_FOUND", "العميل غير موجود");
        const balance = await client.query<{ balance_minor: number }>("SELECT COALESCE(SUM(amount_minor), $2)::bigint AS balance_minor FROM customer_ledger WHERE customer_id = $1", [body.customerId, customer.rows[0].opening_balance_minor]);
        if (customer.rows[0].credit_limit_minor > 0 && balance.rows[0]!.balance_minor + creditMinor > customer.rows[0].credit_limit_minor) {
          throw new ApiError(409, "CREDIT_LIMIT", "تم تجاوز حد ائتمان العميل");
        }
      }
      if (body.payments.some((payment) => payment.method === "CREDIT") && !branchSettings.rows[0]?.credit_sales_enabled) {
        throw new ApiError(422, "CREDIT_DISABLED", "البيع الآجل غير مفعّل لهذا الفرع");
      }
      for (const payment of body.payments) {
        if (payment.method === "CASH" && (payment.tenderedMinor ?? payment.amountMinor) < payment.amountMinor) {
          throw new ApiError(422, "INSUFFICIENT_TENDER", "المبلغ النقدي المستلم أقل من المطلوب");
        }
      }

      const productLines = quote.lines_json.filter((line): line is QuoteLine & { productId: string; stockVersion: number } => Boolean(line.productId) && !line.manualItem);
      const terminal = await client.query<{ branch_id: string; warehouse_id: string }>("SELECT branch_id, warehouse_id FROM terminals WHERE id = $1", [auth.terminalId]);
      if (!terminal.rows[0]) throw new ApiError(409, "TERMINAL_INVALID", "نقطة البيع غير صالحة");
      const productIds = [...new Set(productLines.map((line) => line.productId))].sort();
      const balances = await client.query<BalanceRow>(`
        SELECT sb.product_id, sb.qty_milli,
               sb.qty_milli - COALESCE((
                 SELECT SUM(pr.qty_milli) FROM payment_reservations pr
                 WHERE pr.warehouse_id = sb.warehouse_id AND pr.product_id = sb.product_id
                   AND pr.released_at IS NULL AND pr.expires_at > now()
                   AND ($3::uuid IS NULL OR pr.payment_intent_id <> $3::uuid)
               ), 0)::bigint - COALESCE((
                 SELECT SUM(cor.qty_milli) FROM customer_order_reservations cor
                 WHERE cor.warehouse_id = sb.warehouse_id AND cor.product_id = sb.product_id
                   AND cor.released_at IS NULL
               ), 0)::bigint AS available_qty_milli,
               sb.inventory_value_minor, sb.version, p.price_minor, p.carton_price_minor, p.purchase_pack_size, p.retail_package_price_minor, p.retail_package_size, p.active,
               b.prevent_expired_sales, sb.warehouse_id, b.id AS branch_id
        FROM stock_balances sb
        JOIN products p ON p.id = sb.product_id
        JOIN warehouses w ON w.id = sb.warehouse_id
        JOIN branches b ON b.id = w.branch_id
        JOIN terminals t ON t.warehouse_id = sb.warehouse_id
        WHERE t.id = $1 AND sb.product_id = ANY($2::uuid[])
        ORDER BY sb.product_id
        FOR UPDATE OF sb
      `, [auth.terminalId, productIds, confirmedIntent?.id ?? null]);
      if (balances.rows.length !== productIds.length) throw new ApiError(409, "PRODUCT_NOT_FOUND", "أحد الأصناف لم يعد متاحًا");
      const balanceByProduct = new Map(balances.rows.map((row) => [row.product_id, row]));
      const requestedQtyByProduct = new Map<string, number>();
      for (const line of productLines) requestedQtyByProduct.set(line.productId, (requestedQtyByProduct.get(line.productId) ?? 0) + line.qtyMilli);
      for (const [productId, qtyMilli] of requestedQtyByProduct) {
        const balance = balanceByProduct.get(productId)!;
        if (balance.available_qty_milli < qtyMilli) throw new ApiError(409, "INSUFFICIENT_STOCK", "Insufficient stock for the combined weighed labels.", { productId, availableQtyMilli: balance.available_qty_milli });
      }

      for (const line of productLines) {
        const balance = balanceByProduct.get(line.productId)!;
        const catalogUnitPriceMinor = balance.price_minor;
        if (line.saleUnit === "CARTON") {
          const cartonQtyMilli = balance.purchase_pack_size * 1000;
          if (!balance.carton_price_minor || cartonQtyMilli <= 0 || line.packageSize !== balance.purchase_pack_size || line.qtyMilli % cartonQtyMilli !== 0) {
            throw new ApiError(409, "CARTON_CHANGED", `Retail carton settings changed for ${line.nameAr}`);
          }
          balance.price_minor = balance.carton_price_minor;
        } else if (line.saleUnit === "PACKAGE") {
          const packageQtyMilli = (balance.retail_package_size ?? 0) * 1000;
          if (!balance.retail_package_price_minor || packageQtyMilli <= 0 || line.packageSize !== balance.retail_package_size || line.qtyMilli % packageQtyMilli !== 0) {
            throw new ApiError(409, "PACKAGE_CHANGED", `Retail package settings changed for ${line.nameAr}`);
          }
          // Reuse the existing immutable price check below against the package price.
          balance.price_minor = balance.retail_package_price_minor;
        }
        if (balance.price_minor <= 0 || line.unitPriceMinor <= 0) throw new ApiError(422, "PRICE_NOT_SET", `\u062d\u062f\u062f \u0633\u0639\u0631 \u0628\u064a\u0639 \u0644\u0644\u0635\u0646\u0641 ${line.nameAr} \u0642\u0628\u0644 \u0625\u062a\u0645\u0627\u0645 \u0627\u0644\u0628\u064a\u0639`);
        if (!balance.active || balance.price_minor !== line.unitPriceMinor) throw new ApiError(409, "PRICE_CHANGED", `تغير سعر الصنف ${line.nameAr}؛ راجع السلة`);
        if (balance.version !== line.stockVersion) throw new ApiError(409, "STOCK_CHANGED", `تغير مخزون الصنف ${line.nameAr}؛ راجع السلة`);
        if (balance.available_qty_milli < line.qtyMilli) throw new ApiError(409, "INSUFFICIENT_STOCK", `المخزون غير كافٍ: ${line.nameAr}`, { productId: line.productId, availableQtyMilli: balance.available_qty_milli });
        balance.price_minor = catalogUnitPriceMinor;
      }

      const counter = await client.query<{ invoice_counter: number }>("UPDATE branches SET invoice_counter = invoice_counter + 1 WHERE id = $1 RETURNING invoice_counter", [terminal.rows[0].branch_id]);
      const invoiceNo = `INV-${new Date().getUTCFullYear()}-${String(counter.rows[0]!.invoice_counter).padStart(8, "0")}`;
      const sale = await client.query<{ id: string; posted_at: Date }>(`
        INSERT INTO sales(branch_id, warehouse_id, terminal_id, shift_id, user_id, customer_id, quote_id, invoice_no,
          subtotal_minor, discount_minor, total_minor, cost_minor)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0) RETURNING id, posted_at
      `, [terminal.rows[0].branch_id, terminal.rows[0].warehouse_id, auth.terminalId, body.shiftId, auth.userId, body.customerId ?? null, quote.id, invoiceNo, quote.subtotal_minor, quote.discount_minor, quote.total_minor]);
      const saleId = sale.rows[0]!.id;
      if (process.env.NODE_ENV === "test" && request.headers["x-nabta-test-fail"] === "after-sale-header") {
        throw new Error("injected rollback after sale header");
      }
      let totalCostMinor = 0;
      const labelCodes = productLines.flatMap((line) => line.weightedLabelBarcode ? [line.weightedLabelBarcode] : []);
      const labelsByBarcode = new Map<string, { barcode: string; product_id: string; qty_milli: number; unit_price_minor: number; used_sale_id: string | null }>();
      if (labelCodes.length > 0) {
        const labels = await client.query<{ barcode: string; product_id: string; qty_milli: number; unit_price_minor: number; used_sale_id: string | null }>(
          "SELECT barcode, product_id, qty_milli, unit_price_minor, used_sale_id FROM weighted_product_labels WHERE barcode = ANY($1::text[]) FOR UPDATE", [labelCodes],
        );
        if (labels.rows.length !== labelCodes.length) throw new ApiError(409, "WEIGHT_LABEL_INVALID", "Weighted label is unavailable for sale.");
        for (const label of labels.rows) labelsByBarcode.set(label.barcode, label);
      }

      // now() is fixed for the whole transaction, so the Cairo business date is
      // read once instead of once per sale line.
      const cairoToday = (await client.query<{ today: string }>("SELECT (now() AT TIME ZONE 'Africa/Cairo')::date::text AS today")).rows[0]!.today;
      for (const line of quote.lines_json) {
        if (!line.productId || line.manualItem) {
          await client.query(`
            INSERT INTO sale_lines(id, sale_id, product_id, name_snapshot, unit_kind_snapshot, sale_unit_snapshot, sale_package_size_snapshot, qty_milli,
              unit_price_minor, gross_minor, discount_minor, net_minor, cost_minor)
            VALUES ($1, $2, NULL, $3, 'PIECE', 'UNIT', NULL, $4, $5, $6, $7, $8, 0)
          `, [line.lineId, saleId, line.nameAr, line.qtyMilli, line.unitPriceMinor, line.grossMinor, line.discountMinor, line.netMinor]);
          continue;
        }
        const balance = balanceByProduct.get(line.productId)!;
        if (line.weightedLabelBarcode) {
          const label = labelsByBarcode.get(line.weightedLabelBarcode);
          if (!label || label.used_sale_id || label.product_id !== line.productId || label.qty_milli !== line.qtyMilli || label.unit_price_minor !== line.unitPriceMinor) throw new ApiError(409, "WEIGHT_LABEL_INVALID", "Weighted label was already used or changed.");
          // A label carries the approved price snapshot; an intervening catalog price change does not invalidate it.
          balance.price_minor = line.unitPriceMinor;
        }
        const costMinor = Number(calculateInventoryIssueValue(BigInt(balance.inventory_value_minor), BigInt(balance.qty_milli), BigInt(line.qtyMilli)));
        totalCostMinor += costMinor;
        let remaining = line.qtyMilli;
        const lots = await client.query<LotRow>(`
          SELECT id, qty_milli, expires_on::text FROM stock_lots
          WHERE warehouse_id = $1 AND product_id = $2 AND qty_milli > 0
          ORDER BY (expires_on IS NULL), expires_on, received_at, id
          FOR UPDATE
        `, [balance.warehouse_id, line.productId]);
        const allocations: Array<{ lotId: string; qtyMilli: number }> = [];
        for (const lot of lots.rows) {
          if (balance.prevent_expired_sales && lot.expires_on && lot.expires_on < cairoToday) continue;
          const used = Math.min(remaining, lot.qty_milli);
          if (used > 0) allocations.push({ lotId: lot.id, qtyMilli: used });
          remaining -= used;
          if (remaining === 0) break;
        }
        if (remaining > 0) {
          const code = lots.rows.reduce((sum, lot) => sum + lot.qty_milli, 0) >= line.qtyMilli ? "STOCK_EXPIRED" : "INSUFFICIENT_STOCK";
          throw new ApiError(409, code, code === "STOCK_EXPIRED" ? `المتاح من ${line.nameAr} منتهي الصلاحية وفق سياسة الفرع` : `المخزون غير كافٍ: ${line.nameAr}`);
        }
        await client.query(`
          INSERT INTO sale_lines(id, sale_id, product_id, name_snapshot, unit_kind_snapshot, sale_unit_snapshot, sale_package_size_snapshot, qty_milli,
            unit_price_minor, gross_minor, discount_minor, net_minor, cost_minor)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        `, [line.lineId, saleId, line.productId, line.nameAr, line.unitKind, line.saleUnit, line.packageSize ?? null, line.qtyMilli, line.unitPriceMinor, line.grossMinor, line.discountMinor, line.netMinor, costMinor]);
        if (line.weightedLabelBarcode) await client.query("UPDATE weighted_product_labels SET used_sale_id = $2, used_at = now() WHERE barcode = $1 AND used_sale_id IS NULL", [line.weightedLabelBarcode, saleId]);
        for (const allocation of allocations) {
          await client.query("UPDATE stock_lots SET qty_milli = qty_milli - $2 WHERE id = $1", [allocation.lotId, allocation.qtyMilli]);
          await client.query("INSERT INTO sale_lot_allocations(sale_line_id, lot_id, qty_milli) VALUES ($1, $2, $3)", [line.lineId, allocation.lotId, allocation.qtyMilli]);
        }
        const newQty = balance.qty_milli - line.qtyMilli;
        const newValue = newQty === 0 ? 0 : balance.inventory_value_minor - costMinor;
        await client.query("UPDATE stock_balances SET qty_milli = $3, inventory_value_minor = $4, version = version + 1, updated_at = now() WHERE warehouse_id = $1 AND product_id = $2", [balance.warehouse_id, line.productId, newQty, newValue]);
        balance.qty_milli = newQty;
        balance.inventory_value_minor = newValue;
        await client.query(`
          INSERT INTO stock_movements(warehouse_id, product_id, movement_type, qty_delta_milli, value_delta_minor,
            balance_qty_milli, balance_value_minor, reference_type, reference_id, actor_user_id)
          VALUES ($1, $2, 'SALE', $3, $4, $5, $6, 'sale', $7, $8)
        `, [balance.warehouse_id, line.productId, -line.qtyMilli, -costMinor, newQty, newValue, saleId, auth.userId]);
      }
      await client.query("UPDATE sales SET cost_minor = $2 WHERE id = $1", [saleId, totalCostMinor]);
      let totalChange = 0;
      for (const payment of body.payments) {
        const tendered = payment.method === "CASH" ? payment.tenderedMinor ?? payment.amountMinor : null;
        const change = tendered === null ? 0 : tendered - payment.amountMinor;
        totalChange += change;
        await client.query(`INSERT INTO payments(sale_id, method, amount_minor, tendered_minor, change_minor, reference)
          VALUES ($1, $2, $3, $4, $5, $6)`, [saleId, payment.method, payment.amountMinor, tendered, change, payment.reference ?? null]);
      }
      if (confirmedIntent) {
        await client.query("UPDATE payment_intents SET sale_id = $2, updated_at = now() WHERE id = $1", [confirmedIntent.id, saleId]);
        await client.query("UPDATE payment_reservations SET released_at = now() WHERE payment_intent_id = $1 AND released_at IS NULL", [confirmedIntent.id]);
        await client.query("INSERT INTO payment_audit_log(payment_intent_id, actor_user_id, action, metadata) VALUES ($1, $2, 'PAYMENT_SALE_POSTED', $3::jsonb)", [confirmedIntent.id, auth.userId, JSON.stringify({ saleId, invoiceNo })]);
      }
      if (creditMinor > 0 && body.customerId) {
        await client.query("INSERT INTO customer_ledger(customer_id, type, amount_minor, sale_id, reference_id, note, actor_user_id) VALUES ($1, 'SALE_CREDIT', $2, $3, $3, $4, $5)", [body.customerId, creditMinor, saleId, invoiceNo, auth.userId]);
      }
      // The receipt request is committed with the sale.  A retry with the same
      // idempotency key cannot create a second paper receipt.
      if (body.printOnPrimary) {
        await client.query(`
          INSERT INTO mobile_sale_receipt_print_jobs(sale_id, requested_by_user_id)
          VALUES ($1, $2)
          ON CONFLICT (sale_id) DO NOTHING
        `, [saleId, auth.userId]);
      }
      await client.query("UPDATE quotes SET consumed_at = now() WHERE id = $1", [quote.id]);
      await audit(client, auth, "SALE_POSTED", "sale", saleId, { invoiceNo, totalMinor: quote.total_minor, costMinor: totalCostMinor, idempotencyKey: keyHeader });
      const response = {
        saleId, invoiceNo, postedAt: sale.rows[0]!.posted_at.toISOString(), subtotalMinor: quote.subtotal_minor,
        discountMinor: quote.discount_minor, totalMinor: quote.total_minor, paidMinor: paymentTotal,
        changeMinor: totalChange, lines: quote.lines_json,
      };
      await client.query(`UPDATE idempotency_requests SET status = 'COMPLETED', response_status = 201,
        response_body = $3::jsonb, completed_at = now() WHERE user_id = $1 AND key = $2`, [auth.userId, keyHeader, JSON.stringify(response)]);
      return { status: 201, body: response, replay: false };
    });
    reply.header("Idempotent-Replay", result.replay ? "true" : "false");
    return reply.status(result.status).send(result.body);
  });

  app.get<{ Params: { requestId: string } }>("/v1/operations/:requestId", async (request) => {
    const auth = requireAuth(request);
    const result = await db.query<IdempotencyRow>("SELECT payload_hash, status, response_status, response_body FROM idempotency_requests WHERE user_id = $1 AND key = $2", [auth.userId, request.params.requestId]);
    if (!result.rows[0]) return { status: "NOT_FOUND" };
    if (result.rows[0].status === "PROCESSING") return { status: "PENDING" };
    return { status: "POSTED", responseStatus: result.rows[0].response_status, response: result.rows[0].response_body };
  });

  app.get<{ Params: { id: string } }>("/v1/sales/:id", async (request) => {
    const auth = requireAuth(request);
    const sale = await db.query(`
      SELECT s.id, s.invoice_no, s.subtotal_minor, s.discount_minor, s.total_minor, s.posted_at,
             jsonb_agg(jsonb_build_object('id', sl.id, 'nameAr', sl.name_snapshot, 'unitKind', sl.unit_kind_snapshot, 'saleUnit', sl.sale_unit_snapshot, 'packageSize', sl.sale_package_size_snapshot,
               'qtyMilli', sl.qty_milli, 'unitPriceMinor', sl.unit_price_minor, 'grossMinor', sl.gross_minor,
               'discountMinor', sl.discount_minor, 'netMinor', sl.net_minor) ORDER BY sl.id) AS lines
      FROM sales s JOIN sale_lines sl ON sl.sale_id = s.id
      JOIN terminals t ON t.branch_id = s.branch_id
      WHERE s.id = $1 AND t.id = $2 GROUP BY s.id
    `, [request.params.id, auth.terminalId]);
    if (!sale.rows[0]) throw new ApiError(404, "SALE_NOT_FOUND", "الفاتورة غير موجودة");
    return sale.rows[0];
  });

  app.post<{ Params: { id: string } }>("/v1/sales/:id/reprint", async (request) => {
    const auth = requirePermission(request, "SALE_POST");
    return transaction(db, async (client) => {
      const sale = await client.query<{
        id: string; invoice_no: string; posted_at: Date; subtotal_minor: number; discount_minor: number; total_minor: number;
        paid_minor: number; change_minor: number;
      }>(`
        SELECT s.id, s.invoice_no, s.posted_at, s.subtotal_minor, s.discount_minor, s.total_minor,
          COALESCE((SELECT sum(amount_minor) FROM payments p WHERE p.sale_id = s.id), 0)::bigint AS paid_minor,
          COALESCE((SELECT sum(change_minor) FROM payments p WHERE p.sale_id = s.id), 0)::bigint AS change_minor
        FROM sales s JOIN terminals t ON t.branch_id = s.branch_id
        WHERE s.id = $1 AND t.id = $2 FOR SHARE
      `, [request.params.id, auth.terminalId]);
      if (!sale.rows[0]) throw new ApiError(404, "SALE_NOT_FOUND", "الفاتورة غير موجودة");
      // Older sales predate package/carton support, so PostgreSQL correctly
      // returns NULL for their optional package fields.  The desktop IPC
      // contract uses optional fields (not nullable fields); normalize those
      // legacy snapshots before a receipt is sent to the printer.
      const lines = await client.query<QuoteLine & { saleUnit: QuoteLine["saleUnit"] | null; packageSize: number | null }>(`
        SELECT product_id AS "productId", name_snapshot AS "nameAr", unit_kind_snapshot AS "unitKind", sale_unit_snapshot AS "saleUnit", sale_package_size_snapshot AS "packageSize", qty_milli AS "qtyMilli",
          unit_price_minor AS "unitPriceMinor", gross_minor AS "grossMinor", discount_minor AS "discountMinor",
          net_minor AS "netMinor", 0 AS "stockVersion", id AS "lineId"
        FROM sale_lines WHERE sale_id = $1 ORDER BY id
      `, [sale.rows[0].id]);
      const reprints = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM audit_logs WHERE action = 'RECEIPT_REPRINTED' AND entity_type = 'sale' AND entity_id = $1", [sale.rows[0].id]);
      const count = reprints.rows[0]!.count + 1;
      await audit(client, auth, "RECEIPT_REPRINTED", "sale", sale.rows[0].id, { invoiceNo: sale.rows[0].invoice_no, reprintCount: count });
      const row = sale.rows[0];
      return { saleId: row.id, invoiceNo: row.invoice_no, postedAt: row.posted_at.toISOString(), subtotalMinor: row.subtotal_minor,
        discountMinor: row.discount_minor, totalMinor: row.total_minor, paidMinor: row.paid_minor, changeMinor: row.change_minor,
        lines: lines.rows.map(({ lineId: _lineId, saleUnit, packageSize, ...line }) => ({
          ...line,
          ...(saleUnit ? { saleUnit } : {}),
          ...(packageSize !== null && packageSize !== undefined ? { packageSize: Number(packageSize) } : {}),
        })), reprintCount: count };
    });
  });

  app.get("/v1/sales/lookup", async (request) => {
    const auth = requireAuth(request);
    const invoiceNo = String((request.query as Record<string, unknown>).invoiceNo ?? "").trim();
    if (!invoiceNo) throw new ApiError(400, "INVOICE_REQUIRED", "رقم الفاتورة مطلوب");
    const sale = await db.query(`
      SELECT s.id AS sale_id, s.invoice_no, s.subtotal_minor, s.discount_minor, s.total_minor, s.posted_at,
             jsonb_agg(jsonb_build_object('id', sl.id, 'productId', sl.product_id,
               'barcodes', (SELECT coalesce(jsonb_agg(pb.barcode ORDER BY pb.barcode), '[]'::jsonb) FROM product_barcodes pb WHERE pb.product_id = sl.product_id),
               'nameAr', sl.name_snapshot, 'unitKind', sl.unit_kind_snapshot, 'saleUnit', sl.sale_unit_snapshot, 'packageSize', sl.sale_package_size_snapshot,
               'qtyMilli', sl.qty_milli, 'unitPriceMinor', sl.unit_price_minor, 'grossMinor', sl.gross_minor,
               'discountMinor', sl.discount_minor, 'netMinor', sl.net_minor,
               'returnedQtyMilli', sl.returned_qty_milli) ORDER BY sl.id) AS lines
      FROM sales s JOIN sale_lines sl ON sl.sale_id = s.id
      JOIN terminals t ON t.branch_id = s.branch_id
      WHERE s.invoice_no = $1 AND t.id = $2 GROUP BY s.id
    `, [invoiceNo, auth.terminalId]);
    if (!sale.rows[0]) throw new ApiError(404, "SALE_NOT_FOUND", "الفاتورة غير موجودة");
    return sale.rows[0];
  });
}
