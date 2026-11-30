import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary, ViewErrorFallback } from "./ErrorBoundary";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Boom(): never {
  throw new Error("chunk failed");
}

describe("ErrorBoundary", () => {
  it("renders its children when nothing throws", () => {
    render(
      <ErrorBoundary name="Test" fallback={<p>fallback</p>}>
        <p>content</p>
      </ErrorBoundary>
    );
    expect(screen.getByText("content")).toBeTruthy();
  });

  it("contains a render failure to the fallback and keeps siblings mounted", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <>
        <p>toolbar</p>
        <ErrorBoundary name="3D preview" fallback={<ViewErrorFallback viewName="3D preview" />}>
          <Boom />
        </ErrorBoundary>
      </>
    );
    expect(screen.getByText("toolbar")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("The 3D preview couldn’t load.");
    expect(screen.getByRole("button", { name: "Reload page" })).toBeTruthy();
    expect(
      consoleError.mock.calls.some((args) => String(args[0]).includes("3D preview failed to render"))
    ).toBe(true);
  });
});
