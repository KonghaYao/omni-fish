/** Minimal browser/plugin globals for the omni-fish client bundle. */
declare function require(id: string): any;

interface Window {
  __ModuleLoader__: {
    load(definition: { id: string; factory: (require: (id: string) => any) => unknown }): void;
  };
  dshDesktopBoot?: {
    ready?: () => Promise<{ streamBaseUrl?: string }>;
  };
  dshDesktop?: unknown;
  webkitAudioContext?: typeof AudioContext;
}
