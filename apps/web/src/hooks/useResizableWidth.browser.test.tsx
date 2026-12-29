import { describe, expect, it } from "vite-plus/test";

import { act, render } from "../../test/render";
import { useResizableWidth } from "./useResizableWidth";

const STORAGE_KEY = "test:responsive-panel-width";

function Panel({ defaultWidth }: { defaultWidth: number }) {
  const { width, setWidth, handlers } = useResizableWidth({
    storageKey: STORAGE_KEY,
    defaultWidth,
    minWidth: 160,
    maxWidth: 560,
    edge: "left",
  });
  return (
    <>
      <button onClick={() => setWidth(350)}>{width}</button>
      <div role="separator" style={{ width: 8, height: 40 }} {...handlers} />
    </>
  );
}

function FallbackPanel({ softMaxWidth }: { softMaxWidth: number }) {
  const { width, keepWidth } = useResizableWidth({
    storageKey: `${STORAGE_KEY}:thread`,
    fallbackStorageKey: STORAGE_KEY,
    defaultWidth: 200,
    minWidth: 160,
    maxWidth: 560,
    softMaxWidth,
    edge: "left",
  });
  return <button onClick={keepWidth}>{width}</button>;
}

describe("useResizableWidth", () => {
  it("keeps the width chosen for other panels when the window narrows this one", async () => {
    localStorage.setItem(STORAGE_KEY, "500");
    try {
      await using screen = await render(<FallbackPanel softMaxWidth={560} />, { router: false });
      expect(screen.container.textContent).toBe("500");
      await screen.rerender(<FallbackPanel softMaxWidth={300} />);
      await act(() => screen.container.querySelector("button")!.click());
      await screen.rerender(<FallbackPanel softMaxWidth={560} />);
      expect(screen.container.textContent).toBe("300");
      expect(localStorage.getItem(STORAGE_KEY)).toBe("500");
    } finally {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(`${STORAGE_KEY}:thread`);
    }
  });

  it("follows a responsive default until the user saves a width", async () => {
    const previous = localStorage.getItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
    try {
      // This hook only needs browser storage and React; no navigation is involved.
      await using screen = await render(<Panel defaultWidth={320} />, { router: false });
      expect(screen.container.textContent).toBe("320");
      await screen.rerender(<Panel defaultWidth={200} />);
      expect(screen.container.textContent).toBe("200");

      await act(() => screen.container.querySelector("button")!.click());
      await screen.rerender(<Panel defaultWidth={180} />);
      expect(screen.container.textContent).toBe("350");

      await screen.unmount();
      await using restored = await render(<Panel defaultWidth={200} />, { router: false });
      expect(restored.container.textContent).toBe("350");
    } finally {
      if (previous === null) localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, previous);
    }
  });
});
