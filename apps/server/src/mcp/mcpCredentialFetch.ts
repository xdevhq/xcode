import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import * as Schema from "effect/Schema";

const MAX_REDIRECTS = 5;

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
 * at another origin, but sends custom secret headers along.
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

/** A server's sign-in as its requests need it. */
export interface McpServerSignIn {
  /** A token to send; `refused` is one the server just turned down. None needs a new sign-in. */
  readonly accessToken: (refused?: string) => Promise<string | undefined>;
  /** The server took the token but wants more access than it gives. */
  readonly needsScope: (scope: string) => void;
  /** Whether the server took the sign-in; it can turn down one that hasn't expired. */
  readonly answered: (accepted: boolean) => void;
}

/** The access an RFC 6750 challenge asks for, when that is why it refused. */
const missingScope = (challenge: string | null): string | undefined =>
  challenge !== null && /\berror="?insufficient_scope\b/i.test(challenge)
    ? /\bscope="([^"]*)"/i.exec(challenge)?.[1]
    : undefined;

/**
 * For an MCP server's own requests: only its origin gets `headers` and the sign-in, whoever else is
 * asked. A refused token is refreshed once; a 401 returned from here means a new sign-in.
 */
export const makeServerFetch = (input: {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signIn: McpServerSignIn | undefined;
}): FetchLike => {
  const { origin } = new URL(input.url);
  const guarded = sameOriginFetch(fetch);
  return async (target, init) => {
    const own = new URL(target).origin === origin;
    const headers = new Headers(init?.headers);
    if (own) for (const [name, value] of Object.entries(input.headers)) headers.set(name, value);
    const { signIn } = input;
    if (!own || signIn === undefined) return guarded(target, { ...init, headers });
    const send = (token: string) => {
      headers.set("authorization", `Bearer ${token}`);
      return guarded(target, { ...init, headers });
    };
    const token = await signIn.accessToken();
    if (token === undefined) return new Response(null, { status: 401 });
    let response = await send(token);
    if (response.status === 401) {
      const next = await signIn.accessToken(token);
      if (next !== undefined && next !== token) {
        await response.body?.cancel();
        response = await send(next);
      }
    }
    signIn.answered(response.status !== 401);
    const scope =
      response.status === 403 ? missingScope(response.headers.get("www-authenticate")) : undefined;
    if (scope !== undefined) signIn.needsScope(scope);
    return response;
  };
};
