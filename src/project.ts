import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import { glob, matcher } from "./glob.ts";
import { field, isRecord, SvelteTypecheckError } from "./unknown.ts";

// A string matches first, so a comment or comma inside one stays.
const COMMENT = /("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const TRAILING_COMMA = /("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g;
const BOM = /^\uFEFF/;
// compat: a brace or comma in a tsconfig's `include` or `exclude`, or in
// its folder's path, matches itself.
const WILDCARD = /[*?]/;
const TSCONFIG_GLOB = { braces: false };
// Either separator ends the last segment, so `D:\\a\\.tmp\\b` has
// no extension.
const HAS_EXTENSION = /\.[^/\\]+$/;
const NODE_MODULES_JS = /\/node_modules\/.+\.[cm]?js$/;
const DEFAULT_EXCLUDE = ["node_modules", "bower_components", "jspm_packages"];
// compat: TypeScript resolves a `${configDir}` path from the folder of
// the tsconfig it compiles, not of the one that sets it, and doesn't
// rebase it.
const CONFIG_DIR = /^\$\{configDir\}/i;
// Written expanded where the generated tsconfig extends the project's,
// since `${configDir}` would resolve from the generated one's folder.
const CONFIG_DIR_OPTIONS = ["baseUrl", "rootDir", "typeRoots"] as const;

// compat: a tsconfig allows comments, trailing commas and a byte order
// mark, so `JSON.parse` alone can't read one.
function parseJsonc(text: string): unknown {
  const kept = (_: string, string?: string) => string ?? " ";
  return JSON.parse(
    text.replace(BOM, "").replace(COMMENT, kept).replace(TRAILING_COMMA, kept),
  );
}

interface RawConfig {
  extends?: string | string[];
  include?: string[];
  exclude?: string[];
  files?: string[];
  references?: unknown[];
  compilerOptions?: {
    rootDirs?: string[];
    rootDir?: string;
    typeRoots?: string[];
    baseUrl?: string;
    paths?: Record<string, string[]>;
    checkJs?: boolean;
    allowJs?: boolean;
    skipLibCheck?: boolean;
    noUncheckedSideEffectImports?: boolean;
    moduleResolution?: string;
    module?: string;
    target?: string;
    outDir?: string;
    declarationDir?: string;
  };
}

/**
 * `include`, `exclude`, `files`, `rootDirs` and `paths` as absolute paths,
 * `extends` applied.
 */
interface Inputs {
  include?: string[];
  exclude?: string[];
  files?: string[];
  rootDirs?: string[];
  baseUrl?: string;
  /** Relative to `baseUrl`, or the folder of the tsconfig that sets them. */
  paths?: Record<string, string[]>;
  checkJs?: boolean;
  allowJs?: boolean;
  skipLibCheck?: boolean;
  noUncheckedSideEffectImports?: boolean;
  moduleResolution?: string;
  module?: string;
  target?: string;
  /** `include` and `exclude` as written, relative to the tsconfig read first. */
  includeSpecs?: string[];
  excludeSpecs?: string[];
  outDir?: string;
  declarationDir?: string;
  /**
   * The options in `CONFIG_DIR_OPTIONS` set with `${configDir}`, as
   * absolute paths.
   */
  configDirOptions?: ConfigDirOptions;
}

type ConfigDirOptions = Partial<
  Record<(typeof CONFIG_DIR_OPTIONS)[number], string | string[]>
>;

// `${configDir}` is the folder of the one read first, since TypeScript
// resolves it from the tsconfig it compiles.
function readInputs(
  path: string,
  read: string[] = [],
  configDir = dirname(path),
): Inputs {
  read.push(path);
  const config = parseJsonc(readFileSync(path, "utf-8")) as RawConfig;
  const dir = dirname(path);
  const at = (from: string, p: string) =>
    CONFIG_DIR.test(p)
      ? resolve(configDir, p.replace(CONFIG_DIR, "./"))
      : resolve(from, p);
  const absolute = (list: string[] | undefined) => list?.map((p) => at(dir, p));
  let inputs: Inputs = {};
  const bases =
    typeof config.extends === "string" ? [config.extends] : config.extends;
  for (const base of bases ?? []) {
    const basePath = extendedPath(path, base);
    const baseInputs = readInputs(basePath, read, configDir);
    // compat: rebased as TypeScript rewrites them, from the base's folder
    // to this one's.
    const difference = toPosix(relative(dir, dirname(basePath)));
    const rebase = (specs: string[] | undefined) =>
      specs?.map((spec) =>
        difference && !isAbsolute(spec) && !CONFIG_DIR.test(spec)
          ? `${difference}/${spec}`
          : spec,
      );
    inputs = {
      ...inputs,
      ...defined({
        ...baseInputs,
        includeSpecs: rebase(baseInputs.includeSpecs),
        excludeSpecs: rebase(baseInputs.excludeSpecs),
      }),
    };
  }
  const options = config.compilerOptions;
  const baseUrl = options?.baseUrl ? at(dir, options.baseUrl) : undefined;
  const pathsBase = baseUrl ?? inputs.baseUrl ?? dir;
  // Set here, an option replaces the one inherited, so it's dropped even
  // when the new value has no `${configDir}`.
  const configDirOptions = { ...inputs.configDirOptions };
  for (const name of CONFIG_DIR_OPTIONS) {
    const value = options?.[name];
    if (value === undefined) continue;
    delete configDirOptions[name];
    if (typeof value === "string") {
      if (CONFIG_DIR.test(value)) configDirOptions[name] = at(dir, value);
    } else if (value.some((p) => CONFIG_DIR.test(p)))
      configDirOptions[name] = value.map((p) => at(dir, p));
  }
  return {
    ...inputs,
    ...defined({
      include: absolute(config.include),
      exclude: absolute(config.exclude),
      files: absolute(config.files),
      rootDirs: absolute(options?.rootDirs),
      checkJs: options?.checkJs,
      allowJs: options?.allowJs,
      skipLibCheck: options?.skipLibCheck,
      noUncheckedSideEffectImports: options?.noUncheckedSideEffectImports,
      moduleResolution: options?.moduleResolution,
      module: options?.module,
      target: options?.target,
      includeSpecs: config.include,
      excludeSpecs: config.exclude,
      outDir: options?.outDir && at(dir, options.outDir),
      declarationDir:
        options?.declarationDir && at(dir, options.declarationDir),
      baseUrl,
      configDirOptions,
      paths:
        options?.paths &&
        Object.fromEntries(
          Object.entries(options.paths).map(([key, targets]) => [
            key,
            targets.map((t) => at(pathsBase, t)),
          ]),
        ),
    }),
  };
}

// Loose, so a caller can pass fields it may lack; `defined` drops them.
type Loose<T> = { [K in keyof T]?: T[K] | undefined };

function defined(inputs: Loose<Inputs>): Inputs {
  return Object.fromEntries(
    Object.entries(inputs).filter(([, value]) => value !== undefined),
  );
}

const fileExists = (path: string) =>
  statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

function findUp(from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const path = join(dir, name);
    if (fileExists(path)) return path;
    if (dirname(dir) === dir) return;
  }
}

