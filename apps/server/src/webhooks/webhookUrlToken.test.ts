import { describe, expect, it } from "vite-plus/test";

import { withoutWebhookUrlToken } from "./webhookUrlToken.ts";

const token = "wJalrXUtnFEMI_K7MDENG-bPxRfiCYEXAMPLEKEY123";
const uuid = "0b9f6a52-3c1e-4d7a-9f00-5a1c2e3d4b5f";
const longWorkflow = `wf-${"a".repeat(40)}`;

describe("withoutWebhookUrlToken", () => {
  it.each([
    ["https://host/api/hooks/task-1/SECRETTOKEN", "https://host/api/hooks/task-1/[withheld]"],
    [
      "https://relay.example/api/hooks/env-1/task-1/SECRETTOKEN",
      "https://relay.example/api/hooks/env-1/task-1/[withheld]",
    ],
    [
      "http://host/api/relay-hooks/task-1/SECRETTOKEN",
      "http://host/api/relay-hooks/task-1/[withheld]",
    ],
    [
      `/v1/hooks/0123456789abcdef/scheduled-task%3Aa/${token}`,
      "/v1/hooks/0123456789abcdef/scheduled-task%3Aa/[withheld]",
    ],
    [
      `/api/hooks/environment%3Aone/scheduled-task%3A${uuid}/${token}`,
      `/api/hooks/environment%3Aone/scheduled-task%3A${uuid}/[withheld]`,
    ],
    [`/api/hooks/ch-imessage/${token}`, "/api/hooks/ch-imessage/[withheld]"],
    [`/api/hooks/env-1/ch-imessage/${token}`, "/api/hooks/env-1/ch-imessage/[withheld]"],
    [`/api/relay-hooks/ch-imessage/${token}`, "/api/relay-hooks/ch-imessage/[withheld]"],
    [`/api/hooks/wf-release.push/${uuid}`, "/api/hooks/wf-release.push/[withheld]"],
    [
      `/api/hooks/${uuid}/wf-ship%20(it).push/${uuid}`,
      `/api/hooks/${uuid}/wf-ship%20(it).push/[withheld]`,
    ],
    ["/api/hooks/env-1/task-1/SECRET%54OKEN", "/api/hooks/env-1/task-1/[withheld]"],
    // A query's slashes do not make a direct URL a relay one.
    [`/api/hooks/task-1/SECRET?next=a/b`, "/api/hooks/task-1/[withheld]?next=a/b"],
    [`/api/hooks/env-1/task-1/SECRET?a=1.`, "/api/hooks/env-1/task-1/[withheld]?a=1."],
    [
      `Use '/api/hooks/env-1/task-1/SECRET', or "/api/hooks/task-1/SECRET".`,
      `Use '/api/hooks/env-1/task-1/[withheld]', or "/api/hooks/task-1/[withheld]".`,
    ],
    [
      `[/api/hooks/task-1/SECRET](/api/hooks/env-1/task-1/SECRET).`,
      "[/api/hooks/task-1/[withheld]](/api/hooks/env-1/task-1/[withheld]).",
    ],
    ["/api/hooks/task-1/SECRET,/other/path", "/api/hooks/task-1/[withheld],/other/path"],
    ["/api/hooks/task-1/SECRET/", "/api/hooks/task-1/[withheld]/"],
    // JSON-escaped slashes, once and when nested.
    [
      String.raw`{"url":"https:\/\/host\/api\/hooks\/task-1\/${token}"}`,
      String.raw`{"url":"https:\/\/host\/api\/hooks\/task-1\/[withheld]"}`,
    ],
    [
      String.raw`{"url":"https:\/\/relay\/api\/hooks\/env-1\/task-1\/${token}"}`,
      String.raw`{"url":"https:\/\/relay\/api\/hooks\/env-1\/task-1\/[withheld]"}`,
    ],
    [
      String.raw`\\\/api\\\/hooks\\\/env-1\\\/task-1\\\/${token}\\\/extra`,
      String.raw`\\\/api\\\/hooks\\\/env-1\\\/task-1\\\/[withheld]`,
    ],
    [
      String.raw`\/api\/relay-hooks\/task-1\/${token}`,
      String.raw`\/api\/relay-hooks\/task-1\/[withheld]`,
    ],
    [
      String.raw`\/v1\/hooks\/0123456789abcdef\/task-1\/${token}`,
      String.raw`\/v1\/hooks\/0123456789abcdef\/task-1\/[withheld]`,
    ],
    // Extra path text goes with the token.
    [`/api/hooks/task-1/${token}/extra`, "/api/hooks/task-1/[withheld]"],
    [`/api/hooks/wf-release.push/${uuid}/extra/more`, "/api/hooks/wf-release.push/[withheld]"],
    [`/api/hooks/task-1/${token}./extra`, "/api/hooks/task-1/[withheld]"],
    [`/api/hooks/env-1/task-1/${token}/extra`, "/api/hooks/env-1/task-1/[withheld]"],
    [`/api/relay-hooks/task-1/${token}/extra`, "/api/relay-hooks/task-1/[withheld]"],
    // A hook ID that reads like a token is withheld with the token after it.
    [`/api/hooks/env-1/${uuid}/${token}`, "/api/hooks/env-1/[withheld]"],
    [`/api/hooks/env-1/${longWorkflow}.push/${uuid}`, "/api/hooks/env-1/[withheld]"],
    [
      "/api/self-hosted-relay/v1/hooks/env-1/task-1",
      "/api/self-hosted-relay/v1/hooks/env-1/task-1",
    ],
  ])("%s", (text, expected) => {
    expect(withoutWebhookUrlToken(text)).toBe(expected);
  });
});
