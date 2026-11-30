import type { ComponentProps } from "react";
import { deferredModule } from "./shared/DeferredDialog";
import type ImportWizard from "./imports/ImportWizard";
import type { SettingsDialog } from "./dialogs/SettingsDialog";
import type { ExportPdfDialog } from "./dialogs/ExportPdfDialog";
import type { ExportChecklistDialog } from "./dialogs/ExportChecklistDialog";

// App-level dialogs fetched on first open rather than right after boot (see
// DeferredDialog). They live here, apart from AppDialogs, so the buttons and
// menus that open them can warm the code on hover/focus without importing the
// dialog host.

export const importWizardModule = deferredModule<ComponentProps<typeof ImportWizard>>(() =>
  import("./imports/ImportWizard").then((module) => module.default)
);

export const settingsDialogModule = deferredModule<ComponentProps<typeof SettingsDialog>>(() =>
  import("./dialogs/SettingsDialog").then((module) => module.SettingsDialog)
);

export const exportPdfDialogModule = deferredModule<ComponentProps<typeof ExportPdfDialog>>(() =>
  import("./dialogs/ExportPdfDialog").then((module) => module.ExportPdfDialog)
);

// The checklist export itself dynamically imports SheetJS when it runs.
export const exportChecklistDialogModule = deferredModule<
  ComponentProps<typeof ExportChecklistDialog>
>(() => import("./dialogs/ExportChecklistDialog").then((module) => module.ExportChecklistDialog));

// Intent prefetch: a failure here is silent; the open itself retries and shows
// the error shell.
const warm = (module: { preload: () => Promise<unknown> }) => () => {
  module.preload().catch(() => {});
};

export const preloadImportWizard = warm(importWizardModule);
export const preloadSettingsDialog = warm(settingsDialogModule);
// The Export menu offers both, so opening it warms both.
export const preloadExportDialogs = () => {
  warm(exportPdfDialogModule)();
  warm(exportChecklistDialogModule)();
};