// compat: as TypeScript finds what a tsconfig `extends`: a path or a
// package's file, `.json` optional, or the tsconfig in a package, which
// its package.json's `tsconfig` can name.
function extendedPath(tsconfig: string, base: string): string {
  const dir = dirname(tsconfig);
  if (base.startsWith(".") || isAbsolute(base)) {
    const path = resolve(dir, base);
    return (
      [path, `${path}.json`, join(path, "tsconfig.json")].find(fileExists) ??
      path
    );
  }
  const name = join("node_modules", base);
  const manifest = findUp(dir, join(name, "package.json"));
  const named =
    manifest && field(JSON.parse(readFileSync(manifest, "utf-8")), "tsconfig");
  const inPackage = typeof named === "string" ? named : "tsconfig.json";
  return (
    findUp(dir, name) ??
    findUp(dir, `${name}.json`) ??
    findUp(dir, join(name, inPackage)) ??
    // What the package's `exports` maps it to.
    createRequire(tsconfig).resolve(base)
  );
}

// compat: the nearer of tsconfig.json and jsconfig.json, from `dir` up,
// as svelte-check picks.
function findTsconfig(dir: string): string | undefined {
  const ts = findUp(dir, "tsconfig.json");
  const js = findUp(dir, "jsconfig.json");
  return ts && (!js || ts.length >= js.length) ? ts : js;
}

