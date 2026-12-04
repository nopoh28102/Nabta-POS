-- Lookup paths used by shift totals and purchase-invoice line counts.
CREATE INDEX IF NOT EXISTS shifts_terminal_opened_idx ON shifts (terminal_id, opened_at DESC);
CREATE INDEX IF NOT EXISTS sales_shift_idx ON sales (shift_id);
CREATE INDEX IF NOT EXISTS purchase_receipt_lines_receipt_idx ON purchase_receipt_lines (receipt_id);
