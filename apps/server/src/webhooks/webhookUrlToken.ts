export const WITHHELD = "[withheld]";
// Tool output can hold JSON-escaped slashes, escaped more than once when nested.
const SLASH = String.raw`\\*/`;
const HOOK_ID = String.raw`[^/\s"'\\]+`;
// 32 base64url bytes for a scheduled task, a UUID for a workflow.
const ISSUED_TOKEN = String.raw`(?:[\w-]{43}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![\w-])`;
// `/api/hooks/a/b/c` is a relay URL, or a direct one with extra path text when `b` is a token.
const RELAY_HOOK_ID = String.raw`(?!${ISSUED_TOKEN})[\w.~!*():%-]+${SLASH}(?=[\w%-])`;
// Path text after the token goes too: when a hook ID reads as a token, the real one follows it.
const WEBHOOK_URL_TOKEN = new RegExp(
  String.raw`(/(?:v1${SLASH}hooks${SLASH}[0-9a-f]{16}|api${SLASH}relay-hooks)${SLASH}${HOOK_ID}${SLASH}` +
    String.raw`|/api${SLASH}hooks${SLASH}${HOOK_ID}${SLASH}(?:${RELAY_HOOK_ID})?)` +
    String.raw`(?:[\w-]|%[\dA-Fa-f]{2})+(?:[\w.~!*():%-]*(?:${SLASH})+[\w%-]+)*`,
  "g",
);

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Tool output can contain JSON-escaped slashes and percent-encoded token bytes.
 */
export const withoutWebhookUrlToken = (text: string) =>
  text.replace(WEBHOOK_URL_TOKEN, `$1${WITHHELD}`);
