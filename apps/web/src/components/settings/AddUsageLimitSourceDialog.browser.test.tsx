import { EnvironmentId, SECRET_REDACTED, UsageLimitSourceId } from "@xcode/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const updateSettings = vi.hoisted(() =>
  vi.fn((_patch: unknown, options?: { readonly onSaved?: () => void }) => options?.onSaved?.()),
);

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useUpdateEnvironmentSettings: (() => updateSettings) as never,
}));
vi.mock(import("./SecretSourceInput"), async (original) => ({
  ...(await original()),
  useSecretSources: () => [],
}));

import { UsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";

describe("UsageLimitSourceDialog", () => {
  it("adds the hub when Enter is pressed in a field", async () => {
    updateSettings.mockClear();
    const onClose = vi.fn();
    await using _screen = await render(
      <UsageLimitSourceDialog
        target={{ kind: "cliproxy", saved: null }}
        onClose={onClose}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.type(page.getByLabelText("Hub URL"), "https://hub.example.ts.net:8318");
    await userEvent.type(page.getByLabelText("Management key"), "secret-key{Enter}");

    expect(updateSettings).toHaveBeenCalledOnce();
    expect(updateSettings).toHaveBeenCalledWith(
      {
        usageLimitSources: {
          "cliproxy-hub.example.ts.net-8318": expect.objectContaining({
            url: "https://hub.example.ts.net:8318",
            managementKey: "secret-key",
          }),
        },
      },
      expect.anything(),
    );
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("adds a command source with one argument per line", async () => {
    updateSettings.mockClear();
    await using _screen = await render(
      <UsageLimitSourceDialog
        target={{ kind: "command", saved: null }}
        onClose={vi.fn()}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.type(page.getByLabelText("Program"), "/opt/bin/usage-report");
    await userEvent.type(
      page.getByLabelText("Arguments, one per line (optional)"),
      "--format{Enter}json with spaces",
    );
    await expect.element(page.getByRole("button", { name: "Add source" })).toBeEnabled();
    await userEvent.type(page.getByLabelText("Program"), "{Enter}");

    expect(updateSettings).toHaveBeenCalledWith(
      {
        usageLimitSources: {
          "command-usage-report": {
            kind: "command",
            command: "/opt/bin/usage-report",
            args: ["--format", "json with spaces"],
            managementKey: "",
            enabled: true,
          },
        },
      },
      expect.anything(),
    );
  });

  it("edits a source in place and keeps its saved key", async () => {
    updateSettings.mockClear();
    const id = UsageLimitSourceId.make("command-usage-report");
    const config = {
      kind: "command" as const,
      command: "/opt/bin/usage-report",
      args: ["--json"],
      managementKey: SECRET_REDACTED,
      enabled: false,
    };
    await using _screen = await render(
      <UsageLimitSourceDialog
        target={{ kind: config.kind, saved: { id, source: config } }}
        onClose={vi.fn()}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{ [id]: config }}
      />,
    );

    await expect.element(page.getByLabelText("Program")).toHaveValue("/opt/bin/usage-report");
    await expect.element(page.getByRole("button", { name: "Save" })).toBeEnabled();
    await userEvent.type(page.getByLabelText("Name (optional)"), "Router{Enter}");

    expect(updateSettings).toHaveBeenCalledWith(
      {
        usageLimitSources: {
          [id]: { ...config, label: "Router" },
        },
      },
      expect.anything(),
    );
  });

  it("does not send a saved token to a new endpoint", async () => {
    updateSettings.mockClear();
    const id = UsageLimitSourceId.make("http-quota.test");
    const config = {
      kind: "http" as const,
      url: "https://quota.test/v1",
      managementKey: SECRET_REDACTED,
      enabled: true,
    };
    await using _screen = await render(
      <UsageLimitSourceDialog
        target={{ kind: config.kind, saved: { id, source: config } }}
        onClose={vi.fn()}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{ [id]: config }}
      />,
    );

    await userEvent.fill(page.getByLabelText("Endpoint URL"), "https://other.test/v2");
    await userEvent.type(page.getByLabelText("Endpoint URL"), "{Enter}");

    expect(updateSettings).toHaveBeenCalledWith(
      {
        usageLimitSources: { [id]: { ...config, url: "https://other.test/v2", managementKey: "" } },
      },
      expect.anything(),
    );
  });
});
