import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ForwardCompatibleArray, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  HttpQuotaResponse,
  ServerHarnessUsageLimits,
  ServerHarnessUsageWindow,
  UsageLimitSourceSnapshots,
} from "./harnessUsageLimits.ts";

const decodeResponse = Schema.decodeUnknownSync(HttpQuotaResponse);
const decodeLimits = Schema.decodeSync(ServerHarnessUsageLimits);
const encodeSources = Schema.encodeSync(UsageLimitSourceSnapshots);

describe("HttpQuotaResponse", () => {
  it("decodes version 1 unchanged and ignores fields only version 2 understands", () => {
    const response = decodeResponse({
      version: 1,
      accounts: [
        {
          id: "main",
          label: "Main",
          service: "openrouter",
          windows: [{ id: "day", kind: "session", label: "Day", usedPercent: 40 }],
          meters: [
            { type: "balance", id: "credits", label: "Credits", amount: 5, currency: "USD" },
          ],
        },
      ],
    });
    expect(response).toEqual({
      version: 1,
      accounts: [
        {
          id: "main",
          label: "Main",
          windows: [{ id: "day", kind: "session", label: "Day", usedPercent: 40 }],
        },
      ],
    });
  });

  it("decodes version 2 meters, windows and service", () => {
    const response = decodeResponse({
      version: 2,
      accounts: [
        {
          id: "router",
          label: "OpenRouter",
          service: "openrouter",
          windows: [
            {
              id: "day",
              kind: "session",
              label: "Day",
              usedPercent: 10,
              modelIds: ["gpt-5"],
              providerIds: ["openai"],
            },
          ],
          meters: [
            {
              type: "balance",
              id: "credits",
              label: "Credits",
              amount: 12.5,
              currency: "USD",
              warnBelow: 5,
            },
            {
              type: "spend",
              id: "month",
              label: "Monthly spend",
              used: 3,
              cap: 0,
              currency: "EUR",
              period: "monthly",
            },
          ],
        },
        { id: "bare", label: "Bare" },
      ],
    });
    expect(response.version).toBe(2);
    expect(response.accounts[0]).toMatchObject({
      service: "openrouter",
      windows: [{ modelIds: ["gpt-5"], providerIds: ["openai"] }],
      meters: [
        { type: "balance", amount: 12.5, warnBelow: 5 },
        { type: "spend", used: 3, cap: 0, period: "monthly" },
      ],
    });
    expect(response.accounts[1]).toEqual({ id: "bare", label: "Bare", windows: [], meters: [] });
  });

  it("drops only the invalid meter or account in version 2", () => {
    const response = decodeResponse({
      version: 2,
      accounts: [
        {
          id: "router",
          label: "OpenRouter",
          meters: [
            { type: "gauge", id: "x", label: "Unknown", value: 1 },
            { type: "spend", id: "neg", label: "Negative", used: -1, cap: 10, currency: "USD" },
            { type: "balance", id: "text", label: "Text", amount: "12", currency: "USD" },
            { type: "balance", id: "ok", label: "Credits", amount: 3, currency: "credits" },
          ],
        },
        { id: "", label: "No id" },
        { id: "venice", label: "Venice", meters: [] },
      ],
    });
    expect(response.accounts.map((account) => account.id)).toEqual(["router", "venice"]);
    expect(response.version === 2 && response.accounts[0]?.meters).toEqual([
      { type: "balance", id: "ok", label: "Credits", amount: 3, currency: "credits" },
    ]);
  });

  it("rejects unknown versions", () => {
    expect(() => decodeResponse({ version: 3, accounts: [] })).toThrow();
  });
});

describe("ServerHarnessUsageLimits", () => {
  it("keeps meters next to windows", () => {
    const limits = decodeLimits({
      checkedAt: "2026-12-04T00:00:00.000Z",
      windows: [],
      meters: [
        {
          type: "spend",
          id: "monthly_spend",
          label: "Monthly spend",
          used: 0,
          cap: 0,
          currency: "USD",
        },
      ],
    });
    expect(limits.meters).toHaveLength(1);
  });
});

describe("older clients", () => {
  // The snapshot schema as clients decoded it before meters and command sources.
  const PreMeterLimits = Schema.Struct({
    checkedAt: IsoDateTime,
    windows: ForwardCompatibleArray(ServerHarnessUsageWindow),
  });
  const decodePreMeterSources = Schema.decodeUnknownSync(
    ForwardCompatibleArray(
      Schema.Struct({
        id: TrimmedNonEmptyString,
        kind: Schema.Literals(["cliproxy", "http"]),
        label: TrimmedNonEmptyString,
        checkedAt: IsoDateTime,
        accounts: ForwardCompatibleArray(
          Schema.Struct({ id: TrimmedNonEmptyString, usageLimits: PreMeterLimits }),
        ),
        quotaAccounts: Schema.optional(
          ForwardCompatibleArray(
            Schema.Struct({
              id: TrimmedNonEmptyString,
              label: TrimmedNonEmptyString,
              windows: Schema.Array(
                Schema.Struct({
                  id: TrimmedNonEmptyString,
                  kind: ServerHarnessUsageWindow.fields.kind,
                  label: TrimmedNonEmptyString,
                  usedPercent: Schema.Number,
                }),
              ),
            }),
          ),
        ),
      }),
    ),
  );

  it("decode new snapshots, leaving out command sources and meters", () => {
    const checkedAt = "2026-12-04T00:00:00.000Z";
    const meters = [
      { type: "balance", id: "credits", label: "Credits", amount: 3, currency: "USD" },
      { type: "spend", id: "monthly_spend", label: "Spend", used: 1, cap: 0, currency: "USD" },
    ];
    const sources = encodeSources([
      {
        id: "hub" as never,
        kind: "cliproxy",
        label: "Hub",
        checkedAt,
        accounts: [
          {
            id: "claude",
            driver: "claudeAgent" as never,
            usageLimits: { checkedAt, windows: [], meters: [meters[1]!] } as never,
          },
        ],
      },
      {
        id: "router" as never,
        kind: "http",
        label: "Router",
        checkedAt,
        accounts: [],
        quotaAccounts: [
          { id: "a", label: "A", service: "openrouter", windows: [], meters } as never,
        ],
      },
      { id: "local" as never, kind: "command", label: "Local", checkedAt, accounts: [] },
    ]);
    const decoded = decodePreMeterSources(sources);
    expect(decoded.map((source) => source.id)).toEqual(["hub", "router"]);
    expect(decoded[0]?.accounts[0]?.usageLimits).toEqual({ checkedAt, windows: [] });
    expect(decoded[1]?.quotaAccounts).toEqual([{ id: "a", label: "A", windows: [] }]);
  });
});
