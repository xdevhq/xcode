import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProjectMcpCredentialId,
  type ProjectMcpCredentialSource,
  SecretProviderId,
} from "@xcode/contracts";
import { SecretResolver } from "@xcode/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@xcode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpCredentialSources from "./McpCredentialSources.ts";

const vault = SecretProviderId.make("vault");
const id = (index: number) =>
  ProjectMcpCredentialId.make(`018f6d7a-8b9c-7def-8123-45678900000${index}`);
const credentials = (...sources: ReadonlyArray<ProjectMcpCredentialSource | undefined>) =>
  sources.map((source, index) => ({ id: id(index), name: `Key ${index}`, source }));

const provide = (secrets: Readonly<Record<string, string>>, asked: Array<ReadonlyArray<string>>) =>
  Effect.provide(
    McpCredentialSources.layer.pipe(
      Layer.provide(
        Layer.succeed(SecretResolver, {
          read: (references) =>
            Effect.sync(() => {
              asked.push(references.map(({ reference }) => reference));
              return references.map(({ reference }) => secrets[reference]);
            }),
          invalidate: () => Effect.void,
          label: () => Effect.succeed("Team vault"),
        }),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(
        // No SHELL to ask, so a variable that isn't here isn't set.
        Layer.succeed(HostProcess.Environment, { TOKEN: "abc", EMPTY: "", SHELL: "/nonexistent" }),
      ),
    ),
  );

it.effect("reads variables and secret references together, and leaves stored ones alone", () => {
  const asked: Array<ReadonlyArray<string>> = [];
  return Effect.gen(function* () {
    const sources = yield* McpCredentialSources.McpCredentialSources;
    const read = yield* sources.read(
      credentials(
        { environment: "Bearer ${TOKEN}" },
        { provider: vault, reference: "op://a/b/c" },
        undefined,
        { environment: "${EMPTY:-fallback}" },
        { provider: vault, reference: "op://a/b/d" },
      ),
    );
    assert.deepStrictEqual(
      [...read.values].toSorted(([left], [right]) => left.localeCompare(right)),
      [
        [id(0), "Bearer abc"],
        [id(1), "one"],
        [id(3), "fallback"],
        [id(4), "two"],
      ],
    );
    // One unlock for all of them, and the bare token is scrubbed too.
    assert.deepStrictEqual(asked, [["op://a/b/c", "op://a/b/d"]]);
    assert.include(read.secrets, "abc");
  }).pipe(provide({ "op://a/b/c": "one", "op://a/b/d": "two" }, asked));
});

it.effect("fills in the variables of an address or command, or says why it can't", () =>
  Effect.gen(function* () {
    const sources = yield* McpCredentialSources.McpCredentialSources;
    const http = (url: string) => ({
      type: "streamable-http" as const,
      url,
      headers: [],
      authorization: { type: "none" as const },
    });
    const command = (text: string) => ({
      type: "stdio" as const,
      command: text,
      args: ["--key=${TOKEN}"],
      cwd: "/work/${TOKEN}",
      env: [],
    });
    assert.deepStrictEqual(
      yield* sources.connection(http("https://docs.example/${TOKEN}?a=${EMPTY:-b}")),
      { transport: http("https://docs.example/abc?a=b"), secrets: ["abc"] },
    );
    const { transport } = yield* sources.connection(command("${EMPTY:-tool}"));
    assert.deepStrictEqual(transport, {
      ...command("tool"),
      args: ["--key=abc"],
      cwd: "/work/abc",
    });
    const failing = (broken: Parameters<typeof sources.connection>[0]) =>
      sources.connection(broken).pipe(
        Effect.flip,
        Effect.map((error) => error.detail),
      );
    assert.include(yield* failing(http("https://${XCODE_TEST_UNSET}/mcp")), "XCODE_TEST_UNSET");
    assert.include(yield* failing(http("${TOKEN}")), "https://");
    // Without a header or sign-in to protect, plain HTTP to another machine is fine.
    const nas = http("${SCHEME:-http}://nas.example/mcp");
    assert.deepStrictEqual(
      (yield* sources.connection(nas)).transport,
      http("http://nas.example/mcp"),
    );
    const signedIn = {
      type: "oauth" as const,
      registration: { type: "automatic" as const },
    };
    assert.include(yield* failing({ ...nas, authorization: signedIn }), "Use https://");
    assert.include(yield* failing(command("${EMPTY:-}")), "is empty");
  }).pipe(provide({}, [])),
);

it.effect(
  "names what couldn't be read, without asking the vault when a variable is missing",
  () => {
    const asked: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const sources = yield* McpCredentialSources.McpCredentialSources;
      const failing = (source: ProjectMcpCredentialSource) =>
        sources.read(credentials(source)).pipe(
          Effect.flip,
          Effect.map((error) => error.detail),
        );
      assert.include(yield* failing({ environment: "${XCODE_TEST_UNSET}" }), "XCODE_TEST_UNSET");
      assert.include(yield* failing({ provider: vault, reference: "op://a/b/c" }), "Team vault");
      assert.include(yield* failing({ provider: vault, reference: "op://blank" }), "Team vault");
      assert.strictEqual(asked.length, 2);
      const both = credentials(
        { provider: vault, reference: "op://a/b/c" },
        { environment: "${XCODE_TEST_UNSET}" },
      );
      assert.include((yield* Effect.flip(sources.read(both))).detail, "XCODE_TEST_UNSET");
      assert.strictEqual(asked.length, 2);
    }).pipe(provide({ "op://blank": " " }, asked));
  },
);
