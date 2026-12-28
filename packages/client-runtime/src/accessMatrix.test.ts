import type { AuthAccessStreamEvent, AuthClientSession, AuthSessionState } from "@xcode/contracts";
import { AuthSessionId, EnvironmentId } from "@xcode/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  type AccessEnvironment,
  buildAccessClientRows,
  clientPageNote,
  createAccessEnvironmentsAtom,
  otherClientsRevocationCopy,
  otherClientsTargets,
  withUnansweredPlaces,
} from "./accessMatrix.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { environmentAccessLists } from "./environmentAccess.ts";

const at = DateTime.makeUnsafe("2026-12-01T00:00:00Z");
const NOW = Date.parse("2026-12-02T00:00:00Z");

const session = (id: string, overrides: Partial<AuthClientSession> = {}): AuthClientSession => ({
  sessionId: AuthSessionId.make(id),
  subject: "client",
  scopes: [],
  method: "bearer-access-token",
  client: { label: "Chrome on macOS", deviceType: "desktop" },
  issuedAt: at,
  expiresAt: at,
  lastConnectedAt: at,
  connected: false,
  current: false,
  ...overrides,
});
const environment = (
  id: string,
  clientSessions: AuthClientSession[],
  overrides: Partial<AccessEnvironment> = {},
): AccessEnvironment => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  machine: "server",
  online: true,
  read: "ready",
  failure: null,
  retrying: false,
  canWrite: true,
  canCreateLink: true,
  previewTunnel: null,
  scopes: [],
  lists: environmentAccessLists({ pairingLinks: [], clientSessions }),
  ...overrides,
});
const rowsOf = (environments: AccessEnvironment[]) =>
  buildAccessClientRows(environments, NOW, mSource);

describe("access clients", () => {
  it("lists this device once and groups look-alikes without joining them", () => {
    const rows = rowsOf([
      environment("mac", [session("mine", { current: true }), session("chrome-1")]),
      environment("vps", [session("mine-too", { current: true }), session("chrome-2")]),
    ]);
    expect(
      rows.map(({ kind, places }) => [
        kind,
        places.map((place) => [place.environment.label, String(place.session?.sessionId)]),
      ]),
    ).toEqual([
      [
        "self",
        [
          ["mac", "mine"],
          ["vps", "mine-too"],
        ],
      ],
      [
        "sessions",
        [
          ["mac", "chrome-1"],
          ["vps", "chrome-2"],
        ],
      ],
    ]);
    expect(rows.map((row) => clientPageNote(row, mSource))).toEqual([
      "You can't revoke the device you're using.",
      "They look the same, but may be different devices.",
    ]);
  });

  it("shows a linked machine as one only for a session from that sign-in, and never joins them", () => {
    const client = { label: "X Code · cups", deviceType: "bot" as const };
    const environments = [
      environment("mac", [
        session("mine", { current: true }),
        session("link-1", { subject: "mcp-client", client }),
        session("phone-with-that-name", { client }),
      ]),
      environment("vps", [session("link-2", { subject: "mcp-client", client })]),
      environment("cups", [], { machine: "laptop" }),
    ];
    const rows = rowsOf(environments).filter(({ kind }) => kind === "sessions");
    expect(rows.map(({ name, machine, places }) => [name, machine, places.length])).toEqual([
      ["cups", "laptop", 2],
      ["X Code · cups", null, 1],
    ]);
    expect(otherClientsRevocationCopy(environments, mSource).message).toContain(
      "Links from other machines stop working: cups.",
    );
  });

  it("revokes others where only an unused pairing link is left, not where nothing is", () => {
    const own = [session("mine", { current: true })];
    const link = {
      id: "link",
      scopes: [],
      subject: "one-time-token",
      createdAt: "",
      expiresAt: "",
    };
    const linked = environment("linked", own);
    const environments = [
      environment("empty", own),
      { ...linked, lists: { ...linked.lists!, pairingLinks: [link] } },
      environment("locked", [...own, session("a")], { canWrite: false }),
    ];
    expect(otherClientsTargets(environments).map(({ label }) => label)).toEqual(["linked"]);
  });

  it("keeps a client's place until an environment that stopped answering answers again", () => {
    const vps = environment("vps", [session("b")]);
    const [seen] = rowsOf([environment("mac", [session("a")]), vps]);
    const frozen = [
      environment("mac", []),
      { ...vps, online: false, read: "pending", canWrite: false, lists: null } as const,
    ];
    const kept = withUnansweredPlaces(rowsOf(frozen)[0], seen, frozen)!;
    expect(kept.places.map((place) => place.environment.label)).toEqual(["vps"]);
    expect(clientPageNote(kept, mSource)).toBe("May still have access to vps.");

    const answered = [environment("mac", []), environment("vps", [])];
    expect(withUnansweredPlaces(rowsOf(answered)[0], kept, answered)).toBeUndefined();
  });

  it("keeps a list through a refresh, and drops it once its stream has failed", () => {
    const id = EnvironmentId.make("vps");
    const snapshot = AsyncResult.success<AuthAccessStreamEvent, Error>(
      {
        version: 1,
        revision: 1,
        type: "snapshot",
        payload: { pairingLinks: [], clientSessions: [session("a")] },
      },
      { waiting: true },
    );
    const changes = Atom.make<AsyncResult.AsyncResult<AuthAccessStreamEvent, Error>>(snapshot);
    const presentation = {
      entry: { enabled: true, target: { label: "vps" } },
      connection: { phase: "connected" },
      serverConfig: null,
    } as unknown as EnvironmentPresentation;
    const grant = { authenticated: true, scopes: ["access:read"] } as unknown as AuthSessionState;
    const atom = createAccessEnvironmentsAtom({
      presentationsAtom: Atom.make(new Map([[id, presentation]])),
      sessionStateAtom: () => Atom.make(AsyncResult.success(grant)),
      accessChanges: () => changes,
    });
    const registry = AtomRegistry.make();
    const read = () => {
      const [found] = registry.get(atom);
      return [found!.read, found!.lists?.clientSessions.length ?? null, found!.retrying];
    };
    expect(read()).toEqual(["ready", 1, false]);
    registry.set(changes, AsyncResult.waitingFrom(Option.some(snapshot)));
    expect(read()).toEqual(["ready", 1, false]);

    const failed = AsyncResult.failWithPrevious(new Error("closed"), {
      previous: Option.some(snapshot),
    });
    registry.set(changes, failed);
    expect(read()).toEqual(["failed", null, false]);
    registry.set(changes, AsyncResult.waitingFrom(Option.some(failed)));
    expect(read()).toEqual(["failed", null, true]);
    registry.set(changes, snapshot);
    expect(read()).toEqual(["ready", 1, false]);
  });
});
