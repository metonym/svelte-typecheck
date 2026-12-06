import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { field, isRecord, stringOf } from "./unknown.ts";

/** A `preprocess` entry from a Svelte config. */
export type Preprocessor = Record<string, unknown>;

/** What the compiler pass reads from the project's Svelte config. */
export interface SvelteConfig {
  preprocess?: Preprocessor[] | undefined;
  /** As svelte-check compiles: `dev`, then the config's. */
  compilerOptions: Record<string, unknown>;
  /**
   * Whether a config loaded. Without one, svelte-check strips a
   * `lang="ts"` script's types before it compiles.
   */
  found?: boolean | undefined;
  // Unset in a config rebuilt from a cache's shape, which needs none.
  extensions?: string[] | undefined;
}

interface RawConfig {
  preprocess?: Preprocessor | Preprocessor[];
  compilerOptions?: Record<string, unknown>;
  extensions?: unknown;
}

const VITE_CONFIGS = ["js", "mjs", "ts", "cjs", "mts", "cts"].map(
  (ext) => `vite.config.${ext}`,
);
/**
 * `svelte.config.ts` only where the runtime runs TypeScript: Bun, or Node
 * 22.6+ stripping types.
 */
const SVELTE_CONFIGS = [
  "js",
  "cjs",
  "mjs",
  ...(process.versions.bun || field(process.features, "typescript")
    ? ["ts", "mts"]
    : []),
].map((ext) => `svelte.config.${ext}`);
const SVELTE_CONFIG = /^svelte\.config\./;
const VITE_CONFIG = /^vite\.config\./;
// What a Svelte config has and a Vite config doesn't, so a file of
// either, by another name, can be told apart without starting Vite.
const SVELTE_CONFIG_KEYS = [
  "compilerOptions",
  "extensions",
  "kit",
  "onwarn",
  "preprocess",
  "vitePlugin",
];
const BUNFIG = "bunfig.toml";
// Bun reads TOML and runs its plugins; Node, neither, so a run there
// never looks for a bunfig.toml.
const IN_BUN = typeof Bun !== "undefined";

/**
 * The project's Svelte config, found as svelte-check finds it (through
 * `@sveltejs/load-config`): from `dir` up, a folder's vite.config first,
 * resolved by the project's own Vite for SvelteKit's or
 * vite-plugin-svelte's options, then its svelte.config; under Bun, in a
 * folder with neither, a Svelte plugin its bunfig.toml lists in
 * `[serve.static] plugins`. A config file whose default export is a
 * Svelte plugin is read through its `api.options`. Nothing found, or a
 * config that fails to load, is no config.
 */
export async function svelteConfigOf(
  dir: string,
  explicit?: string,
): Promise<SvelteConfig> {
  const loaded = explicit ? await fromFile(explicit) : await fromDir(dir);
  const config = loaded ?? {};
  const { preprocess } = config;
  return {
    preprocess:
      preprocess && (Array.isArray(preprocess) ? preprocess : [preprocess]),
    compilerOptions: { dev: true, ...config.compilerOptions },
    found: loaded !== undefined,
    extensions: Array.isArray(config.extensions)
      ? config.extensions.filter(
          (ext): ext is string => typeof ext === "string",
        )
      : [".svelte"],
  };
}

/**
 * What the config found from `dir` (or `explicit`) depends on: every
 * vite.config and svelte.config from there up, and under Bun the
 * bunfig.toml of each folder with neither, each path and its text.
 * Cheap to read, so a cache of the compiler pass can tell whether the
 * config changed without loading it.
 */
export function configFingerprint(dir: string, explicit?: string): string {
  const parts: string[] = [];
  for (const path of configFilesOf(dir, explicit))
    try {
      parts.push(path, readFileSync(path, "utf-8"));
    } catch {
      // Gone between the check and the read.
    }
  return JSON.stringify(parts);
}

// Each file the config found from `dir` can be, so a change to any is a
// change to the config.
export function configFilesOf(dir: string, explicit?: string): string[] {
  if (explicit) return [explicit];
  const found: string[] = [];
  for (let at = dir; ; at = dirname(at)) {
    const before = found.length;
    for (const name of [...VITE_CONFIGS, ...SVELTE_CONFIGS]) {
      const path = join(at, name);
      if (existsSync(path)) found.push(path);
    }
    // Read only where neither is, as `fromDir` reads it.
    if (IN_BUN && found.length === before) {
      const bunfig = join(at, BUNFIG);
      if (existsSync(bunfig)) found.push(bunfig);
    }
    if (dirname(at) === at) return found;
  }
}

/**
 * Whether loading the config found from `dir` (or `explicit`) changes the
 * working directory: a vite.config outside it, whose SvelteKit (before 3)
 * reads svelte.config.js from there.
 */
export function configNeedsChdir(dir: string, explicit?: string): boolean {
  // Real paths both: `dir` may name the cwd through a symlink, as `/tmp`
  // does `/private/tmp` on macOS.
  const cwd = realPath(process.cwd());
  if (explicit)
    return (
      !SVELTE_CONFIG.test(basename(explicit)) &&
      realPath(dirname(explicit)) !== cwd
    );
  for (let at = realPath(dir); ; at = dirname(at)) {
    if (at !== cwd && firstIn(at, VITE_CONFIGS)) return true;
    if (dirname(at) === at) return false;
  }
}

/** The path with its symlinks resolved, or as given if it doesn't exist. */
export const realPath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const firstIn = (dir: string, names: string[]) =>
  names.map((name) => join(dir, name)).find((path) => existsSync(path));

