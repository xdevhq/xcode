import type * as Cloudflare from "@cloudflare/workers-types";

// R2 bills past its free tier: 10 GB-month storage, 1M Class A and 10M Class B operations a month.
// Workers and D1 on the free plan refuse work instead of billing, so only R2 needs a budget.
// The caps leave headroom for operations by requests already in flight when a cap is reached.
export const classABudget = 900_000;
export const classBBudget = 9_000_000;
export const nativeByteLimit = 3 * 1024 ** 3;
export const nativePartBytes = 64 * 1024 * 1024;
export const nativeMaxParts = 16;

export interface Usage {
  classA: number;
  classB: number;
}

export const emptyUsage = (): Usage => ({ classA: 0, classB: 0 });

// DeleteObject and AbortMultipartUpload are free; everything else below is billed per call.
const classA = new Set(["put", "list", "createMultipartUpload"]);
const classB = new Set(["get", "head"]);
const uploadClassA = new Set(["uploadPart", "complete"]);

const countMethods = <T extends object>(
  target: T,
  usage: Usage,
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
  wrapResult: (name: string, result: unknown) => unknown,
): T =>
  new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== "function" || typeof property !== "string") return value;
      return (...args: Array<unknown>) => {
        if (a.has(property)) usage.classA++;
        if (b.has(property)) usage.classB++;
        const result: unknown = Reflect.apply(value, object, args);
        return result instanceof Promise
          ? result.then((resolved) => wrapResult(property, resolved))
          : wrapResult(property, result);
      };
    },
  });

const countUpload = <T extends object>(upload: T, usage: Usage): T =>
  countMethods(upload, usage, uploadClassA, new Set(), (_, result) => result);

/** Counts every billed R2 call made through the bucket into `usage`. */
export const countBucket = <T extends object>(bucket: T, usage: Usage): T =>
  countMethods(bucket, usage, classA, classB, (name, result) =>
    (name === "createMultipartUpload" || name === "resumeMultipartUpload") &&
    typeof result === "object" &&
    result !== null
      ? countUpload(result, usage)
      : result,
  );

const month = "strftime('%Y-%m', 'now')";

export type Refusal = "reads" | "writes" | undefined;

/** Which R2 work this calendar month's usage still allows. */
export const refusal = async (db: Cloudflare.D1Database): Promise<Refusal> => {
  const row = await db
    .prepare(`SELECT class_a, class_b FROM r2_usage WHERE month = ${month}`)
    .first<{ class_a: number; class_b: number }>();
  if (row === null) return undefined;
  if (row.class_b >= classBBudget) return "reads";
  if (row.class_a >= classABudget) return "writes";
  return undefined;
};

export const record = async (db: Cloudflare.D1Database, usage: Usage): Promise<void> => {
  if (usage.classA === 0 && usage.classB === 0) return;
  await db
    .prepare(
      `INSERT INTO r2_usage (month, class_a, class_b) VALUES (${month}, ?1, ?2)
      ON CONFLICT (month) DO UPDATE SET class_a = class_a + ?1, class_b = class_b + ?2`,
    )
    .bind(usage.classA, usage.classB)
    .run();
};

export interface NativeStorage {
  /** Reserves the largest allowed client for `key`; false when the bucket budget is spent. */
  readonly reserve: (key: string) => Promise<boolean>;
  readonly complete: (key: string, bytes: number) => Promise<void>;
  readonly release: (key: string) => Promise<void>;
}

// Stored clients count until the bucket's 30-day lifecycle can have removed them; a reservation
// counts until R2 aborts its abandoned multipart upload after a day.
const nativeUsed = `SELECT coalesce(sum(bytes), 0) FROM native_storage WHERE key != ?1 AND (
  (complete = 1 AND stored_at > unixepoch() - 31 * 86400) OR (complete = 0 AND stored_at > unixepoch() - 2 * 86400))`;

export const nativeStorage = (db: Cloudflare.D1Database): NativeStorage => ({
  reserve: async (key) => {
    const result = await db
      .prepare(
        `INSERT INTO native_storage (key, bytes, stored_at, complete)
        SELECT ?1, ?2, unixepoch(), 0 WHERE (${nativeUsed}) + ?2 <= ?3
        ON CONFLICT (key) DO UPDATE SET bytes = excluded.bytes, stored_at = excluded.stored_at, complete = 0`,
      )
      .bind(key, nativePartBytes * nativeMaxParts, nativeByteLimit)
      .run();
    return result.meta.changes === 1;
  },
  complete: async (key, bytes) => {
    await db
      .prepare(
        "UPDATE native_storage SET bytes = ?2, stored_at = unixepoch(), complete = 1 WHERE key = ?1",
      )
      .bind(key, bytes)
      .run();
  },
  release: async (key) => {
    await db.prepare("DELETE FROM native_storage WHERE key = ?1 AND complete = 0").bind(key).run();
  },
});
