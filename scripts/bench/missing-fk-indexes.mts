// Lists foreign keys whose referencing columns are not the leading columns of
// any index, on a disposable PGlite database built from all migrations.
//   pnpm exec tsx scripts/bench/missing-fk-indexes.mts
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createEmbeddedDatabase } from "../../apps/server/src/db.js";

const dir = await mkdtemp(resolve(tmpdir(), "nabta-fk-"));
const db = await createEmbeddedDatabase(dir);
try {
  for (const file of (await readdir("migrations")).filter((f) => f.endsWith(".sql")).sort()) await db.exec(await readFile(resolve("migrations", file), "utf8"));
  const rows = await db.query<{ table_name: string; columns: string; constraint_name: string }>(`
    SELECT c.conrelid::regclass::text AS table_name,
           string_agg(a.attname, ', ' ORDER BY k.ord) AS columns,
           c.conname AS constraint_name
    FROM pg_constraint c
    CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
    WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
      AND NOT EXISTS (
        SELECT 1 FROM pg_index i
        WHERE i.indrelid = c.conrelid
          AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey
          AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] <@ c.conkey
      )
    GROUP BY c.conrelid, c.conname
    ORDER BY 1, 2
  `);
  for (const row of rows.rows) console.log(`${row.table_name}(${row.columns})  -- ${row.constraint_name}`);
  console.log(`${rows.rows.length} unindexed foreign keys`);
} finally {
  await db.end();
  await rm(dir, { recursive: true, force: true });
}
