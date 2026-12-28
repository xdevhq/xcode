import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_REDIRECTS = 5;
const REFRESH_TIMEOUT_MS = 15_000;
/** Covers a session that read the old grant just before another one replaced it. */
const ROTATED_REFRESH_KEPT = "1 minute";

export class McpRedirectRefusedError extends Schema.TaggedError<McpRedirectRefusedError>()(
  "McpRedirectRefusedError",
  { origin: Schema.String },
) {
  override get message(): string {
    return `The server redirects to ${this.origin}, which doesn't get its credentials. If you trust that address, enter it as the server's URL.`;
  }
}

/**
 * Follows redirects only within the origin it was asked for. `fetch` itself drops `Authorization`
 * at another origin, but sends custom secret headers and a token request's body along.
 */
const sameOriginFetch =
  (base: FetchLike): FetchLike =>
  async (input, init) => {
    let url = new URL(input);
    for (let hop = 0; ; hop += 1) {
      const response = await base(url, { ...init, redirect: "manual" });
      const location = response.headers.get("location");
      const repeats =
        response.status === 307 ||
        response.status === 308 ||
        ((response.status === 301 || response.status === 302) && (init?.method ?? "GET") === "GET");
      if (!repeats || location === null || hop === MAX_REDIRECTS) return response;
      await response.body?.cancel();
      const next = new URL(location, url);
      if (next.origin !== url.origin) throw new McpRedirectRefusedError({ origin: next.origin });
      url = next;
    }
  };

const decodeRotation = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ refresh_token: Schema.optional(Schema.String) })),
);

/**
 * For requests to sign-in servers. Sessions share a grant, and a refresh token may work only once,
 * so sessions that refresh it together share one request and its answer.
 */
export const makeAuthorizationFetch = (base: FetchLike): FetchLike => {
  const guarded = sameOriginFetch(base);
  const refreshes = new Map<string, Promise<{ status: number; text: string }>>();
  return async (input, init) => {
    // Discovery carries no credential.
    if (init?.method !== "POST") return base(input, init);
    const { body } = init;
    const refreshToken =
      body instanceof URLSearchParams && body.get("grant_type") === "refresh_token"
        ? body.get("refresh_token")
        : null;
    if (refreshToken === null) return guarded(input, init);
    const key = `${String(input)}\n${String(body)}`;
    let shared = refreshes.get(key);
    if (shared === undefined) {
      // Not the caller's signal: one session closing must not lose the others' rotated grant.
      shared = guarded(input, { ...init, signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) }).then(
        async (response) => ({ status: response.status, text: await response.text() }),
      );
      refreshes.set(key, shared);
      const forget = () => refreshes.delete(key);
      void shared.then(({ status, text }) => {
        const next = Option.getOrUndefined(decodeRotation(text))?.refresh_token;
        const rotated = status === 200 && next !== undefined && next !== refreshToken;
        if (rotated) Effect.runFork(Effect.delay(Effect.sync(forget), ROTATED_REFRESH_KEPT));
        else forget();
      }, forget);
    }
    const { status, text } = await shared;
    return new Response(text === "" ? null : text, {
      status,
      headers: { "content-type": "application/json" },
    });
  };
};

/** For an MCP server's own requests: only its origin gets `headers`, whoever else is asked. */
export const makeServerFetch = (input: {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly authorizationFetch: FetchLike | undefined;
}): FetchLike => {
  const { origin } = new URL(input.url);
  const guarded = sameOriginFetch(fetch);
  const authorizationFetch = input.authorizationFetch ?? guarded;
  return (target, init) => {
    const own = new URL(target).origin === origin;
    const headers = new Headers(init?.headers);
    if (own) for (const [name, value] of Object.entries(input.headers)) headers.set(name, value);
    // The SDK also sends its sign-in requests through here, and one origin can serve both.
    const send = own && !(init?.body instanceof URLSearchParams) ? guarded : authorizationFetch;
    return send(target, { ...init, headers });
  };
};