const toPosix = (path: string) => path.split(sep).join("/");
// compat: as svelte-check's TypeScript prints a path: `/`-separated, a
// Windows drive lowercase.
export const asTypeScriptPath = (path: string): string =>
  toPosix(path).replace(/^[A-Z]:/, (drive) => drive.toLowerCase());

function splitGlob(pattern: string): [base: string, rest: string] {
  const parts = toPosix(pattern).split("/");
  const at = parts.findIndex((part) => WILDCARD.test(part));
  if (at === -1) return [pattern, ""];
  return [parts.slice(0, at).join("/") || "/", parts.slice(at).join("/")];
}

// compat: a tsconfig `include` entry as a glob for `.svelte` files, as
// svelte-check reads it.
function svelteGlobOf(
  pattern: string,
  extension = ".svelte",
): string | undefined {
  if (pattern.endsWith(extension)) return pattern;
  if (WILDCARD.test(pattern))
    return pattern.endsWith("*")
      ? `${pattern.slice(0, -1)}*${extension}`
      : undefined;
  // A folder, or a file that isn't a component.
  return HAS_EXTENSION.test(pattern)
    ? undefined
    : `${pattern}/**/*${extension}`;
}

// The files an `include` and `files` name with an extension, as
// svelte-check finds components, so pages are found the same way.
function includedFiles(
  include: string[],
  files: Set<string>,
  extension = ".svelte",
): string[] {
  const found = new Set<string>(
    [...files].filter((f) => f.endsWith(extension)),
  );
  for (const pattern of include) {
    const extensionGlob = svelteGlobOf(pattern, extension);
    if (!extensionGlob) continue;
    const [base, rest] = splitGlob(extensionGlob);
    if (!rest) {
      if (existsSync(base)) found.add(base);
      continue;
    }
    if (!existsSync(base)) continue;
    for (const rel of glob(base, [rest], TSCONFIG_GLOB))
      found.add(join(base, rel));
  }
  return [...found].sort();
}

