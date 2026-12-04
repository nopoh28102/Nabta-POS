-- Read paths whose cost grows with sales history.  Without these, invoice
-- lists, shift cash totals, returns and reports scan whole tables per sale
-- (measured: invoice list ~2.7 s at 50k sales on PGlite).  Additive and
-- idempotent: no data is changed, and existing installs only build indexes.

-- Payments per sale: invoice list, receipt, shift expected-cash, reports.
CREATE INDEX IF NOT EXISTS payments_sale_idx ON payments (sale_id);

-- Newest-first invoice/receipt listings per branch / warehouse.
CREATE INDEX IF NOT EXISTS sales_branch_posted_idx ON sales (branch_id, posted_at DESC);
CREATE INDEX IF NOT EXISTS purchase_receipts_warehouse_posted_idx ON purchase_receipts (warehouse_id, posted_at DESC);

-- Returns: by original sale (return screen, invoice detail) and by shift
-- (cash drawer reconciliation), plus their lines and refund payments.
CREATE INDEX IF NOT EXISTS sale_returns_sale_idx ON sale_returns (sale_id);
CREATE INDEX IF NOT EXISTS sale_returns_shift_idx ON sale_returns (shift_id);
CREATE INDEX IF NOT EXISTS sale_return_lines_return_idx ON sale_return_lines (return_id);
CREATE INDEX IF NOT EXISTS sale_return_lines_sale_line_idx ON sale_return_lines (sale_line_id);
CREATE INDEX IF NOT EXISTS refund_payments_return_idx ON refund_payments (return_id);

-- Cash drawer movements per shift (expected cash on every shift summary).
CREATE INDEX IF NOT EXISTS cash_movements_shift_idx ON cash_movements (shift_id);

-- Product history checks (delete/merge guards, per-product reports).
CREATE INDEX IF NOT EXISTS sale_lines_product_idx ON sale_lines (product_id);

-- Date-range reports and today's POS metrics.  Queries keep their exact
-- Cairo-local date predicate and add a +/-1 day UTC range on posted_at so
-- these indexes can bound the scan (exact across DST and tzdata updates).
CREATE INDEX IF NOT EXISTS sales_posted_idx ON sales (posted_at);
CREATE INDEX IF NOT EXISTS sale_returns_posted_idx ON sale_returns (posted_at);
