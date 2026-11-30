import { useEffect, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "./dialog";

afterEach(cleanup);

// Opened from state, the way every Sightlines dialog is (no DialogTrigger).
function Harness({
  removeOpenerOnOpen = false,
  fromMenu = false
}: {
  removeOpenerOnOpen?: boolean;
  fromMenu?: boolean;
}) {
  const [open, setOpen] = useState(false);
  // Like a real Radix menu, the menu outlives the dialog's mount (its exit
  // animation) and is gone a moment later.
  const [menuGone, setMenuGone] = useState(false);
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => setMenuGone(true), 0);
    return () => window.clearTimeout(timer);
  }, [open]);
  const opener =
    removeOpenerOnOpen && open ? null : (
      <button type="button" onClick={() => setOpen(true)}>
        Open settings
      </button>
    );
  return (
    <>
      {fromMenu ? (
        <>
          <button id="menu-trigger" type="button">
            Export
          </button>
          {/* Radix menu content is labelled by its trigger. */}
          {menuGone ? null : (
            <div aria-labelledby="menu-trigger" role="menu">
              {opener}
            </div>
          )}
        </>
      ) : (
        opener
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Settings</DialogTitle>
          <button type="button">Inside</button>
        </DialogContent>
      </Dialog>
    </>
  );
}

describe("DialogContent focus return", () => {
  it("returns focus to the element that had it when the dialog opened", async () => {
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Open settings" });
    opener.focus();
    fireEvent.click(opener);
    await screen.findByRole("dialog");
    await waitFor(() => expect(document.activeElement).not.toBe(opener));

    act(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(opener);
  });

  it("does not throw when the opener left the DOM while the dialog was open", async () => {
    render(<Harness removeOpenerOnOpen />);
    const opener = screen.getByRole("button", { name: "Open settings" });
    opener.focus();
    fireEvent.click(opener);
    await screen.findByRole("dialog");

    act(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(opener.isConnected).toBe(false);
  });

  it("returns focus to the menu trigger when opened from a menu item", async () => {
    render(<Harness fromMenu />);
    const item = screen.getByRole("button", { name: "Open settings" });
    item.focus();
    fireEvent.click(item);
    await screen.findByRole("dialog");

    act(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Export" }));
  });
});
