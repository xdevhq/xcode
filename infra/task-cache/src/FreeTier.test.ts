// oxlint-disable effecttsgo/node-builtin-import -- real SQLite runs the budget's D1 statements.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import type * as Cloudflare from "@cloudflare/workers-types";
import { expect, it } from "@effect/vitest";
import * as FreeTier from "./FreeTier.ts";

const database = () => {
  const sqlite = new NodeSqlite.DatabaseSync(":memory:");
  sqlite.exec(
    NodeFS.readFileSync(
      new URL("../migrations/savings/0004_free_tier.sql", import.meta.url),
      "utf8",
    ),
  );
  const statement = (sql: string, args: Array<string | number> = []) => ({
    bind: (...bound: Array<string | number>) => statement(sql, bound),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
  });
  const db = { prepare: (sql: string) => statement(sql) } as unknown as Cloudflare.D1Database;
  return { sqlite, db };
};

it("counts billed R2 calls, including multipart uploads, and skips free ones", async () => {
  const upload = {
    uploadPart: async () => ({}),
    complete: async () => ({}),
    abort: async () => {},
  };
  const bucket = {
    get: async () => null,
    head: async () => null,
    put: async () => ({}),
    list: async () => ({ objects: [] }),
    delete: async () => {},
    createMultipartUpload: async () => upload,
    resumeMultipartUpload: () => upload,
  };
  const usage = FreeTier.emptyUsage();
  const counted = FreeTier.countBucket(bucket, usage);
  await counted.get();
  await counted.head();
  await counted.put();
  await counted.list();
  await counted.delete();
  const created = await counted.createMultipartUpload();
  await created.uploadPart();
  const resumed = counted.resumeMultipartUpload();
  await resumed.uploadPart();
  await resumed.complete();
  await resumed.abort();
  expect(usage).toEqual({ classA: 6, classB: 2 });
});

it("refuses writes, then reads, once this month's operations reach the budget", async () => {
  const { sqlite, db } = database();
  expect(await FreeTier.refusal(db)).toBeUndefined();
  await FreeTier.record(db, { classA: 10, classB: 20 });
  await FreeTier.record(db, { classA: 1, classB: 2 });
  expect(sqlite.prepare("SELECT class_a, class_b FROM r2_usage").get()).toEqual({
    class_a: 11,
    class_b: 22,
  });
  expect(await FreeTier.refusal(db)).toBeUndefined();
  await FreeTier.record(db, { classA: FreeTier.classABudget, classB: 0 });
  expect(await FreeTier.refusal(db)).toBe("writes");
  await FreeTier.record(db, { classA: 0, classB: FreeTier.classBBudget });
  expect(await FreeTier.refusal(db)).toBe("reads");
});

it("reserves native client space until the bucket budget is spent", async () => {
  const { sqlite, db } = database();
  const storage = FreeTier.nativeStorage(db);
  const slots = FreeTier.nativeByteLimit / (FreeTier.nativePartBytes * FreeTier.nativeMaxParts);
  for (let slot = 0; slot < slots; slot++)
    expect(await storage.reserve(`client-${slot}`)).toBe(true);
  expect(await storage.reserve("one-too-many")).toBe(false);
  // Re-reserving a key replaces its own reservation rather than adding to it.
  expect(await storage.reserve("client-0")).toBe(true);

  await storage.complete("client-0", 1024);
  expect(await storage.reserve("fits-now")).toBe(false);
  await storage.release("client-1");
  expect(await storage.reserve("fits-now")).toBe(true);

  // Expired reservations and clients past the bucket's lifecycle stop counting.
  sqlite.exec("UPDATE native_storage SET stored_at = stored_at - 32 * 86400");
  expect(await storage.reserve("after-expiry")).toBe(true);
});
