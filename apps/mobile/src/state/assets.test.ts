import {
  AuthFilesystemReadScope,
  EnvironmentId,
  ThreadId,
  type AuthSessionState,
} from "@xcode/contracts";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  session: null as Pick<AuthSessionState, "authenticated" | "scopes"> | null,
  phase: "connected" as "connected" | "offline",
  assetAtom: {},
  mint: vi.fn(),
  assetQuery: vi.fn(),
  executeQuery: vi.fn(),
  readEnrollment: vi.fn<() => Promise<string | null>>(),
  preparedConnectionAtom: null as unknown,
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: state.readEnrollment,
  setItemAsync: vi.fn(),
}));
vi.mock("react", () => ({ useCallback: <A>(callback: A) => callback }));
vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => undefined,
  useAtomSubscribe: () => undefined,
  useAtomValue: (atom: unknown) =>
    atom === state.assetAtom
      ? AsyncResult.success({ relativeUrl: "https://host.test/api/assets/image.png", expiresAt: 1 })
      : AsyncResult.initial(false),
}));
vi.mock("./session", () => ({
  environmentSession: {
    sessionStateAtom: () => ({}),
    preparedConnectionValueAtom: () => state.preparedConnectionAtom,
  },
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } }),
}));
vi.mock("./presentation", () => ({
  useEnvironmentConnection: () => ({
    isReady: true,
    connection: { phase: state.phase, error: null },
  }),
}));
vi.mock("./query", () => ({
  useEnvironmentQuery: () => ({ data: state.session, error: null }),
}));
vi.mock("./projectClones", () => ({ environmentProjectCloneListAtom: () => null }));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../connection/catalog", () => ({
  environmentCatalog: { sessionGenerationAtom: () => null },
}));
vi.mock("@xcode/client-runtime/state/assets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@xcode/client-runtime/state/assets")>()),
  createAssetEnvironmentAtoms: () => ({ createUrl: state.assetQuery }),
}));
vi.mock("@xcode/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@xcode/client-runtime/state/runtime")>()),
  executeAtomQuery: state.executeQuery,
}));
vi.mock("./use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.mint }));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return { ...gt, useMessages: () => gt.mSource };
});

import { refreshVerifiedRoutes, verificationRequiredFor } from "../connection/verified-route";
import { issuedMobileAssetUrl, issuedMobileTransferUrl } from "../lib/verifiedAssetUrl";
import { useAssetUrlState, useRefreshAssetUrl } from "./assets";

const environmentId = EnvironmentId.make("asset-environment");
const threadId = ThreadId.make("asset-thread");
const resource = { _tag: "media-file", threadId, path: "/repo/image.png" } as const;

beforeEach(() => {
  state.session = null;
  state.phase = "connected";
  state.assetQuery.mockReset().mockReturnValue(state.assetAtom);
  state.mint
    .mockReset()
    .mockResolvedValue(
      AsyncResult.success({ relativeUrl: "https://host.test/api/assets/image.png", expiresAt: 1 }),
    );
});

it.each(["workspace-file"] as const)("keeps %s loading until its file grant resolves", (_tag) => {
  expect(useAssetUrlState(environmentId, { ...resource, _tag })).toEqual({ _tag: "Loading" });
  expect(state.assetQuery).not.toHaveBeenCalled();

  state.session = { authenticated: true, scopes: [AuthFilesystemReadScope] };
  expect(useAssetUrlState(environmentId, { ...resource, _tag })).toEqual({
    _tag: "Success",
    expiresAt: 1,
    url: "https://host.test/api/assets/image.png",
  });
});

it("hides host assets with a denied grant while preserving attachments", () => {
  state.session = { authenticated: true, scopes: [] };
  expect(useAssetUrlState(environmentId, resource)).toEqual({
    _tag: "Failure",
    reason: "missing-file-access",
  });
  expect(state.assetQuery).not.toHaveBeenCalled();
  expect(useAssetUrlState(environmentId, { _tag: "attachment", attachmentId: "upload" })).toEqual({
    _tag: "Success",
    expiresAt: 1,
    url: "https://host.test/api/assets/image.png",
  });
});

it("keeps explicit verified asset URLs blocked after an issued result marks the origin", async () => {
  const httpsOrigin = "https://missing-pin.test";
  const relativeUrl = `${httpsOrigin}/api/assets/image.png`;
  state.mint.mockResolvedValue(
    AsyncResult.success({ relativeUrl, expiresAt: 1, verificationRequired: true }),
  );

  await expect(useRefreshAssetUrl(environmentId, resource)()).resolves.toBeNull();
  expect(verificationRequiredFor(httpsOrigin)).toBe(true);
  expect(issuedMobileTransferUrl(environmentId, `${httpsOrigin}/api/assets/other.png`)).toBeNull();
});

it("requires the issuing environment's enrollment for verified assets", async () => {
  const httpsOrigin = "https://enrolled-asset.test";
  const relativeUrl = `${httpsOrigin}/api/assets/image.png`;
  const asset = { relativeUrl, verificationRequired: true } as const;
  state.readEnrollment.mockResolvedValueOnce(
    JSON.stringify([
      {
        httpsOrigin,
        environmentId,
        leafSpkiSha256: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      },
    ]),
  );
  await refreshVerifiedRoutes();

  expect(issuedMobileAssetUrl(environmentId, asset)).toBe(relativeUrl);
  expect(issuedMobileAssetUrl("other-environment", asset)).toBeNull();

  state.readEnrollment.mockResolvedValueOnce(null);
  await refreshVerifiedRoutes();
  expect(issuedMobileAssetUrl(environmentId, { relativeUrl })).toBeNull();
});
