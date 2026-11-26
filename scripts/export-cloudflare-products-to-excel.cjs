#!/usr/bin/env node

/**
 * Read-only export of the newest verified Nabta product snapshot in Cloudflare R2.
 * The Wrangler OAuth token is read from the local Wrangler profile unless an API
 * token is supplied through CLOUDFLARE_API_TOKEN. Tokens are never logged or saved.
 */
const fs = require("node:fs/promises");
const path = require("node:path");
const ExcelJS = require("../apps/desktop/node_modules/exceljs");

const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID ?? "0a35804843a5a6e5469e17a7d601be69";
const BUCKET = "nabta-pos-backups";
const workspaceRoot = path.resolve(__dirname, "..");
const exportDate = new Date().toISOString().slice(0, 10);
const outputPath = path.join(workspaceRoot, "exports", `Nabta-Products-Cloudflare-${exportDate}.xlsx`);

function safeCellValue(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return value;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const protectedText = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return protectedText.length > 32767 ? `${protectedText.slice(0, 32764)}...` : protectedText;
}

async function readCloudflareToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  const appData = process.env.APPDATA;
  if (!appData) throw new Error("تعذر العثور على إعدادات Cloudflare المحلية.");
  const configPath = path.join(appData, "xdg.config", ".wrangler", "config", "default.toml");
  const config = await fs.readFile(configPath, "utf8");
  const match = /^\s*oauth_token\s*=\s*"([^"]+)"/m.exec(config);
  if (!match) throw new Error("لا يوجد رمز Cloudflare صالح في إعدادات Wrangler.");
  return match[1];
}

function apiBase() {
  return `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/r2/buckets/${BUCKET}/objects`;
}

async function r2Fetch(token, url) {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`فشل طلب Cloudflare (${response.status}).`);
  return response;
}

async function listR2Objects(token, prefix) {
  const objects = [];
  let cursor = "";
  do {
    const query = new URLSearchParams({ prefix, per_page: "1000" });
    if (cursor) query.set("cursor", cursor);
    const payload = await (await r2Fetch(token, `${apiBase()}?${query}`)).json();
    if (!payload.success || !Array.isArray(payload.result)) throw new Error("تعذر قراءة قائمة أرشيف Cloudflare.");
    objects.push(...payload.result);
    cursor = payload.result_info?.is_truncated ? String(payload.result_info.cursor ?? "") : "";
  } while (cursor);
  return objects;
}

async function getR2Json(token, key) {
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  return (await (await r2Fetch(token, `${apiBase()}/${encodedKey}`)).json());
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

function expectedRows(manifest, table) {
  return Number(manifest.tables?.find((item) => item?.name === table)?.rowCount ?? 0);
}

function addTableSheet(workbook, name, columns, rows) {
  const sheet = workbook.addWorksheet(name, { views: [{ rightToLeft: true, state: "frozen", ySplit: 1 }] });
  sheet.addRow(columns.map((column) => column.title));
  for (const row of rows) sheet.addRow(columns.map((column) => safeCellValue(column.value(row))));
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF087F5B" } };
  header.alignment = { horizontal: "center", vertical: "center", wrapText: true };
  header.height = 28;
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, rows.length + 1), column: columns.length } };
  columns.forEach((column, columnIndex) => {
    const values = rows.slice(0, 400).map((row) => String(safeCellValue(column.value(row))).length);
    sheet.getColumn(columnIndex + 1).width = Math.min(46, Math.max(12, column.title.length + 2, ...values.map((value) => Math.min(value + 2, 46))));
  });
  return sheet;
}

function priceInEgp(value) {
  const piastres = Number(value);
  return Number.isFinite(piastres) ? piastres / 100 : "";
}

