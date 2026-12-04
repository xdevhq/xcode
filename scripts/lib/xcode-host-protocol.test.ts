import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  decodeXcodeHostFrame,
  encodeXcodeHostFrame,
  XCODE_HOST_FRAME_OUTPUT,
  XcodeHostIncoming,
} from "@xcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { xcodeHostProtocolFiles } from "./xcode-host-protocol.ts";

const read = Effect.fn(function* (relative: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(
    path.join(import.meta.dirname, "../../native/xcode-host", relative),
  );
});
const decodeIncoming = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(XcodeHostIncoming)),
);

describe("xcode-host protocol", () => {
  it.effect("keeps the schema and fixtures the Rust tests read in step with the contracts", () =>
    Effect.gen(function* () {
      for (const [relative, contents] of Object.entries(xcodeHostProtocolFiles())) {
        expect(yield* read(relative), `${relative} is stale; run vp run generate:xcode-host`).toBe(
          contents,
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("decodes the monitor events Rust writes", () =>
    Effect.gen(function* () {
      const decoded = decodeIncoming(yield* read("tests/fixtures/monitor-events.json"));
      expect(decoded.map((event) => event.type)).toEqual([
        "hello",
        "snapshot",
        "processTable",
        "historyChunk",
        "memoryPressure",
        "error",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("frames output with its session and byte offset", () => {
    const data = new TextEncoder().encode("hi");
    const frame = encodeXcodeHostFrame({
      kind: XCODE_HOST_FRAME_OUTPUT,
      sessionId: 7,
      offset: 2 ** 40,
      data,
    });
    expect(Array.from(frame.subarray(0, 13))).toEqual([2, 0, 0, 0, 7, 0, 0, 1, 0, 0, 0, 0, 0]);
    expect(decodeXcodeHostFrame(frame)).toEqual({
      kind: XCODE_HOST_FRAME_OUTPUT,
      sessionId: 7,
      offset: 2 ** 40,
      data,
    });
    expect(decodeXcodeHostFrame(frame.subarray(0, 12))).toBeUndefined();
  });
});
