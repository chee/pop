/**
 * The plugin entry module, read by patchwork's module-settings worker just to
 * enumerate plugins. That worker has no importmap and structuredClones every
 * plugin entry, so this file has no imports and carries nothing but metadata
 * and `load`. The tool itself is ./tray.ts, imported on the main thread.
 */

export type PluginDescriptor = {
  id: string;
  type: string;
  name: string;
  icon?: string;
  tags?: string[];
  load?: () => Promise<unknown>;
};

export const plugins: PluginDescriptor[] = [
  {
    type: "patchwork:component",
    id: "pop",
    name: "Catalogs",
    icon: "Library",
    tags: ["system-tray"],
    load: async () => (await import("./tray.ts")).default,
  },
];

export default plugins;