async function main() {
  const token = await readCloudflareToken();
  const allObjects = await listR2Objects(token, "stores/");
  const manifestKeys = allObjects.map((item) => item.key).filter((key) => typeof key === "string" && key.endsWith("/manifest.json"));
  if (manifestKeys.length === 0) throw new Error("لا توجد نسخة منتجات مؤرشفة في Cloudflare R2.");

  const archivedSnapshots = await mapWithConcurrency(manifestKeys, 4, async (key) => ({ key, value: await getR2Json(token, key) }));
  const snapshot = archivedSnapshots
    .filter((item) => item.value?.manifest?.migrationId && item.value?.manifest?.format === "NABTA_CLOUD_MIGRATION_V1")
    .sort((left, right) => Date.parse(String(right.value.archivedAt ?? "")) - Date.parse(String(left.value.archivedAt ?? "")))[0];
  if (!snapshot) throw new Error("لم يتم العثور على نسخة Cloudflare سليمة للأصناف.");

  const manifest = snapshot.value.manifest;
  const prefix = snapshot.key.slice(0, -"manifest.json".length);
  const chunkObjects = (await listR2Objects(token, `${prefix}chunks/`))
    .map((item) => item.key)
    .filter((key) => typeof key === "string" && key.endsWith(".json"))
    .sort();
  if (chunkObjects.length !== Number(manifest.chunkCount)) throw new Error("أرشيف Cloudflare غير مكتمل: عدد دفعات النسخة لا يطابق الفهرس.");

  const chunks = await mapWithConcurrency(chunkObjects, 8, (key) => getR2Json(token, key));
  const rowsByTable = new Map();
  for (const chunk of chunks) {
    // The verified R2 archive stores the records array itself. Its migration
    // identifier and integrity hash are retained in the signed manifest.
    if (!Array.isArray(chunk)) throw new Error("تم رفض دفعة سحابية غير متطابقة.");
    for (const entry of chunk) {
      if (!entry || typeof entry.table !== "string" || !entry.record || typeof entry.record !== "object") continue;
      const rows = rowsByTable.get(entry.table) ?? [];
      rows.push(entry.record);
      rowsByTable.set(entry.table, rows);
    }
  }

  const products = rowsByTable.get("products") ?? [];
  const barcodes = rowsByTable.get("product_barcodes") ?? [];
  const stockBalances = rowsByTable.get("stock_balances") ?? [];
  if (products.length !== expectedRows(manifest, "products")) throw new Error("فشل التحقق: عدد الأصناف المستخرج لا يطابق فهرس النسخة السحابية.");
  if (barcodes.length !== expectedRows(manifest, "product_barcodes")) throw new Error("فشل التحقق: عدد الباركود لا يطابق فهرس النسخة السحابية.");
  if (stockBalances.length !== expectedRows(manifest, "stock_balances")) throw new Error("فشل التحقق: عدد الأرصدة لا يطابق فهرس النسخة السحابية.");

  const barcodesByProduct = new Map();
  for (const row of barcodes) {
    const productId = String(row.product_id ?? "");
    const values = barcodesByProduct.get(productId) ?? [];
    if (row.barcode !== null && row.barcode !== undefined) values.push(String(row.barcode));
    barcodesByProduct.set(productId, values);
  }
  const stockByProduct = new Map();
  for (const row of stockBalances) {
    const productId = String(row.product_id ?? "");
    stockByProduct.set(productId, (stockByProduct.get(productId) ?? 0) + (Number(row.qty_milli) || 0));
  }

  const knownProductFields = ["id", "name_ar", "name_en", "category", "description", "unit_kind", "price_minor", "wholesale_price_minor", "purchase_pack_size", "reorder_level_milli", "active", "image_url", "created_at", "updated_at"];
  const extraProductFields = [...new Set(products.flatMap((row) => Object.keys(row)))].filter((field) => !knownProductFields.includes(field)).sort();
  const titleByField = {
    id: "معرّف الصنف", name_ar: "اسم الصنف", name_en: "الاسم بالإنجليزية", category: "الفئة", description: "الوصف", unit_kind: "نوع البيع",
    price_minor: "سعر البيع (قرش)", wholesale_price_minor: "سعر الجملة (قرش)", purchase_pack_size: "حجم العبوة", reorder_level_milli: "حد إعادة الطلب (بالألف)",
    active: "نشط", image_url: "رابط الصورة", created_at: "تاريخ الإنشاء", updated_at: "آخر تحديث"
  };
  const productColumns = [
    { title: "سعر البيع (ج.م)", value: (row) => priceInEgp(row.price_minor) },
    { title: "سعر الجملة (ج.م)", value: (row) => priceInEgp(row.wholesale_price_minor) },
    { title: "إجمالي الرصيد (بالألف)", value: (row) => stockByProduct.get(String(row.id ?? "")) ?? 0 },
    { title: "الباركود", value: (row) => (barcodesByProduct.get(String(row.id ?? "")) ?? []).join("، ") },
    ...knownProductFields.filter((field) => products.some((row) => field in row)).map((field) => ({ title: titleByField[field] ?? field, value: (row) => row[field] })),
    ...extraProductFields.map((field) => ({ title: field, value: (row) => row[field] }))
  ];
  const barcodeColumns = ["barcode", "product_id", "is_primary", "created_at", "updated_at"]
    .filter((field) => barcodes.some((row) => field in row))
    .map((field) => ({ title: ({ barcode: "الباركود", product_id: "معرّف الصنف", is_primary: "الباركود الأساسي", created_at: "تاريخ الإنشاء", updated_at: "آخر تحديث" })[field] ?? field, value: (row) => row[field] }));
  const stockColumns = ["warehouse_id", "product_id", "qty_milli", "version", "created_at", "updated_at"]
    .filter((field) => stockBalances.some((row) => field in row))
    .map((field) => ({ title: ({ warehouse_id: "معرّف المخزن", product_id: "معرّف الصنف", qty_milli: "الرصيد (بالألف)", version: "الإصدار", created_at: "تاريخ الإنشاء", updated_at: "آخر تحديث" })[field] ?? field, value: (row) => row[field] }));
  const categories = [...products.reduce((map, row) => {
    const category = String(row.category ?? "غير مصنف").trim() || "غير مصنف";
    const current = map.get(category) ?? { category, count: 0, active: 0 };
    current.count += 1;
    if (row.active !== false) current.active += 1;
    map.set(category, current);
    return map;
  }, new Map()).values()].sort((left, right) => right.count - left.count || left.category.localeCompare(right.category, "ar"));

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Nabta POS";
  workbook.created = new Date();
  workbook.modified = new Date();
  const index = workbook.addWorksheet("الفهرس", { views: [{ rightToLeft: true, state: "frozen", ySplit: 1 }] });
  index.addRow(["كتالوج أصناف نبته — تصدير من Cloudflare R2"]);
  index.mergeCells("A1:D1");
  index.getCell("A1").font = { bold: true, size: 16, color: { argb: "FFFFFFFF" } };
  index.getCell("A1").alignment = { horizontal: "center" };
  index.getCell("A1").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF087F5B" } };
  index.getRow(1).height = 30;
  index.addRows([
    ["تاريخ الأرشفة", String(snapshot.value.archivedAt ?? "")],
    ["معرّف النسخة", String(manifest.migrationId)],
    ["المصدر", "Cloudflare R2 / nabta-pos-backups"],
    ["التحقق", "تمت مطابقة أعداد الأصناف والباركود والأرصدة مع فهرس النسخة السحابية."],
    [],
    ["الورقة", "الوصف", "عدد السجلات", "ملاحظة"],
    ["الأصناف", "الكتالوج الكامل للأصناف والأسعار والباركود والرصيد المجمع", products.length, "سعر الجنيه محسوب من القرش دون تعديل المصدر"],
    ["الباركود", "كل باركود مرتبط بالصنف", barcodes.length, ""],
    ["أرصدة المخزون", "الأرصدة حسب المخزن", stockBalances.length, "الوحدة كمية بالألف"],
    ["الفئات", "ملخص أعداد الأصناف حسب الفئة", categories.length, ""]
  ]);
  index.getRow(7).font = { bold: true, color: { argb: "FFFFFFFF" } };
  index.getRow(7).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF087F5B" } };
  [20, 56, 16, 48].forEach((width, indexColumn) => { index.getColumn(indexColumn + 1).width = width; });
  index.getCell("B5").alignment = { wrapText: true };

  addTableSheet(workbook, "الأصناف", productColumns, products);
  addTableSheet(workbook, "الباركود", barcodeColumns, barcodes);
  addTableSheet(workbook, "أرصدة المخزون", stockColumns, stockBalances);
  addTableSheet(workbook, "الفئات", [
    { title: "الفئة", value: (row) => row.category },
    { title: "إجمالي الأصناف", value: (row) => row.count },
    { title: "الأصناف النشطة", value: (row) => row.active }
  ], categories);

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await workbook.xlsx.writeFile(outputPath);
  console.log(`PRODUCT_COUNT=${products.length}`);
  console.log(`BARCODE_COUNT=${barcodes.length}`);
  console.log(`STOCK_BALANCE_COUNT=${stockBalances.length}`);
  console.log(`EXPORTED_FILE=${outputPath}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
