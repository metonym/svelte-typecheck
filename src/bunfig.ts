import { pathToFileURL } from "node:url";

import { field } from "./unknown.ts";

// invariant: only `[serve.static] plugins`, never `preload` or `[test]
// preload`, whose modules call `Bun.plugin()` when imported; a
// `[serve.static]` plugin only exports one. Resolved from the bunfig's
// folder, as Bun resolves them.
export function pluginsOf(text: string, dir: string): string[] {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch {
    return [];
  }
  const plugins = field(field(field(parsed, "serve"), "static"), "plugins");
  if (!Array.isArray(plugins)) return [];
  const urls: string[] = [];
  for (const specifier of plugins) {
    if (typeof specifier !== "string") continue;
    try {
      urls.push(pathToFileURL(Bun.resolveSync(specifier, dir)).href);
    } catch {
      // Not installed: as if it weren't listed.
    }
  }
  return urls;
}