// compat: as in a tsconfig, a pattern without a wildcard also names
// a folder.
function absoluteMatcher(patterns: string[]): (path: string) => boolean {
  const globs = patterns.flatMap((p) => {
    const posix = toPosix(p);
    return WILDCARD.test(posix) ? [posix] : [posix, `${posix}/**`];
  });
  const matches = matcher(
    globs.map((g) => g.replace(/^\//, "")),
    TSCONFIG_GLOB,
  );
  return (path) => matches(toPosix(path).replace(/^\//, ""));
}

/** What a run checks and reports, by svelte-check's rules. */
export interface Project {
  /** The tsconfig, or `undefined` for none. */
  tsconfig?: string | undefined;
  /** The components to check, as absolute paths. */
  components: string[];
  /**
   * The tsconfig's `files`, `include` and `exclude`, as absolute paths
   * and patterns.
   */
  files: string[];
  include: string[];
  exclude: string[];
  /** The tsconfig's `rootDirs`, as absolute paths. */
  rootDirs: string[];
  /** The tsconfig and those it extends. */
  configFiles: string[];
  /** The tsconfig's `paths`, with absolute targets. */
  paths: Record<string, string[]>;
  /** The tsconfig's `baseUrl`, as an absolute path. */
  baseUrl?: string | undefined;
  /** Whether a JS component's types are checked. */
  checkJs: boolean;
  /** Whether a JS component is in the program at all, or untyped. */
  allowJs: boolean;
  /** Whether a declaration file's errors go unreported. */
  skipLibCheck: boolean;
  /** The tsconfig's `target`, `module` and `moduleResolution`, as written. */
  options: {
    target?: string | undefined;
    module?: string | undefined;
    moduleResolution?: string | undefined;
  };

  /** Whether a side-effect import must resolve, or the checker's default. */
  noUncheckedSideEffectImports?: boolean | undefined;
  /** Whether an import of a package reads its `exports`. */
  readsExports: boolean;

  /**
   * `baseUrl`, `rootDir` and `typeRoots` with `${configDir}`, expanded: a
   * tsconfig that extends the project's from elsewhere expands it there.
   */
  configDirOptions: ConfigDirOptions;
  /** The tsconfig's own `include` and `exclude`, as written. */
  raw: { include?: string[]; exclude?: string[] };
  /**
   * What TypeScript's "No inputs were found" names, when it would report
   * one: not with a `files` list or project `references`.
   */
  inputSpecs?: { include: string[]; exclude: string[] } | undefined;
  /** Whether a TS or JS file's errors are reported. */
  reports(path: string): boolean;
}

interface ProjectOptions {
  workspace: string;
  /**
   * A path relative to the workspace, `false` for none, or found from the
   * workspace up.
   */
  tsconfig?: string | false | undefined;
  /** With no tsconfig: folders and files to skip, relative to the workspace. */
  ignore?: string[] | undefined;
  /**
   * Globs of components relative to the workspace, instead of
   * the tsconfig's.
   */
  components?: string[] | undefined;
}

// With a tsconfig (given, or the nearest from the workspace up), the
// components it includes, and its TS and JS files' errors reported too.
// With none, every component under the workspace but `ignore`, and
// only theirs.
export function projectOf(options: ProjectOptions): Project {
  const { workspace } = options;
  const tsconfig = tsconfigOf(workspace, options.tsconfig);
  if (options.tsconfig && tsconfig && !existsSync(tsconfig))
    throw new SvelteTypecheckError(
      "TC_TSCONFIG_NOT_FOUND",
      `Could not find tsconfig/jsconfig file at ${tsconfig}`,
    );

  if (!tsconfig) {
    const isIgnored = ignoreMatcher(options.ignore ?? []);
    const components = glob(workspace, options.components ?? ["**/*.svelte"])
      .filter((rel) => !isIgnored(rel))
      .map((rel) => join(workspace, rel));
    return {
      components,
      files: [],
      include: [],
      exclude: [],
      rootDirs: [],
      configFiles: [],
      paths: {},
      // svelte-check's options with no tsconfig.
      checkJs: true,
      allowJs: true,
      skipLibCheck: true,
      options: {},
      readsExports: true,

      configDirOptions: {},
      raw: {},
      reports: () => false,
    };
  }

  const configFiles: string[] = [];
  const inputs = readInputs(tsconfig, configFiles);
  const raw = parseJsonc(readFileSync(tsconfig, "utf-8")) as RawConfig;
  const include =
    inputs.include ?? (inputs.files ? [] : [join(dirname(tsconfig), "**/*")]);
  const exclude =
    inputs.exclude ?? DEFAULT_EXCLUDE.map((p) => join(dirname(tsconfig), p));
  const files = new Set(inputs.files ?? []);
  const isExcluded = absoluteMatcher(exclude);

  let components: string[];
  if (options.components)
    components = glob(workspace, options.components).map((rel) =>
      join(workspace, rel),
    );
  else components = includedFiles(include, files);
  components = components.filter((path) => !isExcluded(path));

  return {
    tsconfig,
    components,
    files: inputs.files ?? [],
    include,
    exclude,
    rootDirs: inputs.rootDirs ?? [],
    configFiles,
    // A package's subpath imports (`#lib/*`) work as `paths` do, after them.
    paths: { ...importsOf(dirname(tsconfig)), ...inputs.paths },
    baseUrl: inputs.baseUrl,
    checkJs: inputs.checkJs ?? false,
    // A jsconfig.json allows JS by default, and `checkJs` does too.
    allowJs:
      inputs.allowJs ??
      (basename(tsconfig) === "jsconfig.json" || inputs.checkJs === true),
    skipLibCheck: inputs.skipLibCheck ?? false,
    options: {
      target: inputs.target,
      module: inputs.module,
      moduleResolution: inputs.moduleResolution,
    },

    noUncheckedSideEffectImports: inputs.noUncheckedSideEffectImports,
    // Resolution from before `exports` doesn't read them.
    readsExports: !LEGACY_RESOLUTION.test(inputs.moduleResolution ?? ""),

    configDirOptions: inputs.configDirOptions ?? {},
    raw,
    inputSpecs:
      inputs.files || raw.references
        ? undefined
        : {
            include: inputs.includeSpecs ?? ["**/*"],
            exclude:
              inputs.excludeSpecs ??
              // With none, TypeScript excludes its outputs.
              [inputs.outDir, inputs.declarationDir].flatMap((dir) =>
                dir ? [asTypeScriptPath(dir)] : [],
              ),
          },
    // As svelte-check: every file in the program, but JS in node_modules.
    reports: (path) => !NODE_MODULES_JS.test(toPosix(path)),
  };
}

// Pages, files in the config's other extensions, are found as components
// are, by the tsconfig's `include` and `exclude`, or under the workspace
// less `ignore`, so a folder the tsconfig leaves out has none checked.
export function pagesOf(
  project: Project,
  options: Pick<ProjectOptions, "workspace" | "ignore">,
  extensions: readonly string[],
): string[] {
  if (extensions.length === 0) return [];
  if (!project.tsconfig) {
    const isIgnored = ignoreMatcher(options.ignore ?? []);
    return glob(
      options.workspace,
      extensions.map((ext) => `**/*${ext}`),
    )
      .filter((rel) => !isIgnored(rel))
      .map((rel) => join(options.workspace, rel));
  }
  const isExcluded = absoluteMatcher(project.exclude);
  const files = new Set(project.files);
  return [
    ...new Set(
      extensions.flatMap((ext) => includedFiles(project.include, files, ext)),
    ),
  ]
    .filter((path) => !isExcluded(path))
    .sort();
}

// As `paths` with absolute targets, so they merge under the tsconfig's
// own `paths`.
function importsOf(dir: string): Record<string, string[]> {
  const path = findUp(dir, "package.json");
  if (!path) return {};
  let imports: unknown;
  try {
    imports = field(JSON.parse(readFileSync(path, "utf-8")), "imports");
  } catch {
    return {};
  }
  const paths: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(imports ?? {})) {
    const target = importTarget(value);
    if (key.startsWith("#") && target?.startsWith("./"))
      paths[key] = [resolve(dirname(path), target)];
  }
  return paths;
}

// Under the package's own name, so its imports of itself resolve as
// `paths` do.
export function exportsOf(dir: string): Record<string, string[]> {
  const path = findUp(dir, "package.json");
  if (!path) return {};
  let name: unknown;
  let exports: unknown;
  try {
    const pkg: unknown = JSON.parse(readFileSync(path, "utf-8"));
    name = field(pkg, "name");
    exports = field(pkg, "exports");
  } catch {
    return {};
  }
  if (typeof name !== "string" || exports == null) return {};
  // Subpaths start with `.`; anything else is one entry's conditions.
  const subpaths =
    isRecord(exports) && Object.keys(exports).some((key) => key.startsWith("."))
      ? exports
      : { ".": exports };
  const paths: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(subpaths)) {
    if (!key.startsWith(".")) continue;
    const targets = exportTargets(value)
      .filter((target) => target.startsWith("./"))
      .map((target) => resolve(dirname(path), target));
    if (targets.length > 0)
      paths[key === "." ? name : `${name}/${key.slice(2)}`] = targets;
  }
  return paths;
}

// compat: in the order TypeScript tries an `exports` entry's targets.
function exportTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(exportTargets);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([condition, target]) =>
    EXPORT_CONDITIONS.has(condition) ? exportTargets(target) : [],
  );
}
const EXPORT_CONDITIONS = new Set(["types", "import", "default"]);
const LEGACY_RESOLUTION = /^(node|node10|classic)$/i;

