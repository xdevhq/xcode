import {
  HarnessReplayEntry,
  HarnessReplayNdjsonRecord,
  HarnessReplayTranscript,
  type HarnessReplayTranscriptHeader,
} from "@xcode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export class HarnessReplayNdjsonLineParseError extends Schema.TaggedError<HarnessReplayNdjsonLineParseError>()(
  "HarnessReplayNdjsonLineParseError",
  {
    lineNumber: Schema.Number,
    line: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to parse provider replay NDJSON line ${this.lineNumber}.`;
  }
}

export class HarnessReplayNdjsonMissingHeaderError extends Schema.TaggedError<HarnessReplayNdjsonMissingHeaderError>()(
  "HarnessReplayNdjsonMissingHeaderError",
  {},
) {
  override get message(): string {
    return "Provider replay NDJSON requires a transcript_start header or fallback transcript metadata.";
  }
}

export class HarnessReplayNdjsonEmptyError extends Schema.TaggedError<HarnessReplayNdjsonEmptyError>()(
  "HarnessReplayNdjsonEmptyError",
  {},
) {
  override get message(): string {
    return "Provider replay NDJSON did not contain any records.";
  }
}

export const HarnessReplayNdjsonParseError = Schema.Union([
  HarnessReplayNdjsonLineParseError,
  HarnessReplayNdjsonMissingHeaderError,
  HarnessReplayNdjsonEmptyError,
]);
export type HarnessReplayNdjsonParseError = typeof HarnessReplayNdjsonParseError.Type;

export type HarnessReplayTranscriptMetadata = Omit<HarnessReplayTranscript, "entries">;

const REPLAY_TRANSCRIPT_WORKSPACE_PLACEHOLDER = "<workspace>";

function materializeWorkspacePlaceholder(value: unknown, workspace: string): unknown {
  if (value === REPLAY_TRANSCRIPT_WORKSPACE_PLACEHOLDER) {
    return workspace;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => materializeWorkspacePlaceholder(entry, workspace));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      materializeWorkspacePlaceholder(entry, workspace),
    ]),
  );
}

export function materializeReplayTranscriptWorkspace(
  transcript: HarnessReplayTranscript,
  workspace: string,
): HarnessReplayTranscript {
  return {
    ...transcript,
    entries: transcript.entries.map((entry) =>
      entry.type === "expect_outbound"
        ? {
            ...entry,
            frame: materializeWorkspacePlaceholder(entry.frame, workspace),
          }
        : entry,
    ),
  };
}

const decodeReplayRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(HarnessReplayNdjsonRecord),
);
const decodeTranscript = Schema.decodeUnknownSync(HarnessReplayTranscript);

function parseReplayRecord(
  line: string,
  lineNumber: number,
): Effect.Effect<HarnessReplayNdjsonRecord, HarnessReplayNdjsonLineParseError> {
  return Effect.try({
    try: () => decodeReplayRecord(line),
    catch: (cause) =>
      new HarnessReplayNdjsonLineParseError({
        lineNumber,
        line,
        cause,
      }),
  });
}

function metadataFromHeader(
  header: HarnessReplayTranscriptHeader,
): HarnessReplayTranscriptMetadata {
  const { type: _type, ...metadata } = header;
  return metadata;
}

export function decodeHarnessReplayNdjson(
  input: string,
  fallbackMetadata?: HarnessReplayTranscriptMetadata,
): Effect.Effect<HarnessReplayTranscript, HarnessReplayNdjsonParseError> {
  return Effect.gen(function* () {
    const lines = input
      .split(/\r?\n/u)
      .map((line, index) => ({ line: line.trim(), lineNumber: index + 1 }))
      .filter(({ line }) => line.length > 0);

    if (lines.length === 0) {
      return yield* new HarnessReplayNdjsonEmptyError();
    }

    const firstRecord = yield* parseReplayRecord(lines[0]!.line, lines[0]!.lineNumber);
    const metadata =
      firstRecord.type === "transcript_start" ? metadataFromHeader(firstRecord) : fallbackMetadata;

    if (!metadata) {
      return yield* new HarnessReplayNdjsonMissingHeaderError();
    }

    const entries: Array<HarnessReplayEntry> = [];
    if (firstRecord.type !== "transcript_start") {
      entries.push(firstRecord);
    }

    for (const { line, lineNumber } of lines.slice(1)) {
      const record = yield* parseReplayRecord(line, lineNumber);
      if (record.type === "transcript_start") {
        return yield* new HarnessReplayNdjsonLineParseError({
          lineNumber,
          line,
          cause: "transcript_start is only valid as the first replay record",
        });
      }
      entries.push(record);
    }

    return decodeTranscript({
      ...metadata,
      entries,
    });
  });
}

/** Use Path to resolve Windows drive/UNC fixture URLs into native paths. */
export const readHarnessReplayTranscript = Effect.fn("readHarnessReplayTranscript")(function* (
  file: URL,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(yield* path.fromFileUrl(file));
  return yield* decodeHarnessReplayNdjson(text);
});