async function fromFile(path: string): Promise<RawConfig | undefined> {
  const name = basename(path);
  if (SVELTE_CONFIG.test(name)) return fromSvelteConfig(path);
  // perf[a Svelte plugin by --config]: a Svelte config or plugin by
  // another name, such as svelte-bun's module, is read without starting
  // Vite (63 → 0.51 ms on Bun and 76 → 0.44 on Node, in a project with
  // Vite 8); anything else is a Vite config.
  if (!VITE_CONFIG.test(name)) {
    const plain = await fromSvelteConfig(path);
    if (isRecord(plain) && SVELTE_CONFIG_KEYS.some((key) => key in plain))
      return plain;
  }
  const result = await fromVite(dirname(path), path);
  return result === "error" ? undefined : (result ?? fromSvelteConfig(path));
}

async function fromDir(dir: string): Promise<RawConfig | undefined> {
  for (let at = dir; ; at = dirname(at)) {
    const vite = firstIn(at, VITE_CONFIGS);
    // eslint-disable-next-line eslint/no-await-in-loop -- the nearest folder with a config wins
    const result = vite ? await fromVite(at, vite) : undefined;
    if (result && result !== "error") return result;
    const svelte = firstIn(at, SVELTE_CONFIGS);
    if (svelte) return fromSvelteConfig(svelte);
    // A vite.config that fails, with no svelte.config beside it, ends
    // the search.
    if (result === "error") return;
    if (!vite && IN_BUN) {
      // eslint-disable-next-line eslint/no-await-in-loop -- the nearest folder with a config wins
      const plugin = await fromBunfig(join(at, BUNFIG));
      if (plugin) return plugin;
    }
    if (dirname(at) === at) return;
  }
}

async function fromSvelteConfig(path: string): Promise<RawConfig | undefined> {
  try {
    const config = (
      (await import(pathToFileURL(path).href)) as { default?: RawConfig }
    ).default;
    return isSveltePlugin(config) ? config.api.options : config;
  } catch {
    return;
  }
}

// compat: a plugin says what it compiles with in `api.options`, as
// vite-plugin-svelte's and svelte-bun's do; known by that shape, so any
// plugin that follows them is read, whatever its name.
function isSveltePlugin(
  value: unknown,
): value is { api: { options: RawConfig } } {
  const options = field(field(value, "api"), "options");
  return (
    isRecord(options) && ("preprocess" in options || "extensions" in options)
  );
}

// The first Svelte plugin of those a bunfig.toml's `[serve.static]
// plugins` lists. Most bunfigs list none, so one without the word never
// loads the module that parses it.
async function fromBunfig(path: string): Promise<RawConfig | undefined> {
  if (!existsSync(path)) return;
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return;
  }
  if (!text.includes("plugins")) return;
  const { pluginsOf } = await import("./bunfig.ts");
  for (const url of pluginsOf(text, dirname(path))) {
    let plugin: unknown;
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- the first wins, and the rest aren't loaded
      plugin = field(await import(url), "default");
    } catch {
      continue;
    }
    if (isSveltePlugin(plugin)) return plugin.api.options;
  }
  return;
}

interface VitePlugin {
  name: string;
  api?: { options?: RawConfig };
}
interface Vite {
  resolveConfig(
    config: { root: string; configFile: string; logLevel: "error" },
    command: "serve",
  ): Promise<{ plugins: readonly VitePlugin[] }>;
}

let resolving: Promise<unknown> = Promise.resolve();

/**
 * The options a vite.config gives SvelteKit's plugin or
 * vite-plugin-svelte, by the project's own Vite; `undefined` with neither
 * (or no Vite), or `"error"` when the config fails.
 */
async function fromVite(
  root: string,
  configFile: string,
): Promise<RawConfig | "error" | undefined> {
  const vite = await importVite(root);
  if (!vite) return;
  // One at a time: SvelteKit before 3 reads svelte.config.js from the cwd.
  const previous = resolving;
  let done = () => {};
  resolving = new Promise<void>((resolve) => {
    done = resolve;
  });
  await previous;
  const cwd = process.cwd();
  try {
    process.chdir(root);
  } catch {
    // A worker can't change its cwd.
  }
  try {
    const { plugins } = await vite.resolveConfig(
      { root, configFile, logLevel: "error" },
      "serve",
    );
    const options = (name: string) =>
      plugins.find((p) => p.name === name)?.api?.options;
    return (
      options("vite-plugin-sveltekit-setup") ??
      options("vite-plugin-svelte:config")
    );
  } catch {
    return "error";
  } finally {
    try {
      process.chdir(cwd);
    } catch {
      // As above.
    }
    done();
  }
}

/**
 * The project's Vite, by its package's ESM entry; never a dependency
 * of ours.
 */
async function importVite(root: string): Promise<Vite | undefined> {
  try {
    const pkgPath = createRequire(join(root, "package.json")).resolve(
      "vite/package.json",
    );
    const pkg: unknown = JSON.parse(readFileSync(pkgPath, "utf-8"));
    const entry =
      importEntry(field(field(pkg, "exports"), ".")) ??
      stringOf(pkg, "module") ??
      stringOf(pkg, "main");
    if (!entry) return;
    return (await import(
      pathToFileURL(join(dirname(pkgPath), entry)).href
    )) as Vite;
  } catch {
    return;
  }
}

function importEntry(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (!isRecord(entry)) return;
  const { import: imported, default: fallback } = entry;
  if (typeof imported === "string") return imported;
  const nested = stringOf(imported, "default");
  if (nested !== undefined) return nested;
  return typeof fallback === "string" ? fallback : undefined;
}
