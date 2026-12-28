import { AssistantId, EnvironmentId, ThreadId } from "@xcode/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ChatHeader } from "./ChatHeader";

const persisted = vi.hoisted(() => ({
  title: "",
  owner: null as null | {
    kind: "canonical" | "child";
    environmentId: EnvironmentId;
    assistantId: AssistantId;
    canonicalThreadId: ThreadId;
    name: string;
  },
}));
const openMenu = vi.hoisted(() => vi.fn());
vi.mock(import("../assistants/useAssistantHome"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssistantThreadOwner: () => persisted.owner,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: ({ threadRef }) => ({
    openMenu: () => openMenu(threadRef?.threadId),
    closeMenu: () => {},
    readMenu: () => null,
  }),
}));

function header(title: string) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        originTitle={null}
        originDescription={null}
        onOpenOrigin={() => {}}
        rightPanelOpen={false}
        rightPanelRail={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    persisted.owner = null;
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    openMenu.mockClear();
    const outside = screen.getByText("Outside rename");
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await outside.click();

    await expect.element(input).not.toBeInTheDocument();
    await expect
      .element(
        finish === "Enter"
          ? screen.getByRole("button", { name: "Thread actions for Fix login redirect" })
          : outside,
      )
      .toHaveFocus();
    expect(openMenu).not.toHaveBeenCalled();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Thread actions for Another concurrent title" }))
      .toHaveFocus();
    expect(persisted.title).toBe("My edited title");
  },
);

it("titles an agent's Home as Home under the agent and offers no rename there", async () => {
  persisted.title = "Scholar";
  persisted.owner = {
    kind: "canonical",
    environmentId: EnvironmentId.make("environment"),
    assistantId: AssistantId.make("scholar"),
    canonicalThreadId: ThreadId.make("thread"),
    name: "Scholar",
  };
  await using screen = await render(header(persisted.title));
  await expect
    .element(screen.getByRole("button", { name: "Options for agent Scholar" }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Thread actions for Home" }).dblClick();
  await expect
    .element(screen.getByRole("textbox", { name: "Thread title" }))
    .not.toBeInTheDocument();
  expect(persisted.title).toBe("Scholar");
});

it("does not open the current thread's menu when the parent is right-clicked", async () => {
  persisted.owner = null;
  openMenu.mockClear();
  await using screen = await render(
    <ChatHeader
      activeThreadEnvironmentId={EnvironmentId.make("environment")}
      activeThreadId={ThreadId.make("thread")}
      activeThreadTitle="Child thread"
      isServerThread
      activeProject={null}
      originTitle="Parent thread"
      originDescription="Open parent thread: Parent thread"
      onOpenOrigin={() => {}}
      originThreadEnvironmentId={EnvironmentId.make("environment")}
      originThreadId={ThreadId.make("parent")}
      rightPanelOpen={false}
      rightPanelRail={false}
    />,
  );
  await screen
    .getByRole("button", { name: "Open parent thread: Parent thread" })
    .click({ button: "right" });
  expect(openMenu).not.toHaveBeenCalledWith("thread");
  expect(openMenu).toHaveBeenLastCalledWith("parent");

  await screen
    .getByRole("button", { name: "Thread actions for Child thread" })
    .click({ button: "right" });
  expect(openMenu).toHaveBeenLastCalledWith("thread");
});
