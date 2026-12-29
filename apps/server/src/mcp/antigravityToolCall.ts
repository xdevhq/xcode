import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const decodeQuotedKey = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));
const unwrapKey = (key: string) =>
  key.startsWith('"') && key.endsWith('"')
    ? Option.getOrElse(decodeQuotedKey(key), () => key)
    : key;

const unwrapKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(unwrapKeys);
  if (!Predicate.isReadonlyObject(value)) return value;
  const entries = Object.entries(value).map(([key, entry]) => [key, unwrapKeys(entry)] as const);
  const unwrapped = entries.map(([key, entry]) => [unwrapKey(key), entry] as const);
  // Two keys that would become one stay as sent, so no value is lost.
  return Object.fromEntries(
    new Set(unwrapped.map(([key]) => key)).size === entries.length ? unwrapped : entries,
  );
};

const rewrite = Option.liftThrowable((body: string) => {
  const message: unknown = JSON.parse(body);
  if (!Predicate.isReadonlyObject(message) || message.method !== "tools/call") return undefined;
  const { params } = message;
  if (!Predicate.isReadonlyObject(params)) return undefined;
  return JSON.stringify({
    ...message,
    params: { ...params, arguments: unwrapKeys(params.arguments) },
  });
});

/** Whether a body holds a string that starts with a quote, as every wrapped key does. */
export const mayHoldQuotedKeys = (body: string) => body.includes('"\\"');

/**
 * Antigravity sends some argument keys as JSON string literals: `a@b` arrives as `"a@b"`, and a key
 * that really is `"a"` as `"\"a\""`. Decoding a key once gives the name the agent was given.
 */
export const unwrapQuotedArgumentKeys = (body: string): string =>
  Option.getOrUndefined(rewrite(body)) ?? body;
