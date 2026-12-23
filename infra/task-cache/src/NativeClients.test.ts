import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NativeClients from "./NativeClients.ts";

const tokenDigest = "210eb3d2c67a7207923e1999751300a87a2dd22839b258b80c3d805a6fe64984";
const auth = (name: string) => ({
  authorization: `Basic ${btoa(`${name}:fixture-token-012345678901234567890123456789`)}`,
});
const key = `ios/development/${"a".repeat(40)}`;
const base = `https://cache.example${NativeClients.routePrefix}${key}`;

function memoryBucket() {
  const objects = new Map<string, { bytes: ArrayBuffer; customMetadata: Record<string, string> }>();
  const uploads = new Map<
    string,
    { key: string; customMetadata: Record<string, string>; parts: Map<number, ArrayBuffer> }
  >();
  const resume = (objectKey: string, uploadId: string) => ({
    uploadPart: async (partNumber: number, body: ReadableStream) => {
      uploads.get(uploadId)!.parts.set(partNumber, await new Response(body).arrayBuffer());
      return { partNumber, etag: `etag-${partNumber}` };
    },
    complete: async (parts: ReadonlyArray<{ partNumber: number }>) => {
      const upload = uploads.get(uploadId)!;
      const chunks = parts.map(({ partNumber }) => upload.parts.get(partNumber)!);
      const bytes = await new Blob(chunks).arrayBuffer();
      objects.set(objectKey, { bytes, customMetadata: upload.customMetadata });
      uploads.delete(uploadId);
      return { size: bytes.byteLength };
    },
    abort: async () => void uploads.delete(uploadId),
  });
  return {
    head: async (objectKey: string) => (objects.has(objectKey) ? {} : null),
    get: async (objectKey: string) => {
      const object = objects.get(objectKey);
      return object
        ? {
            size: object.bytes.byteLength,
            body: new Blob([object.bytes]).stream(),
            customMetadata: object.customMetadata,
          }
        : null;
    },
    createMultipartUpload: async (
      objectKey: string,
      options: { customMetadata: Record<string, string> },
    ) => {
      const uploadId = `upload/${uploads.size}+`;
      uploads.set(uploadId, {
        key: objectKey,
        customMetadata: options.customMetadata,
        parts: new Map(),
      });
      return { uploadId };
    },
    resumeMultipartUpload: resume,
    uploads,
  };
}

function memoryStorage(capacity = 1) {
  const reserved = new Set<string>();
  const stored = new Map<string, number>();
  return {
    reserved,
    stored,
    reserve: async (key: string) => {
      if (!reserved.has(key) && reserved.size >= capacity) return false;
      reserved.add(key);
      return true;
    },
    complete: async (key: string, bytes: number) => {
      reserved.delete(key);
      stored.set(key, bytes);
    },
    release: async (key: string) => void reserved.delete(key),
  };
}

const request = (path: string, init: RequestInit & { name: string }) =>
  Effect.gen(function* () {
    const native = yield* NativeClients.NativeClients;
    return yield* native.handle(
      new Request(`${base}${path}`, {
        ...init,
        headers: { ...auth(init.name), ...init.headers },
      }),
    );
  });