// compat: TypeScript prefers an `imports` entry's `types` condition.
function importTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return importTarget(value[0]);
  if (!isRecord(value)) return;
  const conditions = value;
  for (const condition of ["types", "import", "default"])
    if (condition in conditions) return importTarget(conditions[condition]);
  return importTarget(Object.values(conditions)[0]);
}

const PROGRAM_FILE = /\.(svelte|[cm]?[jt]sx?)$/;
const JS_FILE = /\.[cm]?jsx?$/;

// compat: TypeScript lists a folder's files before its subfolders, each
// by name.
export function byFolder(a: string, b: string): number {
  const pa = a.split(sep);
  const pb = b.split(sep);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue;
    const aFile = i === pa.length - 1;
    const bFile = i === pb.length - 1;
    if (aFile !== bFile) return aFile ? -1 : 1;
    return (pa[i] ?? "") < (pb[i] ?? "") ? -1 : 1;
  }
  return pa.length - pb.length;
}

// compat: in TypeScript's order of a project's root files: `files`, then
// each `include` pattern's matches in turn, as svelte-check, which adds
// `.svelte` to the extensions, has them.
export function programFiles(project: Project): string[] {
  const isExcluded = absoluteMatcher(project.exclude);
  const found = new Set<string>(project.files);
  for (const pattern of project.include) {
    const fileGlob =
      WILDCARD.test(pattern) || HAS_EXTENSION.test(pattern)
        ? pattern
        : `${pattern}/**/*`;
    const [base, rest] = splitGlob(fileGlob);
    if (!rest) {
      if (
        existsSync(base) &&
        PROGRAM_FILE.test(base) &&
        (project.allowJs || !JS_FILE.test(base))
      )
        found.add(base);
      continue;
    }
    if (!existsSync(base)) continue;
    const matched = glob(base, [rest], TSCONFIG_GLOB)
      .map((rel) => join(base, rel))
      .filter(
        (path) =>
          PROGRAM_FILE.test(path) &&
          (project.allowJs || !JS_FILE.test(path)) &&
          !isExcluded(path),
      )
      .sort(byFolder);
    for (const path of matched) found.add(path);
  }
  return [...found];
}

