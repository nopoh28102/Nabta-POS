import type { DbClient } from "./db.js";
import { ApiError } from "./errors.js";
import { canonicalJson, sha256 } from "./security.js";

/** Reads an optional `Idempotency-Key` header; rejects a malformed one. */
export function optionalIdempotencyKey(header: unknown): string | null {
  if (header === undefined) return null;
  if (typeof header !== "string" || !/^[0-9a-f-]{36}$/i.test(header)) {
    throw new ApiError(400, "IDEMPOTENCY_KEY_INVALID", "مفتاح العملية غير صالح");
  }
  return header;
}

/**
 * Runs a posting exactly once per (user, key) inside the caller's transaction.
 * A retry with the same key and payload returns the first response instead of
 * posting again; the same key with different data is refused. Without a key
 * the work simply runs (older clients keep working).
 */
export async function runIdempotent<T>(
  client: DbClient,
  userId: string,
  key: string | null,
  payload: unknown,
  work: () => Promise<T>,
): Promise<T> {
  if (!key) return work();
  const payloadHash = sha256(canonicalJson(payload));
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${userId}:${key}`]);
  const prior = await client.query<{ payload_hash: string; status: string; response_body: unknown }>(
    "SELECT payload_hash, status, response_body FROM idempotency_requests WHERE user_id = $1 AND key = $2 FOR UPDATE",
    [userId, key],
  );
  if (prior.rows[0]) {
    if (prior.rows[0].payload_hash !== payloadHash) throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "استُخدم مفتاح العملية نفسه مع بيانات مختلفة");
    if (prior.rows[0].status === "COMPLETED") return prior.rows[0].response_body as T;
  } else {
    await client.query("INSERT INTO idempotency_requests(user_id, key, payload_hash) VALUES ($1, $2, $3)", [userId, key, payloadHash]);
  }
  const result = await work();
  await client.query(
    "UPDATE idempotency_requests SET status = 'COMPLETED', response_status = 201, response_body = $3::jsonb, completed_at = now() WHERE user_id = $1 AND key = $2",
    [userId, key, JSON.stringify(result)],
  );
  return result;
}
