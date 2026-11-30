import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "../ui/button";

type ErrorBoundaryProps = {
  // Rendered in place of the children once one of them throws.
  fallback: ReactNode;
  // Logged alongside the error so a console report says which boundary caught it.
  name: string;
  children: ReactNode;
};

// React offers no hook equivalent: catching a render error (including a lazy()
// chunk that failed to download) needs a class with getDerivedStateFromError.
// There is no in-place retry on purpose — Chromium caches a failed dynamic
// import() per URL (whatwg/html#6768), and a chunk 404 after a deploy cannot
// succeed anyway; reloading the page is the recovery that always works (see
// DeferredDialog). A boundary that unmounts (switching views) starts fresh.
export class ErrorBoundary extends Component<ErrorBoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`[Sightlines] ${this.props.name} failed to render`, error, info.componentStack);
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

// The fallback for one lazily loaded drawing surface (Elevation, 3D): the rest
// of the app — panes, toolbar, other views — keeps working around it.
export function ViewErrorFallback({ viewName }: { viewName: string }) {
  return (
    <div className="drawing-surface-empty" role="alert">
      <div className="canvas-empty">
        <p className="empty-copy">The {viewName} couldn’t load.</p>
        <p className="empty-copy">
          Usually the connection dropped or Sightlines was updated since this page opened. Your
          project is unaffected; the other views still work.
        </p>
        <Button className="inspector-action" onClick={() => window.location.reload()}>
          Reload page
        </Button>
      </div>
    </div>
  );
}

// The last-resort fallback around the whole app. Projects live in this
// browser's storage, not in the page, so reloading resumes from the last save.
export function AppErrorFallback() {
  return (
    <div className="app-error-fallback" role="alert">
      <div className="canvas-empty">
        <p className="empty-copy">Sightlines hit an unexpected error.</p>
        <p className="empty-copy">
          Your projects are stored in this browser. Reloading picks up from the last save.
        </p>
        <Button className="inspector-action" onClick={() => window.location.reload()}>
          Reload page
        </Button>
      </div>
    </div>
  );
}