// Only what `include` names, not `files`.
export function scriptsOf(
  project: Project,
  test: (path: string) => boolean,
): string[] {
  const isExcluded = absoluteMatcher(project.exclude);
  const found = new Set<string>();
  for (const pattern of project.include) {
    const scriptGlob =
      WILDCARD.test(pattern) || HAS_EXTENSION.test(pattern)
        ? pattern
        : `${pattern}/**/*`;
    const [base, rest] = splitGlob(scriptGlob);
    if (!rest) {
      if (existsSync(base) && test(base)) found.add(base);
      continue;
    }
    if (!existsSync(base)) continue;
    for (const rel of glob(base, [rest], TSCONFIG_GLOB)) {
      const path = join(base, rel);
      if (test(path) && !isExcluded(path)) found.add(path);
    }
  }
  return [...found].sort();
}

// A path that doesn't climb gets `./`: without it, an import specifier
// or a tsconfig's `extends` reads it as a package name.
export function relativeTo(from: string, path: string): string {
  const rel = toPosix(relative(from, path));
  return rel.startsWith(".") || isAbsolute(rel) ? rel : `./${rel}`;
}

// compat: svelte-check's `--ignore`: a path prefix relative to the
// workspace, or `**` at the start (anywhere in the path) or end (a
// prefix); no other `*`.
function ignoreMatcher(patterns: string[]): (path: string) => boolean {
  const tests = patterns.map((raw) => {
    let pattern = raw.trim();
    if (pattern.endsWith("**")) pattern = pattern.slice(0, -2);
    if (pattern.startsWith("**")) {
      const rest = pattern.slice(2);
      if (rest.includes("*"))
        throw new SvelteTypecheckError("TC_INVALID_IGNORE", INVALID_IGNORE);
      return (path: string) => path.includes(rest);
    }
    if (pattern.includes("*"))
      throw new SvelteTypecheckError("TC_INVALID_IGNORE", INVALID_IGNORE);
    return (path: string) => path.startsWith(pattern);
  });
  return (path) => tests.some((test) => test(path));
}

const INVALID_IGNORE =
  "Invalid --ignore pattern: only ** at the start or end is supported";

function tsconfigOf(
  workspace: string,
  option: string | false | undefined,
): string | undefined {
  if (option === false) return;
  if (option) return resolve(workspace, option);
  return findTsconfig(workspace);
}
