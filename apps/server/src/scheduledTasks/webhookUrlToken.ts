export const WITHHELD = "[withheld]";
const HOOK_ID = String.raw`[^/\s"'\\]+`;
// 32 base64url bytes for a scheduled task, a UUID for a workflow.
const ISSUED_TOKEN = String.raw`(?:[\w-]{43}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![\w-])`;
// `/api/hooks/a/b/c` is a relay URL, or a direct one with extra path text when `b` is a token.
const RELAY_HOOK_ID = String.raw`(?!${ISSUED_TOKEN})[\w.~!*():%-]+/(?=[\w%-])`;
// Path text after the token goes too: when a hook ID reads as a token, the real one follows it.
const WEBHOOK_URL_TOKEN = new RegExp(
  String.raw`(/(?:v1/hooks/[0-9a-f]{16}|api/relay-hooks)/${HOOK_ID}/` +
    String.raw`|/api/hooks/${HOOK_ID}/(?:${RELAY_HOOK_ID})?)` +
    String.raw`(?:[\w-]|%[\dA-Fa-f]{2})+(?:[\w.~!*():%-]*/+[\w%-]+)*`,
  "g",
);

/**
 * Shows a webhook URL with its last segment withheld, as Settings is where the full URL lives.
 * Matches the URL as the server prints it, not an escaped or split one.
 */
export const withoutWebhookUrlToken = (text: string) =>
  text.replace(WEBHOOK_URL_TOKEN, `$1${WITHHELD}`);
