#!/usr/bin/env node

/**
 * Read-only export of Nabta's Cloudflare D1 data to a formatted Excel workbook.
 * Requires an authenticated Wrangler profile with D1 read access.
 */
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const path = require("node:path");
const fs = require("node:fs/promises");
// ExcelJS is a production dependency of the desktop application in this pnpm workspace.
const ExcelJS = require("../apps/desktop/node_modules/exceljs");

const execFileAsync = promisify(execFile);
const workspaceRoot = path.resolve(__dirname, "..");
const outputDirectory = path.join(workspaceRoot, "exports");
const outputPath = path.join(outputDirectory, `Nabta-Cloudflare-D1-${new Date().toISOString().slice(0, 10)}.xlsx`);

const databases = [
  {
    label: "إنتاج - حالة ماسنجر",
    name: "al-shaimaa-messenger-state",
    tables: [
      "bot_quality_daily", "conversation_controls", "human_handoffs", "messenger_inbox_alerts"
    ]
  },
  {
    label: "اختبار - بوت ماسنجر",
    name: "al-shaimaa-bot-v2-testing",
    tables: [
      "bot_control_audit", "bot_quality_daily", "bot_reply_drafts", "cart_items", "conversation_controls",
      "conversation_snapshots", "human_handoffs"
    ]
  }
];

function safeCellValue(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return value;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const safeText = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return safeText.length > 32767 ? `${safeText.slice(0, 32764)}...` : safeText;
}

async function queryD1(database, command) {
  const execution = process.platform === "win32"
    ? execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; npx wrangler d1 execute '${database}' --remote --command $env:NABTA_D1_EXPORT_SQL --json`], {
      cwd: workspaceRoot,
      env: { ...process.env, NABTA_D1_EXPORT_SQL: command },
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true
    })
    : execFileAsync("npx", ["wrangler", "d1", "execute", database, "--remote", "--command", command, "--json"], { cwd: workspaceRoot, maxBuffer: 64 * 1024 * 1024 });
  const { stdout } = await execution;
  const parsed = JSON.parse(stdout);
  const result = parsed.find((item) => item.success);
  if (!result) throw new Error(`لم تُرجع D1 استجابة ناجحة لقاعدة ${database}.`);
  return result.results ?? [];
}

function createDataSheet(workbook, title, rows) {
  const sheet = workbook.addWorksheet(title, { views: [{ rightToLeft: true, state: "frozen", ySplit: 1 }] });
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  if (columns.length === 0) {
    sheet.addRow(["لا توجد سجلات في هذا الجدول وقت التصدير."]);
    sheet.getRow(1).font = { bold: true, color: { argb: "FF475569" } };
    sheet.getColumn(1).width = 46;
    return { columns: 0, rows: 0 };
  }

  sheet.addRow(columns);
  for (const row of rows) sheet.addRow(columns.map((column) => safeCellValue(row[column])));
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF087F5B" } };
  header.alignment = { horizontal: "center", vertical: "center", wrapText: true };
  header.height = 28;
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, rows.length + 1), column: columns.length } };
  columns.forEach((column, index) => {
    const longestValue = Math.max(column.length, ...rows.map((row) => String(safeCellValue(row[column])).length));
    sheet.getColumn(index + 1).width = Math.min(42, Math.max(12, longestValue + 2));
  });
  return { columns: columns.length, rows: rows.length };
}

async function main() {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Nabta POS";
  workbook.created = new Date();
  workbook.modified = new Date();
  workbook.properties.date1904 = false;

  const index = workbook.addWorksheet("الفهرس", { views: [{ rightToLeft: true, state: "frozen", ySplit: 1 }] });
  index.addRow(["تصدير بيانات Cloudflare D1 - نبته"]);
  index.mergeCells("A1:F1");
  index.getCell("A1").font = { bold: true, size: 16, color: { argb: "FFFFFFFF" } };
  index.getCell("A1").alignment = { horizontal: "center", vertical: "middle" };
  index.getCell("A1").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF087F5B" } };
  index.getRow(1).height = 30;
  index.addRow(["تاريخ التصدير (UTC)", new Date().toISOString()]);
  index.addRow(["ملاحظة", "استخراج للقراءة فقط من الجداول التي احتوت سجلات وقت الفحص في قواعد Cloudflare D1. احفظ الملف في مكان آمن لأنه قد يحتوي بيانات تشغيلية."]);
  index.mergeCells("B3:F3");
  index.getCell("B3").alignment = { wrapText: true };
  index.addRow([]);
  index.addRow(["المصدر", "قاعدة D1", "الورقة", "الجدول", "عدد السجلات", "عدد الأعمدة"]);
  const indexHeaderRow = index.getRow(5);
  indexHeaderRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
  indexHeaderRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF087F5B" } };

  let sheetNumber = 1;
  for (const database of databases) {
    for (const table of database.tables) {
      const rows = await queryD1(database.name, `SELECT * FROM ${table} ORDER BY rowid`);
      const sheetName = `${sheetNumber}_${table}`.slice(0, 31);
      const summary = createDataSheet(workbook, sheetName, rows);
      index.addRow([database.label, database.name, sheetName, table, summary.rows, summary.columns]);
      sheetNumber += 1;
      console.log(`تم تصدير ${database.name}.${table}: ${summary.rows} سجل`);
    }
  }

  index.getColumn(1).width = 24;
  index.getColumn(2).width = 32;
  index.getColumn(3).width = 31;
  index.getColumn(4).width = 31;
  index.getColumn(5).width = 14;
  index.getColumn(6).width = 14;
  index.autoFilter = { from: { row: 5, column: 1 }, to: { row: index.rowCount, column: 6 } };

  await fs.mkdir(outputDirectory, { recursive: true });
  await workbook.xlsx.writeFile(outputPath);
  console.log(`EXPORTED_FILE=${outputPath}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