it.effect("serves a writer's multipart upload to readers with its digest", () => {
  const bucket = memoryBucket();
  const bindings = {
    CLIENTS: bucket,
    credentials: {
      get: async (key: string) =>
        key === "writer/morgan" || key === "reader/ci-reader" ? tokenDigest : null,
    },
    readLimit: { limit: async () => ({ success: true }) },
    storeLimit: { limit: async () => ({ success: true }) },
    storage: memoryStorage(),
  } as unknown as NativeClients.Bindings["Service"] & {
    storage: ReturnType<typeof memoryStorage>;
  };
  const digest = "d".repeat(64);
  return Effect.gen(function* () {
    const denied = yield* request("/uploads", {
      name: "ci-reader",
      method: "POST",
      headers: { "x-xcode-digest": digest },
    });
    expect(denied.status).toBe(403);

    const created = yield* request("/uploads", {
      name: "morgan",
      method: "POST",
      headers: { "x-xcode-digest": digest, "x-xcode-build-ms": "540000" },
    });
    const { uploadId } = (yield* Effect.promise(() => created.json())) as { uploadId: string };
    const parts = [];
    for (const [index, chunk] of ["native ", "client"].entries()) {
      const response = yield* request(`/uploads/${encodeURIComponent(uploadId)}/${index + 1}`, {
        name: "morgan",
        method: "PUT",
        body: chunk,
        headers: { "content-length": String(chunk.length) },
      });
      const { etag } = (yield* Effect.promise(() => response.json())) as { etag: string };
      parts.push({ partNumber: index + 1, etag });
    }
    const completed = yield* request(`/uploads/${encodeURIComponent(uploadId)}/complete`, {
      name: "morgan",
      method: "POST",
      body: JSON.stringify({ parts }),
      headers: { "content-length": String(JSON.stringify({ parts }).length) },
    });
    expect(completed.status).toBe(204);

    const download = yield* request("", { name: "ci-reader", method: "GET" });
    expect(download.status).toBe(200);
    expect(download.headers.get("x-xcode-digest")).toBe(digest);
    expect(download.headers.get("x-xcode-build-ms")).toBe("540000");
    expect(download.headers.get("content-disposition")).toMatch(/filename="[a-f0-9]+\.tgz"$/);
    expect(yield* Effect.promise(() => download.text())).toBe("native client");

    const again = yield* request("/uploads", {
      name: "morgan",
      method: "POST",
      headers: { "x-xcode-digest": digest },
    });
    expect(yield* Effect.promise(() => again.json())).toEqual({ exists: true });
    expect(bucket.uploads.size).toBe(0);
    expect(bindings.storage.stored.get(key)).toBe("native client".length);
  }).pipe(
    Effect.provide(
      NativeClients.layer.pipe(Layer.provide(Layer.succeed(NativeClients.Bindings, bindings))),
    ),
  );
});

it.effect("refuses uploads past the storage budget or the largest allowed client", () => {
  const storage = memoryStorage(1);
  const bindings = {
    CLIENTS: memoryBucket(),
    credentials: {
      get: async (key: string) => (key === "writer/morgan" ? tokenDigest : null),
    },
    readLimit: { limit: async () => ({ success: true }) },
    storeLimit: { limit: async () => ({ success: true }) },
    storage,
  } as unknown as NativeClients.Bindings["Service"];
  const headers = { "x-xcode-digest": "d".repeat(64) };
  return Effect.gen(function* () {
    storage.reserved.add("another-client");
    const refused = yield* request("/uploads", { name: "morgan", method: "POST", headers });
    expect(refused.status).toBe(507);
    expect(yield* Effect.promise(() => refused.json())).toEqual({ error: "storage_budget" });

    storage.reserved.clear();
    const created = yield* request("/uploads", { name: "morgan", method: "POST", headers });
    const { uploadId } = (yield* Effect.promise(() => created.json())) as { uploadId: string };
    const path = `/uploads/${encodeURIComponent(uploadId)}`;
    const extraPart = yield* request(`${path}/17`, {
      name: "morgan",
      method: "PUT",
      body: "x",
      headers: { "content-length": "1" },
    });
    expect(extraPart.status).toBe(413);
    const oversized = yield* request(`${path}/1`, {
      name: "morgan",
      method: "PUT",
      body: "x",
      headers: { "content-length": String(64 * 1024 * 1024 + 1) },
    });
    expect(oversized.status).toBe(413);

    const aborted = yield* request(path, { name: "morgan", method: "DELETE" });
    expect(aborted.status).toBe(204);
    expect(storage.reserved.size).toBe(0);
  }).pipe(
    Effect.provide(
      NativeClients.layer.pipe(Layer.provide(Layer.succeed(NativeClients.Bindings, bindings))),
    ),
  );
});
