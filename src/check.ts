import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import {
  lexComponent,
  lexDynamicImports,
  lexImportsExports,
} from "svelte-ast/lexer";

import { version as TOOL_VERSION } from "../package.json";
import { mapLimit } from "./bounded.ts";
import {
  checkerArgs,
  checkerCommand,
  checkerEnv,
  CHECKERS,
  forwardedArgs,
  nativeCommand,
} from "./checker.ts";
import {
  compileAll,
  compileFilesOffThread,
  compileKey,
  compileModulesOffThread,
  compileOffThread,
  type CompileRequest,
  type CompileResult,
  type ConfigShape,
  isSvelteModule,
  parseAsLegacy,
  svelteDirOf,
  withEdits,
} from "./compiler.ts";
import { configFingerprint, realPath } from "./config.ts";
import type { emit } from "./emit.ts";
import { glob } from "./glob.ts";
import { limited } from "./limit.ts";
import { lockOutDir } from "./lock.ts";
import { createLocator, type Output } from "./output.ts";
// Only the types: the module loads with --pages alone, so a check without
// it parses none of it.
import type { Page, PageMap } from "./pages.ts";
import {
  asTypeScriptPath,
  byFolder,
  exportsOf,
  pagesOf,
  programFiles,
  type Project,
  projectOf,
  relativeTo,
  scriptsOf,
} from "./project.ts";
import { shim } from "./shims.ts";
import type {
  CompilerDiagnostic,
  Diagnostic,
  SvelteTypecheckErrorCode,
  TypecheckOptions,
  TypecheckResult,
} from "./types.ts";
import {
  codeOf,
  field,
  messageOf,
  ownWrite,
  positionOf,
  stringOf,
  SvelteTypecheckError,
} from "./unknown.ts";

/**
 * `path(line,col): error TSxxxx: message`, as tsc, tsgo, tsrs and
 * `bun check` print.
 */
const DIAGNOSTIC = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const CONTINUATION = /^\s+\S/;
const GLOBAL_DIAGNOSTIC = /^error (TS\d+): (.*)$/;
const TS_MODULE = /\.[cm]?tsx?$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
/** A comment that hides the next line's error from TypeScript. */
const TS_DIRECTIVE = /^\s*\/\/\s*@ts-(ignore|expect-error)\b/;
const LINE_BREAK = /\r?\n/;
const JS_FILE = /\.[cm]?jsx?$/;
/** Errors that stop a checker before it type-checks anything. */
const SYNTAX_CODE = /^TS[18]\d{3}$/;
const STOPPED = /Stopped before type checking/;
/**
 * A deprecated option's error, and the `ignoreDeprecations` that
 * silences it.
 */
const IGNORE_DEPRECATIONS =
  /is deprecated .*"ignoreDeprecations": "(\d+\.\d+)"/;
/**
 * tsgo's hint for a removed `baseUrl`: its folder, relative to
 * our tsconfig.
 */
const BASE_URL_HINT = /"paths": \{"\*": \["(.*?)(\/\*)"\]\}/;
/** The option an option's error names: `baseUrl`, `target=ES5`. */
const OPTION_NAME = /^Option '([^'=]+)/;
const TS_SCRIPT = /<script\b[^>]*\blang=["']?(ts|typescript)\b/;
/**
 * `A.d.svelte`, `A.d.svelte.ts`, `++A.svelte.ts` and `A.svelte.js`:
 * `A.svelte`'s code.
 */
const GENERATED_NAME =
  /(?:\+\+)?([^/\\]+?)(?:\.d\.svelte(?:\.ts)?|\.svelte\.[jt]s)$/;
const DRIVE_PATH = /\b[A-Z]:\//g;
/**
 * An untyped package's import (TS7016), whose package has types the
 * import can't use: TypeScript says where. svelte-check's resolver
 * passes on only what an import resolved to, so its TypeScript gives
 * the line for a package with no types.
 */
const UNUSABLE_TYPES =
  /^(Could not find a declaration file for module '([^']*)'\..*)\n {2}There are types at .*$/;
/** A package's name in a module specifier: `@scope/name` or `name`. */
const PACKAGE_NAME = /^(?:@[^/]+\/)?[^/]+/;
const toPosix = (path: string) => path.split(sep).join("/");
const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A type error, which a checker reports only once the program parses. */
const TYPE_CODE = /^TS[2-7]\d{3}$/;
/**
 * What an error's range covers past its start: an identifier, number
 * or string.
 */
const TOKEN = /^(?:[\w$]+|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`]*`)/;

/**
 * "No overload matches this call", or a wrong argument:
 * to `$$check.store`.
 */
const STORE_ERROR = /^TS(2769|2345)$/;
/** Unused label, and an unused comma operand. */
const REACTIVE_NOISE = /^TS(7028|2695)$/;
/** "An object literal cannot have multiple properties with the same name." */
const REPEATED_KEY = "TS1117";
/**
 * "Cannot find module": an import that resolved to nothing, whose file
 * can appear where no input the result cache keys on changes.
 */
const UNRESOLVED_MODULE = /^TS(2307|2732|2792|2882)$/;
/**
 * The line TypeScript adds to "Cannot find module" when it found types
 * the import can't use. svelte-check's resolver passes on only what an
 * import resolved to, so its TypeScript never adds it.
 */
const OTHER_TYPES = /\n {2}There are types at .*/;

/** The caches' shape, in each one's key: a new shape misses the old. */
const CACHE_FORMAT = 4;
/** The last run's result, and a key to what it read. */
const RESULT_CACHE = "result.json";
interface ResultCache {
  key: string;
  /** The files the run's program imported, as far as ordering read them. */
  inputs: string[];
  /** Their texts' hashes, hashed. */
  inputsKey: string;
  result: TypecheckResult;
}
/** What generating each component did, for an incremental run. */
const EMIT_CACHE = "emit-cache.json";
interface EmitEffects {
  /** The files it wrote. */
  files: string[];
  /** The generated code the checker reads, and the component's language. */
  genPath?: string;
  lang?: "ts" | "js";
  /** Whether its syntax errors are the user's: `generics` that don't parse. */
  userSyntax?: true;
  /** Its parse error, or TypeScript in its JS script. */
  diagnostics: Diagnostic[];
}
interface EmitCache {
  /** svelte-typecheck's version, Svelte's, and the options generating reads. */
  fingerprint: string;
  /** By a hash of a component's path and text. */
  entries: Record<string, EmitEffects>;
}
/** The compiler pass's last results, by component. */
const COMPILE_CACHE = "compile-cache.json";
interface CompileCache {
  /** svelte-typecheck's version, Svelte's and the config's. */
  fingerprint: string;
  /** Diagnostics, by a hash of a component's name and text. */
  entries: Record<string, CompilerDiagnostic[]>;
  /** The config's shape, and the packages it was read with. */
  shape?: ConfigShape | undefined;
  shapeKey?: string | undefined;
}
const hash = (text: string) => createHash("sha1").update(text).digest("hex");
// perf[content hash]: what a file is known by once its stat differs,
// across machines too, in an out dir a CI cache restores. SHA-256 of
// as many inputs as carbon-components-svelte has, 1,249 (5.8 MiB),
// takes 3.4 ms, where Bun.hash, which Node doesn't have, takes 0.35 ms
// and reading carbon's took 86 ms.
const contentHash = (text: string) =>
  createHash("sha256").update(text).digest("base64url");
/**
 * What every cache is kept by, besides its own inputs: the version, or run
 * from source, a hash of the source, as a change to it keeps the version.
 */
const TOOL_KEY = import.meta.url.endsWith(".ts")
  ? hash(
      glob(import.meta.dirname, ["**/*.ts"])
        .map((rel) => readFileSync(join(import.meta.dirname, rel), "utf-8"))
        .join("\0"),
    )
  : TOOL_VERSION;
/** Components to compile before the compiler's pass moves to a worker. */
const OFF_THREAD_AT = 16;
/** The files the last incremental run wrote. */
const MANIFEST = "manifest.json";

/** svelte-check's compiler options with no tsconfig. */
const DEFAULT_COMPILER_OPTIONS = {
  allowJs: true,
  noEmit: true,
  declaration: false,
  skipLibCheck: true,
  maxNodeModuleJsDepth: 2,
  allowSyntheticDefaultImports: true,
  target: "esnext",
  module: "esnext",
  moduleResolution: "bundler",
};

/**
 * The options svelte-check changes before it checks: a `target` below
 * ES2015, and a `module` for which a component's `import.meta` or
 * top-level `await` isn't valid. An unset `moduleResolution`, which it
 * makes `node10`, is `bundler` here: TypeScript 7 removed `node10`.
 */
function svelteCheckOptions(options: Project["options"]) {
  const target = options.target?.toLowerCase();
  const module = options.module?.toLowerCase();
  const resolution = options.moduleResolution?.toLowerCase();
  return {
    ...(!target ? { target: "esnext" } : {}),
    ...(target === "es3" || target === "es5" ? { target: "es2015" } : {}),
    ...(!module || OLD_MODULES.has(module) ? { module: "esnext" } : {}),
    ...(resolution === "classic" ? { moduleResolution: "node10" } : {}),
    // TypeScript 5 resolves `esnext` with `classic`, which can't find
    // a package.
    ...(!resolution && !module?.startsWith("node")
      ? { moduleResolution: "bundler" }
      : {}),
  };
}
const OLD_MODULES = new Set([
  "amd",
  "commonjs",
  "es2015",
  "es6",
  "none",
  "system",
  "umd",
]);

/**
 * Thrown when generated code doesn't parse: an emitter bug, not a
 * type error.
 */
export class EmitError extends SvelteTypecheckError {
  constructor(message: string, options?: ErrorOptions) {
    const code: SvelteTypecheckErrorCode = "TC_EMIT_INVALID";
    super(code, message, options);
  }
}

/**
 * A Windows shell argument, quoted when it has a space or a
 * special character.
 */
const SHELL_SPECIAL = /[\s"&|<>^()%!]/;
const quote = (arg: string) =>
  SHELL_SPECIAL.test(arg) ? `"${arg.replaceAll('"', '""')}"` : arg;

function run(
  command: string,
  args: string[],
  cwd: string,
  shell = false,
): Promise<{ output: string; code: number | null }> {
  return new Promise((done, fail) => {
    // A shell's `$PWD` can name the folder through a symlink, and Go's
    // `os.Getwd` (tsgo's) trusts it: its paths would be relative to that.
    const env = { ...process.env, PWD: cwd };
    const child = shell
      ? spawn(quote(command), args.map(quote), { cwd, env, shell: true })
      : spawn(command, args, { cwd, env });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", fail);
    child.on("close", (code) => done({ output, code }));
  });
}

interface RawDiagnostic {
  file: string;
  line: number;
  column: number;
  code: string;
  message: string;
}

/** Errors as the checker prints them, multi-line messages joined. */
function parseDiagnostics(text: string): RawDiagnostic[] {
  const found: RawDiagnostic[] = [];
  let continues = false;
  for (const line of text.split(LINE_BREAK)) {
    const m = DIAGNOSTIC.exec(line);
    // An error with no file: an option's, or a root file's.
    const global = m ? null : GLOBAL_DIAGNOSTIC.exec(line);
    if (m)
      found.push({
        file: m[1] ?? "",
        line: Number(m[2]),
        column: Number(m[3]),
        code: m[4] ?? "",
        message: m[5] ?? "",
      });
    else if (global)
      found.push({
        file: "",
        line: 1,
        column: 1,
        code: global[1] ?? "",
        message: global[2] ?? "",
      });
    else if (continues && CONTINUATION.test(line)) {
      const last = found.at(-1);
      if (last) last.message += `\n${line}`;
    }
    // A blank line ends the errors: `bun check` follows them with a summary.
    continues =
      m !== null || global !== null || (continues && line.trim() !== "");
  }
  return found;
}

/**
 * Where TypeScript puts an option's error in a tsconfig: at the option,
 * else, when a base sets it, at `compilerOptions`, else at the start.
 */
function optionOffset(tsconfig: string, message: string): number {
  const name = OPTION_NAME.exec(message)?.[1];
  for (const key of name ? [name, "compilerOptions"] : ["compilerOptions"]) {
    const at = new RegExp(`"${escapeRegExp(key)}"\\s*:`).exec(tsconfig);
    if (at) return at.index;
  }
  return 0;
}

const STATIC_IMPORT = /(?:\bfrom\s*|^\s*import\s*)["']([^"']+)["']/gm;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const JS_EXTENSION = /\.([cm]?)js(x?)$/;

/**
 * Files in TypeScript's program order: roots as it lists a folder (files
 * before subfolders, by name), each after the files it imports: its static
 * imports, then its `import()`s and import types, as TypeScript collects
 * them. Roots can be added later, after those visited, as more files
 * turn up.
 */
function programOrder(
  specifiersOf: (path: string) => string[],
  resolveImport: (from: string, specifier: string) => string | undefined,
) {
  const order = new Map<string, number>();
  /** Each file's imports, filled in as it's read. */
  const imports = new Map<string, Set<string>>();
  let next = 0;
  const visit = (path: string) => {
    if (order.has(path)) return;
    order.set(path, Number.POSITIVE_INFINITY);
    for (const specifier of specifiersOf(path)) {
      const target = resolveImport(path, specifier);
      if (!target) continue;
      imports.set(path, (imports.get(path) ?? new Set()).add(target));
      visit(target);
    }
    order.set(path, next++);
  };
  return {
    order,
    imports,
    add(roots: string[]) {
      for (const root of roots) visit(root);
    },
  };
}

/** `./a.js` names `./a.ts`, `./a.d.ts` too, as TypeScript resolves it. */
const moduleCandidates = (target: string) =>
  [
    target,
    `${target}.ts`,
    `${target}.d.ts`,
    `${target}.js`,
    target.replace(JS_EXTENSION, ".$1ts$2"),
    target.replace(JS_EXTENSION, ".d.$1ts"),
    join(target, "index.ts"),
    join(target, "index.js"),
  ].filter((path) => !path.includes(`${sep}node_modules${sep}`));

/**
 * What declares a `.svelte` file's module to TypeScript: the file, its
 * declaration (`A.svelte.d.ts`, `A.d.svelte.ts`), or a module named after
 * it (`A.svelte.ts`), in `node_modules` too.
 */
const componentCandidates = (target: string) => [
  target,
  ...[".ts", ".tsx", ".d.ts", ".js", ".jsx"].map((ext) => `${target}${ext}`),
  `${target.slice(0, -".svelte".length)}.d.svelte.ts`,
  ...["index.ts", "index.tsx", "index.d.ts", "index.js", "index.jsx"].map(
    (index) => join(target, index),
  ),
];

/**
 * A module resolver for ordering, close enough to TypeScript's: relative
 * imports, through `rootDirs` (SvelteKit's `./$types`) when the file isn't
 * there, and `paths`. Packages aren't followed. `matchesPaths` tells
 * whether a specifier is one `paths` maps.
 */
function importResolver(
  rootDirs: string[],
  paths: Record<string, string[]>,
  candidates: (target: string) => string[] = moduleCandidates,
) {
  const kinds = new Map<string, "file" | "other" | "missing">();
  const readKind = (path: string) => {
    let kind = kinds.get(path);
    if (kind === undefined) {
      const stats = statSync(path, { throwIfNoEntry: false });
      kind =
        stats === undefined ? "missing" : stats.isFile() ? "file" : "other";
      kinds.set(path, kind);
    }
    return kind;
  };
  const fileAt = (target: string) =>
    candidates(target).find((path) => readKind(path) === "file");
  const throughRootDirs = (target: string) => {
    const from = rootDirs
      .filter((dir) => target.startsWith(`${dir}${sep}`))
      .sort((a, b) => b.length - a.length)[0];
    if (!from) return;
    const suffix = relative(from, target);
    for (const dir of rootDirs) {
      if (dir === from) continue;
      const found = fileAt(join(dir, suffix));
      if (found) return found;
    }
    return;
  };
  const patterns = Object.entries(paths).map(([key, targets]) => {
    const star = key.indexOf("*");
    return { key, star, targets };
  });
  /**
   * The targets of each `paths` key a specifier matches, or `undefined`
   * for none.
   */
  const pathTargets = (specifier: string): string[] | undefined => {
    let matched: string[] | undefined;
    for (const { key, star, targets } of patterns) {
      let rest: string;
      if (star === -1) {
        if (specifier !== key) continue;
        rest = "";
      } else {
        const prefix = key.slice(0, star);
        const suffix = key.slice(star + 1);
        if (
          !specifier.startsWith(prefix) ||
          !specifier.endsWith(suffix) ||
          specifier.length < prefix.length + suffix.length
        )
          continue;
        rest = specifier.slice(prefix.length, specifier.length - suffix.length);
      }
      matched = [
        ...(matched ?? []),
        ...targets.map((target) => target.replace("*", rest)),
      ];
    }
    return matched;
  };
  const resolveImport = (
    from: string,
    specifier: string,
  ): string | undefined => {
    if (specifier.startsWith(".")) {
      const target = resolve(dirname(from), specifier);
      return fileAt(target) ?? throughRootDirs(target);
    }
    for (const target of pathTargets(specifier) ?? []) {
      const found = fileAt(target);
      if (found) return found;
    }
    return;
  };
  return Object.assign(resolveImport, {
    matchesPaths: (specifier: string) => pathTargets(specifier) !== undefined,
  });
}

/**
 * A resolver for an import of a package's own name, as TypeScript has it:
 * through the `exports` of the package.json above the importing file,
 * not the tsconfig's.
 */
function selfResolver(
  readsExports: boolean,
  candidates?: (target: string) => string[],
) {
  const byDir = new Map<string, ReturnType<typeof importResolver>>();
  return (from: string, specifier: string): string | undefined => {
    if (!readsExports) return;
    const dir = dirname(from);
    let resolver = byDir.get(dir);
    if (!resolver) {
      resolver = importResolver([], exportsOf(dir), candidates);
      byDir.set(dir, resolver);
    }
    return resolver(from, specifier);
  };
}

/**
 * What a `paths` or `exports` key's `*` stands for in a specifier
 * it matches.
 */
function starOf(key: string, specifier: string): string | undefined {
  const star = key.indexOf("*");
  if (star === -1) return specifier === key ? "" : undefined;
  const prefix = key.slice(0, star);
  const suffix = key.slice(star + 1);
  return specifier.startsWith(prefix) &&
    specifier.endsWith(suffix) &&
    specifier.length >= prefix.length + suffix.length
    ? specifier.slice(prefix.length, specifier.length - suffix.length)
    : undefined;
}

const matchesPaths = (paths: Record<string, string[]>, specifier: string) =>
  Object.keys(paths).some((key) => starOf(key, specifier) !== undefined);

/** A file's import specifiers, from a scan of its text. */
const specifiersOf = (code: string) =>
  [...code.matchAll(STATIC_IMPORT), ...code.matchAll(DYNAMIC_IMPORT)].map(
    (m) => m[1] ?? "",
  );

/** The package name a bare specifier starts with: `pkg` or `@scope/pkg`. */
const BARE_PACKAGE = /^(?:@[\w.-]+\/)?\w[\w.-]*(?=\/|$)/;

/** The installed package an import from a folder finds, as Node walks up. */
function installedPackageDir(from: string, name: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const path = join(dir, "node_modules", name);
    if (existsSync(join(path, "package.json"))) return path;
    if (dirname(dir) === dir) return;
  }
}

/**
 * The file a package's `exports`, in `paths`' shape, give a specifier, as
 * TypeScript tries them: its own key, then the longest pattern's
 * first target.
 */
function exportOf(
  exports: Record<string, string[]>,
  specifier: string,
): string | undefined {
  const exact = exports[specifier]?.[0];
  if (exact) return exact;
  const [pattern] = Object.keys(exports)
    .filter((key) => key.includes("*") && starOf(key, specifier) !== undefined)
    .sort((a, b) => b.indexOf("*") - a.indexOf("*"));
  if (!pattern) return;
  const rest = starOf(pattern, specifier) ?? "";
  return exports[pattern]?.[0]?.replaceAll("*", rest);
}

const NON_BINDABLE =
  "Cannot use 'bind:' with this property. It is declared as non-bindable inside the component.\n";

/** The hints svelte-check adds to a component's errors. */
function withHint(d: Diagnostic, svelteMajor: number): Diagnostic {
  if (
    d.code === "TS2345" &&
    d.message.includes("ConstructorOfATypedSvelteComponent")
  )
    return {
      ...d,
      message: `${d.message}\n\nPossible causes:\n- You use the instance type of a component where you should use the constructor type\n- Type definitions are missing for this Svelte Component. ${svelteMajor >= 5 ? "" : 'If you are using Svelte 3.31+, use SvelteComponentTyped to add a definition:\n  import type { SvelteComponentTyped } from "svelte";\n  class ComponentName extends SvelteComponentTyped<{propertyName: string;}> {}'}`,
    };
  if (d.code === "TS1184")
    return {
      ...d,
      message: `${d.message}\nIf this is a declare statement, move it into <script context="module">..</script>`,
    };
  return d;
}

/** svelte-check's message for a `bind:` of a prop that isn't `$bindable()`. */
function nonBindableMessage(message: string): string {
  if (
    message.startsWith("Type '") &&
    message.includes("is not assignable to type '")
  ) {
    const at = message.indexOf(`Type '"`) + `Type '"`.length;
    const prop = message.slice(at, message.indexOf('"', at));
    return `${NON_BINDABLE}To mark a property as bindable: 'let { ${prop} = $bindable() } = $props()'`;
  }
  return `${NON_BINDABLE}To mark a property as bindable: 'let { prop = $bindable() } = $props()'\n\n${message}`;
}

const NOTHING_EMITTED = {
  reactive: [],
  transitions: [],
  repeatedKeys: [],
  storeDeclarations: [],
  bindingChecks: [],
};

/** SvelteKit's major version, from the project's `@sveltejs/kit`, or 0. */
function kitMajor(root: string): number {
  try {
    const path = createRequire(join(root, "package.json")).resolve(
      "@sveltejs/kit/package.json",
    );
    const pkg: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return Number.parseInt(stringOf(pkg, "version") ?? "", 10);
  } catch {
    return 0;
  }
}

// The message for an error in code the page doesn't have: here, not in
// pages.ts, so a check without --pages never loads that module.
function inGeneratedCode(message: string): string {
  const end = message.indexOf("\n");
  return end === -1
    ? `${message} (in generated code)`
    : `${message.slice(0, end)} (in generated code)${message.slice(end)}`;
}

// A diagnostic at an offset in a page's component: at its line in the
// page, or at the page, flagged, in code the page doesn't have.
function atPage(
  d: Pick<Diagnostic, "severity" | "source" | "code" | "message">,
  file: string,
  map: PageMap,
  offset: number,
): Diagnostic {
  const at = map.place(offset);
  return at
    ? { file, line: at.line, column: at.column, ...d }
    : {
        file,
        line: 1,
        column: 1,
        ...d,
        message: inGeneratedCode(d.message),
        generated: true,
      };
}

// Two passes' reports of one error, so it's reported once: the file,
// range, severity and message, since each pass names its own source
// and code.
const sameErrorKey = (d: Diagnostic) =>
  JSON.stringify([
    d.file,
    d.line,
    d.column,
    d.endLine ?? d.line,
    d.endColumn ?? d.column,
    d.severity,
    d.message,
  ]);

/** The deepest folder that holds every path. */
function commonDir(paths: string[]): string {
  let common = paths[0] ?? sep;
  for (const path of paths)
    while (!`${path}${sep}`.startsWith(`${common}${sep}`) && common !== sep)
      common = dirname(common);
  return common;
}

/**
 * Type-checks Svelte components, as svelte-check does: with a tsconfig
 * (given, or the nearest from the workspace up), the components it
 * includes, and its TS and JS files' errors too; with none, every
 * component under the workspace. Each component becomes TypeScript under
 * `outDir`, next to a tsconfig that extends the project's, a checker runs
 * on it, and each error maps back to its `.svelte` line. Errors in
 * generated code are dropped. Svelte's compiler reports its warnings in
 * the same pass.
 */
export async function typecheck(
  options: TypecheckOptions = {},
): Promise<TypecheckResult> {
  // A checker reports real paths, so `cwd` names the folder by its real path
  // too, symlinks or not (macOS's `/tmp` is `/private/tmp`).
  const cwd = realPath(resolve(options.cwd ?? process.cwd()));
  const workspace = resolve(cwd, options.workspace ?? ".");
  const outDir = resolve(
    cwd,
    options.outDir ??
      join("node_modules/.cache/svelte-typecheck", relative(cwd, workspace)),
  );
  // From the first read of the last run's code to the last of the
  // checker's output: another run in the folder waits.
  const release = await lockOutDir(outDir);
  try {
    return await typecheckIn(options, { cwd, workspace, outDir });
  } finally {
    await release();
  }
}

/** `typecheck`, in the output folder the run holds. */
async function typecheckIn(
  options: TypecheckOptions,
  {
    cwd,
    workspace,
    outDir,
  }: { cwd: string; workspace: string; outDir: string },
): Promise<TypecheckResult> {
  const project = projectOf({
    workspace,
    tsconfig: options.tsconfig,
    ignore: options.ignore,
    components: options.components,
  });
  const genDir = join(outDir, "svelte");
  /** Generated code for the components packages export, not reported. */
  const packagesDir = join(outDir, "packages");
  const declarations = options.declarations ?? true;
  const svelteDir = svelteDirOf(cwd, options.svelte);
  const sources = new Set(options.diagnosticSources ?? ["js", "svelte"]);
  const errorsOnly = options.threshold === "error";
  const sveltePkg: unknown = JSON.parse(
    readFileSync(join(svelteDir, "package.json"), "utf-8"),
  );
  const version = stringOf(sveltePkg, "version") ?? "";
  const svelteMajor = Number(version.split(".")[0]);
  // Svelte 4 and 5 ship element typings; Svelte 3 doesn't, so ours are
  // written beside the shims.
  const svelteHtml =
    svelteMajor === 3
      ? join(outDir, "svelte-html.d.ts")
      : join(svelteDir, "svelte-html.d.ts");

  const checker =
    options.checker ??
    CHECKERS.find((c) => checkerCommand(c, workspace) !== undefined);
  // From the workspace up: a monorepo package's own install, then a
  // hoisted one, wherever the run starts.
  const command = checker && checkerCommand(checker, workspace);
  // Found while this thread generates code, for when the checker starts.
  const native = command ? nativeCommand(command) : undefined;
  // The compiler's diagnostics alone run no checker, so need none.
  if (sources.has("js") && !(checker && command))
    throw new SvelteTypecheckError(
      "TC_NO_CHECKER",
      `No type checker found: install \`typescript\` (or one of ${CHECKERS.slice(1).join(", ")}), or name one with \`checker\`.`,
    );
  // Checked before any work, so a blocked flag fails at once.
  const extraArgs = checker
    ? forwardedArgs(checker, options.checkerArgs ?? [])
    : [];

  const started = performance.now();
  const incremental = options.incremental ?? true;
  const configDir = options.config
    ? dirname(resolve(workspace, options.config))
    : workspace;
  const configFile = options.config
    ? resolve(workspace, options.config)
    : undefined;
  // A run with no compiler results kept compiles every component, on the
  // worker from here: it reads them, and loads the compiler and the config
  // (through Vite, up to half a second), while this thread reads them too
  // and generates code.
  /**
   * When the compiler's pass started, on the worker; on this thread, once
   * code is generated.
   */
  let compileStartedAt: number | undefined;
  const compilingEarly =
    sources.has("svelte") &&
    sources.has("js") &&
    project.components.length >= OFF_THREAD_AT &&
    !(incremental && existsSync(join(outDir, COMPILE_CACHE)))
      ? compileFilesOffThread({
          svelteDir,
          configDir,
          configFile,
          files: project.components.map((path) => ({
            path,
            filename: relative(cwd, path),
          })),
        })
      : undefined;
  // An incremental run keeps the last run's code and rewrites what changed.
  const previous = incremental
    ? await readFile(join(outDir, MANIFEST), "utf-8")
        .then((text) => {
          const names: unknown = JSON.parse(text);
          return new Set(
            Array.isArray(names)
              ? names.filter((n): n is string => typeof n === "string")
              : [],
          );
        })
        .catch(() => new Set<string>())
    : new Set<string>();
  const cleared = incremental ? undefined : await clearOutDir(outDir);
  const files = project.components;
  const listedFiles = project.tsconfig
    ? programFiles(project)
    : [...files].sort(byFolder);

  // What's read from each project file to order and report diagnostics,
  // and each input's hash, kept so the next run reads only what changed.
  const fileFacts = await factsCache(join(outDir, FACTS_CACHE), incremental);
  // Nothing the run reads has changed since the last one: its result. The
  // files are known by their texts, which a `stat` that's the last run's
  // gives without reading them.
  const resultPath = join(outDir, RESULT_CACHE);
  const projectDir = project.tsconfig ? dirname(project.tsconfig) : workspace;
  // The installed packages, by their manifests' and lockfiles' text, so a
  // touch of them changes nothing.
  const packagesKey = incremental
    ? await fileFacts.keysOf(packageFilesOf(projectDir))
    : [];
  const last = incremental
    ? await readFile(resultPath, "utf-8")
        .then((text) => ownWrite<ResultCache>(JSON.parse(text)))
        .catch(() => undefined)
    : undefined;
  // Pages, found once the config's extensions are known: from the last
  // run's cache of them, so a warm run never loads the config.
  const pagesModule = options.pages ? await import("./pages.ts") : undefined;
  const pageSet = pagesModule
    ? await pagesModule.openPages({
        outDir,
        incremental,
        fingerprint: JSON.stringify([
          TOOL_KEY,
          CACHE_FORMAT,
          version,
          configFingerprint(configDir, configFile),
          // A preprocessor's package, upgraded.
          packagesKey,
        ]),
        keysOf: (paths) => fileFacts.keysOf(paths),
        svelteDir,
        configDir,
        configFile,
      })
    : undefined;
  const pageFiles = pageSet
    ? pagesOf(
        project,
        { workspace, ignore: options.ignore },
        pageSet.extensions,
      ).map((path) => ({
        path,
        // The longest, so `.svelte.md` wins over `.md`.
        extension:
          pageSet.extensions
            .filter((ext) => path.endsWith(ext))
            .sort((a, b) => b.length - a.length)[0] ?? "",
      }))
    : [];
  const runKey = incremental
    ? hash(
        JSON.stringify([
          TOOL_KEY,
          CACHE_FORMAT,
          version,
          checker,
          command?.version,
          cwd,
          options,
          // `TSRS_FAST` and the like change what tsrs reports.
          checker ? checkerEnv(checker) : [],
          configFingerprint(configDir, configFile),
          ...(pageSet ? [pageSet.key] : []),
          await fileFacts.keysOf([
            ...files,
            ...pageFiles.map((page) => page.path),
            ...listedFiles,
            ...project.configFiles,
            // SvelteKit's `.svelte-kit/types`, outside `include`.
            ...project.rootDirs.flatMap((dir) =>
              `${projectDir}${sep}`.startsWith(`${dir}${sep}`) ||
              outDir.startsWith(`${dir}${sep}`) ||
              !existsSync(dir)
                ? []
                : glob(dir, ["**/*"]).map((rel) => join(dir, rel)),
            ),
            ...packageFilesOf(projectDir),
          ]),
        ]),
      )
    : "";
  // And what the last run's program imported, outside `include` too: a
  // sibling package's source.
  if (
    last?.key === runKey &&
    Array.isArray(last.inputs) &&
    hash(JSON.stringify(await fileFacts.keysOf(last.inputs))) === last.inputsKey
  ) {
    await fileFacts.saveRefreshed();
    return { ...last.result, timings: { emit: 0, check: 0, compile: 0 } };
  }
  // Started before the components are read, so a preprocessor that waits
  // on I/O, such as a formatter's cache, waits while they're read.
  const preprocessing: Promise<Page[]> =
    pageSet && sources.has("js")
      ? pageSet.preprocess(pageFiles)
      : Promise.resolve([]);
  preprocessing.catch(() => {});
  // eslint-disable-next-line no-restricted-syntax -- each read waits for `limited`, a few files at a time
  const texts = await Promise.all(
    files.map(
      async (path) =>
        fileFacts.textOf(path) ??
        (await limited(() => readFile(path, "utf-8"))),
    ),
  );
  // Generated code mirrors the sources under one root, so `rootDirs` maps
  // a relative import between them.
  // The tsconfig's folder, where its `rootDirs` (SvelteKit's) start.
  const root = commonDir([
    project.tsconfig ? dirname(project.tsconfig) : workspace,
    ...files.map((file) => dirname(file)),
    ...pageFiles.map((page) => dirname(page.path)),
  ]);

  // The compiler pass's results by component, for an incremental run: a
  // component whose text, Svelte, config and svelte-typecheck are the
  // same compiles the same. With every one cached, the config, which can
  // mean loading Vite, isn't loaded either. The rest compile on a worker
  // from here, while this thread generates code and the checker runs.
  const cachePath = join(outDir, COMPILE_CACHE);
  const fingerprint = hash(
    JSON.stringify([
      TOOL_KEY,
      CACHE_FORMAT,
      version,
      configFingerprint(configDir, configFile),
    ]),
  );
  const cache: CompileCache = incremental
    ? ((await readFile(cachePath, "utf-8")
        .then((text) => ownWrite<CompileCache>(JSON.parse(text)))
        .then((c) => (c.fingerprint === fingerprint ? c : undefined))
        .catch(() => undefined)) ?? { fingerprint, entries: {} })
    : { fingerprint, entries: {} };
  const keys = files.map((path, i) =>
    compileKey(relative(cwd, path), texts[i] ?? ""),
  );
  const missing = sources.has("svelte")
    ? files
        .map((_, i) => i)
        .filter((i) => cache.entries[keys[i] ?? ""] === undefined)
    : [];
  // A Vite plugin's preprocessors are the installed package's.
  const shapeKey = hash(JSON.stringify(packagesKey));
  const compileRequest: CompileRequest = {
    svelteDir,
    configDir,
    configFile,
    shape: cache.shapeKey === shapeKey ? cache.shape : undefined,
    components: missing.map((i) => ({
      source: texts[i] ?? "",
      filename: relative(cwd, files[i] ?? ""),
    })),
  };
  // Worth a worker's start only with as much code to generate beside it;
  // with none to generate or checker to wait for, nothing runs beside it.
  let compilingOffThread: Promise<CompileResult> | undefined;
  // Every component missing: `missing[n]` is `n`, so the worker's results,
  // by file, are by missing component too.
  if (compilingEarly && missing.length === files.length) {
    compileStartedAt = compilingEarly.at;
    compilingOffThread = compilingEarly.wait().then((early) =>
      withEdits(early, keys, async (edited) => {
        const request = {
          ...compileRequest,
          components: edited.map((i) => ({
            source: texts[i] ?? "",
            filename: relative(cwd, files[i] ?? ""),
          })),
        };
        return (
          (await compileOffThread(request)) ?? (await compileAll(request))
        ).results;
      }),
    );
  } else if (missing.length >= OFF_THREAD_AT && sources.has("js")) {
    compileStartedAt = performance.now();
    compilingOffThread = compileOffThread(compileRequest);
  }
  // Unhandled until awaited, after the checker: a rejection is the run's.
  compilingOffThread?.catch(() => {});
  // The program's `.svelte.js` and `.svelte.ts` modules, which a build
  // compiles too: their runes have warnings of their own. Those not cached
  // compile on the worker, while the checker runs.
  const modules = sources.has("svelte")
    ? listedFiles.filter(
        (path) =>
          isSvelteModule(path) &&
          !resolve(cwd, path).startsWith(`${outDir}${sep}`) &&
          !path.includes(`${sep}node_modules${sep}`),
      )
    : [];
  // eslint-disable-next-line no-restricted-syntax -- each read waits for `limited`, a few files at a time
  const moduleTexts = await Promise.all(
    modules.map((path) =>
      limited(() => readFile(path, "utf-8")).catch(() => ""),
    ),
  );
  const moduleKeys = modules.map((path, i) =>
    compileKey(relative(cwd, path), moduleTexts[i] ?? ""),
  );
  const missingModules = modules
    .map((_, i) => i)
    .filter((i) => cache.entries[moduleKeys[i] ?? ""] === undefined);
  const compilingModules =
    missingModules.length > 0
      ? compileModulesOffThread({
          svelteDir,
          modules: missingModules.map((i) => ({
            source: moduleTexts[i] ?? "",
            filename: relative(cwd, modules[i] ?? ""),
          })),
        })
      : undefined;
  compilingModules?.catch(() => {});
  // When it finished, for the run's timings, as this thread may be
  // busy then.
  const compiledOffThreadAt = compilingOffThread?.then(
    () => performance.now(),
    () => undefined,
  );

  const outputs = new Map<
    string,
    {
      output: Output;
      source: string;
      svelte: string;
      isTs: boolean;
      emitted: Pick<
        ReturnType<typeof emit>,
        | "reactive"
        | "transitions"
        | "repeatedKeys"
        | "storeDeclarations"
        | "bindingChecks"
      >;
      /** A SvelteKit file's typed copy, whose syntax errors are the user's. */
      kit?: boolean;
      /**
       * A component whose `generics` don't parse: its syntax errors are
       * the user's.
       */
      userSyntax?: boolean;
      // A page's component, whose positions map to the page.
      page?: PageMap;
    }
  >();
  const writes: Promise<void>[] = [];
  const written = new Set<string>();
  /** What this run generated, by path, so it isn't read back from disk. */
  const generated = new Map<string, string>();
  /** Each folder's `mkdir`, made once for all the files written in it. */
  const folders = new Map<string, Promise<unknown>>();
  const folder = (dir: string) => {
    let made = folders.get(dir);
    if (!made) {
      made = mkdir(dir, { recursive: true });
      folders.set(dir, made);
    }
    return made;
  };
  const write = (path: string, content: string) => {
    written.add(path);
    generated.set(path, content);
    writes.push(
      limited(async () => {
        const old = incremental
          ? await readFile(path, "utf-8").catch(() => undefined)
          : undefined;
        if (old === content) return;
        await folder(dirname(path));
        await writeFile(path, content);
      }),
    );
  };

  const failed: TypecheckResult["failed"] = [];
  // Pages whose script is JS, left out without `allowJs` as a JS
  // component is: not counted as checked.
  let jsPages = 0;
  const parseErrors: Diagnostic[] = [];
  const under = (path: string, dir: string) => path.startsWith(`${dir}${sep}`);
  const tsconfig = join(outDir, "tsconfig.json");
  /**
   * Without `allowJs`, a JS component is an untyped JS module to its
   * importers, as svelte-check has it: each import of one from TypeScript.
   */
  const untypedImports = await (async () => {
    if (!(sources.has("js") && project.tsconfig && !project.allowJs)) return [];
    const untyped = new Set(
      files.filter(
        (path, i) =>
          !TS_SCRIPT.test(texts[i] ?? "") && !existsSync(`${path}.d.ts`),
      ),
    );
    if (untyped.size === 0) return [];
    const resolvePath = importResolver(
      [root, ...project.rootDirs],
      project.paths,
    );
    // An import of the package's own name, which `paths` didn't find.
    const resolveSelf = selfResolver(project.readsExports);
    const tsComponents = new Map(
      files.flatMap((path, i) => {
        const text = texts[i] ?? "";
        return TS_SCRIPT.test(text) ? [[path, text] as const] : [];
      }),
    );
    const tsModules = listedFiles.filter((path) => TS_MODULE.test(path));
    await fileFacts.read(tsModules, "svelteImports");
    return [...tsComponents.keys(), ...tsModules].flatMap((path) =>
      fileFacts
        .of(
          path,
          "svelteImports",
          (content) => svelteImportsOf(content, path.endsWith(".svelte")),
          tsComponents.get(path),
        )
        .flatMap((i) => {
          const target =
            resolvePath(path, i.specifier) ?? resolveSelf(path, i.specifier);
          return target && untyped.has(target) && i.form !== "dynamic"
            ? [{ ...i, path, target }]
            : [];
        }),
    );
  })();
  /**
   * An import of a package whose `exports` name a component as its types,
   * which svelte-check types by the component: each package and component.
   */
  const packageComponents = await (async () => {
    if (!(sources.has("js") && declarations && project.readsExports)) return [];
    const scripts = listedFiles.filter((path) => !path.endsWith(".svelte"));
    await fileFacts.read(scripts, "specifiers");
    /** Each package's `package.json` and `exports`, by its name. */
    const packages = new Map<string, [string, Record<string, string[]>]>();
    const found = new Map<
      string,
      { specifier: string; path: string; manifest: string }
    >();
    for (const [i, from] of [...files, ...scripts].entries())
      for (const specifier of fileFacts.of(
        from,
        "specifiers",
        specifiersOf,
        texts[i],
      )) {
        const name = BARE_PACKAGE.exec(specifier)?.[0];
        if (!name || found.has(specifier)) continue;
        if (matchesPaths(project.paths, specifier)) continue;
        let known = packages.get(name);
        if (!known) {
          const dir = installedPackageDir(dirname(from), name);
          known = dir ? [join(dir, "package.json"), exportsOf(dir)] : ["", {}];
          packages.set(name, known);
        }
        const [manifest, exports] = known;
        const path = exportOf(exports, specifier);
        // With its own `X.svelte.d.ts`, svelte-check doesn't find it either.
        if (path?.endsWith(".svelte") && !existsSync(`${path}.d.ts`))
          found.set(specifier, { specifier, path, manifest });
      }
    return [...found.values()].filter(({ path }) => existsSync(path));
  })();
  /**
   * Imports of `.svelte` files that aren't there. Svelte's own types
   * declare every `*.svelte` module, so the checker finds them all.
   * svelte-check hides that declaration, so TypeScript reports them, in
   * Svelte 4 and 5: Svelte 3's types don't declare it.
   */
  const missingImports = await (async () => {
    if (!(sources.has("js") && svelteMajor >= 4)) return [];
    // What TypeScript checks: TS, and JS with `checkJs`.
    const components = new Map(
      files.flatMap((path, i) => {
        const text = texts[i] ?? "";
        return TS_SCRIPT.test(text) || project.checkJs
          ? [[path, text] as const]
          : [];
      }),
    );
    const checkedModules = listedFiles.filter(
      (path) =>
        (TS_MODULE.test(path) || (project.checkJs && JS_FILE.test(path))) &&
        !(project.skipLibCheck && DECLARATION_FILE.test(path)),
    );
    await fileFacts.read(checkedModules, "svelteImports");
    const resolvePath = importResolver(
      [root, ...project.rootDirs],
      project.paths,
      componentCandidates,
    );
    // An import of the package's own name, which `paths` didn't find.
    const resolveSelf = selfResolver(project.readsExports, componentCandidates);
    const absent = [...components.keys(), ...checkedModules].flatMap((path) =>
      fileFacts
        .of(
          path,
          "svelteImports",
          (content) => svelteImportsOf(content, path.endsWith(".svelte")),
          components.get(path),
        )
        .filter((i) => {
          if (i.specifier.startsWith("."))
            return !resolvePath(path, i.specifier);
          // A package's, which `paths` doesn't map, isn't looked for; one
          // `paths` maps can still be a package's, as TypeScript falls back.
          return (
            resolvePath.matchesPaths(i.specifier) &&
            !resolvePath(path, i.specifier) &&
            !resolveSelf(path, i.specifier) &&
            packageDirOf(path, i.specifier) === undefined
          );
        })
        .map((i) => ({
          ...i,
          path,
          source: (
            path.endsWith(".svelte")
              ? TS_SCRIPT.test(components.get(path) ?? "")
              : TS_MODULE.test(path)
          )
            ? ("ts" as const)
            : ("js" as const),
        })),
    );
    if (absent.length === 0) return [];
    // A project that declares `*.svelte` itself: svelte-check keeps that.
    const declares = listedFiles.some(
      (path) =>
        TS_MODULE.test(path) &&
        SVELTE_MODULE_DECLARATION.test(readFileSync(path, "utf-8")),
    );
    if (declares) return [];
    // A file with `@ts-nocheck` isn't checked.
    const unchecked = new Set(
      [...new Set(absent.map((i) => i.path))].filter((path) =>
        hasNoCheck(
          components.get(path) ?? readFileSync(path, "utf-8"),
          path.endsWith(".svelte"),
        ),
      ),
    );
    return absent.filter((i) => !unchecked.has(i.path));
  })();
  // The compiler's diagnostics alone need no generated code, and leave
  // the last run's in place.
  if (sources.has("js")) {
    // Loaded here: a run that returns the last result never parses.
    const [{ emit }, { isKitFile, isKitRouteFile, kitFile }] =
      await Promise.all([import("./emit.ts"), import("./kit.ts")]);
    // Each component's generated code, by a hash of what it's made from:
    // an incremental run regenerates only what changed. One that didn't is
    // generated again, in memory, only to map an error the checker reports
    // in it.
    const emitCachePath = join(outDir, EMIT_CACHE);
    const emitFingerprint = hash(
      JSON.stringify([
        TOOL_KEY,
        CACHE_FORMAT,
        svelteMajor,
        project.checkJs,
        project.allowJs,
        declarations,
        root,
        genDir,
      ]),
    );
    const emitCache: EmitCache = (incremental
      ? await readFile(emitCachePath, "utf-8")
          .then((text) => ownWrite<EmitCache>(JSON.parse(text)))
          .then((c) => (c.fingerprint === emitFingerprint ? c : undefined))
          .catch(() => undefined)
      : undefined) ?? { fingerprint: emitFingerprint, entries: {} };
    const nextEmitCache: EmitCache = {
      fingerprint: emitFingerprint,
      entries: {},
    };

    const emitFor = (i: number) => {
      const path = files[i] ?? "";
      const genFrom = join(genDir, relative(root, dirname(path)));
      return emit(texts[i] ?? "", {
        svelte: svelteMajor,
        basename: basename(path),
        checkJs: project.checkJs,
        // A relative import that leaves the root is relative to the
        // generated file's folder instead.
        rewriteImport(specifier) {
          if (!specifier.startsWith(".")) return;
          const target = resolve(dirname(path), specifier);
          if (target.startsWith(`${root}${sep}`)) return;
          return relativeTo(genFrom, target);
        },
      });
    };
    /** An entry whose generated code is generated only when it's needed. */
    const lazyOutput = (i: number, lang: "ts" | "js", userSyntax: boolean) => {
      let result: ReturnType<typeof emit> | undefined;
      const get = () => {
        result ??= emitFor(i);
        return result;
      };
      return {
        source: texts[i] ?? "",
        svelte: files[i] ?? "",
        isTs: lang === "ts",
        userSyntax,
        get output() {
          return get().out;
        },
        get emitted() {
          return get();
        },
      };
    };

    for (const [i, path] of files.entries()) {
      const genFrom = join(genDir, relative(root, dirname(path)));
      const name = path.slice(path.lastIndexOf(sep) + 1, -".svelte".length);
      // A component's own `X.svelte.d.ts` is what an import of it finds, as
      // TypeScript resolves it for svelte-check; the generated code types
      // the rest.
      const typed = declarations && !existsSync(`${path}.d.ts`);
      const key = hash(`${path}\0${typed}\0${texts[i] ?? ""}`);
      const cached = emitCache.entries[key];
      if (cached && (!cached.genPath || existsSync(cached.genPath))) {
        for (const file of cached.files) written.add(file);
        parseErrors.push(...cached.diagnostics);
        if (cached.genPath && cached.lang)
          outputs.set(
            cached.genPath,
            lazyOutput(i, cached.lang, cached.userSyntax === true),
          );
        nextEmitCache.entries[key] = cached;
        continue;
      }
      const effects: EmitEffects = { files: [], diagnostics: [] };
      nextEmitCache.entries[key] = effects;
      const put = (file: string, content: string) => {
        effects.files.push(file);
        write(file, content);
      };
      let result: ReturnType<typeof emit>;
      try {
        // On Svelte 3 and 4, svelte-check (4.8 on) hands svelte2tsx the
        // project's parser, whose errors it reports.
        if (svelteMajor < 5) parseAsLegacy(texts[i] ?? "", svelteDir);
        result = emitFor(i);
      } catch (error) {
        const start = positionOf(field(error, "start"));
        const message = messageOf(error);
        if (!start) {
          failed.push({ file: path, message });
          delete nextEmitCache.entries[key];
          continue;
        }
        // A component that doesn't parse: svelte-check reports the parse error
        // from its checker too, and an import of it finds no default export.
        const isTs = TS_SCRIPT.test(texts[i] ?? "");
        // Its whole range, as svelte-check has it, so it's the same error as
        // the compiler's copy.
        const end = positionOf(field(error, "end")) ?? start;
        effects.diagnostics.push({
          file: path,
          line: start.line,
          column: start.column + 1,
          endLine: end.line,
          endColumn: end.column + 1,
          severity: "error",
          source: isTs ? "ts" : "js",
          code: "-1",
          message,
        });
        parseErrors.push(...effects.diagnostics);
        // Without `allowJs`, a JS component is an untyped JS module to its
        // importers whether it parses or not, as svelte-check has it.
        if (!isTs && !project.allowJs) continue;
        // As svelte2tsx's output then, a module only if a script imports or
        // exports something.
        const lexed = lexComponent(texts[i] ?? "");
        const isModule = [lexed.instance, lexed.module].some(
          (script) =>
            script &&
            lexImportsExports(
              (texts[i] ?? "").slice(script.content.start, script.content.end),
            ).length > 0,
        );
        const stub = isModule ? "export {};\n" : "";
        put(join(genFrom, `++${name}.svelte.${isTs ? "ts" : "js"}`), stub);
        if (declarations) put(join(genFrom, `${name}.d.svelte.ts`), stub);
        continue;
      }
      const locate = createLocator(texts[i] ?? "");
      for (const t of result.tsInJs) {
        const at = locate.position(t.at);
        effects.diagnostics.push({
          file: path,
          line: at.line,
          column: at.column,
          severity: "error",
          source: "js",
          code: t.code,
          message: t.message,
        });
      }
      parseErrors.push(...effects.diagnostics);
      // Without `allowJs`, a JS component is an untyped JS module to its
      // importers, as svelte-check has it: outside the program, and `any`.
      if (result.lang === "js" && !project.allowJs) continue;
      const genPath = join(
        genFrom,
        `++${name}.svelte.${result.isTs ? "ts" : "js"}`,
      );
      effects.genPath = genPath;
      effects.lang = result.lang === "ts" ? "ts" : "js";
      if (result.userSyntax) effects.userSyntax = true;
      outputs.set(genPath, {
        output: result.out,
        source: texts[i] ?? "",
        svelte: path,
        isTs: result.lang === "ts",
        emitted: result,
        userSyntax: result.userSyntax,
      });
      put(genPath, result.out.code);
      if (typed)
        put(
          join(genFrom, `${name}.d.svelte.ts`),
          `export { default } from "./++${name}.svelte.js";\nexport * from "./++${name}.svelte.js";\n`,
        );
    }
    // Each page, as the component its preprocessors make of it, generated
    // at the page's own path, so its imports resolve from its folder.
    const pages = await preprocessing;
    await pageSet?.save();
    for (const page of pages) {
      const { path } = page;
      if (page.error !== undefined) {
        parseErrors.push({
          file: path,
          line: page.errorAt?.line ?? 1,
          column: page.errorAt?.column ?? 1,
          severity: "error",
          source: "svelte",
          code: "preprocess",
          message: `The config's preprocessors failed on this page: ${page.error}`,
        });
        continue;
      }
      // A page exists only with --pages, when the module is loaded.
      const map = pagesModule?.pageMapOf(page);
      if (!map) continue;
      const genFrom = join(genDir, relative(root, dirname(path)));
      const emitPage = () =>
        emit(page.code, {
          svelte: svelteMajor,
          // As a component of its name: a SvelteKit `+page.md` is a route.
          basename: `${basename(path, page.extension)}.svelte`,
          checkJs: project.checkJs,
          rewriteImport(specifier) {
            if (!specifier.startsWith(".")) return;
            const target = resolve(dirname(path), specifier);
            if (target.startsWith(`${root}${sep}`)) return;
            return relativeTo(genFrom, target);
          },
        });
      const key = hash(`${path}\0page\0${page.code}`);
      const cached = emitCache.entries[key];
      if (cached && (!cached.genPath || existsSync(cached.genPath))) {
        for (const file of cached.files) written.add(file);
        parseErrors.push(...cached.diagnostics);
        if (!cached.genPath && cached.lang === "js") jsPages++;
        if (cached.genPath && cached.lang) {
          let result: ReturnType<typeof emit> | undefined;
          outputs.set(cached.genPath, {
            source: page.code,
            svelte: path,
            isTs: cached.lang === "ts",
            userSyntax: cached.userSyntax === true,
            page: map,
            get output() {
              result ??= emitPage();
              return result.out;
            },
            get emitted() {
              result ??= emitPage();
              return result;
            },
          });
        }
        nextEmitCache.entries[key] = cached;
        continue;
      }
      const effects: EmitEffects = { files: [], diagnostics: [] };
      nextEmitCache.entries[key] = effects;
      let result: ReturnType<typeof emit>;
      try {
        if (svelteMajor < 5) parseAsLegacy(page.code, svelteDir);
        result = emitPage();
      } catch (error) {
        const start = positionOf(field(error, "start"));
        if (!start) {
          failed.push({ file: path, message: messageOf(error) });
          delete nextEmitCache.entries[key];
          continue;
        }
        // No stub for importers: nothing imports a page's code, so none
        // needs one.
        const d = atPage(
          {
            severity: "error",
            source: TS_SCRIPT.test(page.code) ? "ts" : "js",
            code: "-1",
            message: messageOf(error),
          },
          path,
          map,
          createLocator(page.code).offset(start.line, start.column + 1),
        );
        effects.diagnostics.push({
          ...d,
          endLine: d.line,
          endColumn: d.column,
        });
        parseErrors.push(...effects.diagnostics);
        continue;
      }
      for (const t of result.tsInJs)
        effects.diagnostics.push(
          atPage(
            {
              severity: "error",
              source: "js",
              code: t.code,
              message: t.message,
            },
            path,
            map,
            t.at,
          ),
        );
      parseErrors.push(...effects.diagnostics);
      if (result.lang === "js" && !project.allowJs) {
        // Kept without code: what the next run counts it by.
        effects.lang = "js";
        jsPages++;
        continue;
      }
      const genPath = join(
        genFrom,
        `++${basename(path)}.svelte.${result.isTs ? "ts" : "js"}`,
      );
      effects.genPath = genPath;
      effects.lang = result.lang === "ts" ? "ts" : "js";
      if (result.userSyntax) effects.userSyntax = true;
      outputs.set(genPath, {
        output: result.out,
        source: page.code,
        svelte: path,
        isTs: result.lang === "ts",
        emitted: result,
        userSyntax: result.userSyntax,
        page: map,
      });
      effects.files.push(genPath);
      write(genPath, result.out.code);
    }
    // A package's component, which an import of the package finds through
    // `paths`: generated apart, by its path in `node_modules`.
    const packageCode = new Map<string, string>();
    for (const { specifier, path } of packageComponents) {
      const text = readFileSync(path, "utf-8");
      const key = hash(`${path}\0package\0${text}`);
      const cached = emitCache.entries[key]?.genPath;
      let genPath = cached && existsSync(cached) ? cached : undefined;
      if (genPath) written.add(genPath);
      else {
        const inPackages = `${sep}node_modules${sep}`;
        const at = path.lastIndexOf(inPackages) + inPackages.length;
        const genFrom = join(packagesDir, dirname(path.slice(at)));
        let result: ReturnType<typeof emit>;
        try {
          result = emit(text, {
            svelte: svelteMajor,
            basename: basename(path),
            checkJs: project.checkJs,
            rewriteImport: (s) =>
              s.startsWith(".")
                ? relativeTo(genFrom, resolve(dirname(path), s))
                : undefined,
          });
        } catch {
          continue;
        }
        if (result.lang === "js" && !project.allowJs) continue;
        genPath = join(
          genFrom,
          `++${basename(path, ".svelte")}.svelte.${result.isTs ? "ts" : "js"}`,
        );
        write(genPath, result.out.code);
      }
      nextEmitCache.entries[key] = {
        files: [genPath],
        genPath,
        diagnostics: [],
      };
      packageCode.set(specifier, genPath);
    }
    if (incremental) write(emitCachePath, JSON.stringify(nextEmitCache));

    // An untyped JS component, as TypeScript has an untyped JS module:
    // `any`, and so is each name imported from it. A declaration, since
    // an untyped JS file in `node_modules`, where this goes, would get
    // Svelte's `*.svelte` module type instead.
    const untypedNames = new Map<string, Set<string>>();
    for (const i of untypedImports) {
      const names = untypedNames.get(i.target) ?? new Set<string>();
      for (const name of i.names) names.add(name);
      untypedNames.set(i.target, names);
    }
    const untypedDeclarationOf = (target: string) =>
      join(
        genDir,
        relative(root, dirname(target)),
        `${basename(target, ".svelte")}.d.svelte.ts`,
      );
    if (declarations)
      for (const [target, names] of untypedNames)
        write(untypedDeclarationOf(target), untypedDeclaration(names));

    // SvelteKit: its files get the types svelte-check gives them, in copies
    // that replace them, and the `./$types` they import, mirrored next to the
    // generated code, import those copies.
    const mirror = (path: string) => join(genDir, relative(root, path));
    const kitProject =
      project.tsconfig !== undefined &&
      (project.rootDirs.some((dir) => dir.includes(".svelte-kit")) ||
        files.some((path) => isKitRouteFile(basename(path))));
    const replaced: string[] = [];
    if (kitProject) {
      const hooksModule =
        kitMajor(root) >= 3 ? "@sveltejs/kit/hooks" : "@sveltejs/kit";
      for (const path of scriptsOf(project, isKitFile)) {
        if (!under(path, root)) continue;
        const source = readFileSync(path, "utf-8");
        const output = kitFile(path, source, hooksModule);
        if (!output) continue;
        replaced.push(path);
        outputs.set(mirror(path), {
          output,
          source,
          svelte: path,
          isTs: !JS_FILE.test(path),
          emitted: NOTHING_EMITTED,
          kit: true,
        });
        write(mirror(path), output.code);
      }
    }
    const rootDirs: string[] = [];
    for (const dir of project.rootDirs) {
      if (dir === root || under(dir, outDir)) continue;
      if (!(kitProject && under(dir, root) && existsSync(dir))) {
        rootDirs.push(dir);
        continue;
      }
      // A rootDir in the project, such as SvelteKit's `.svelte-kit/types`.
      replaced.push(dir);
      rootDirs.push(mirror(dir));
      // Its `$types.d.ts`, and SvelteKit 2's `proxy+page.server.ts` copies.
      for (const file of glob(dir, ["**/*.{ts,js}"]))
        write(mirror(join(dir, file)), readFileSync(join(dir, file), "utf-8"));
    }
    // An alias (`$lib/*`) finds a component's generated code before
    // its source.
    const paths = Object.fromEntries(
      Object.entries(project.paths).map(([key, targets]) => [
        key,
        targets.flatMap((t) => (under(t, root) ? [mirror(t), t] : [t])),
      ]),
    );
    // `rootDirs` maps only a relative import: one through the package's own
    // name finds an untyped component's declaration by name.
    if (declarations)
      for (const i of untypedImports)
        if (!i.specifier.startsWith("."))
          paths[i.specifier] = [untypedDeclarationOf(i.target)];
    for (const [specifier, genPath] of packageCode)
      paths[specifier] = [genPath];

    // A copy beside the generated code, so its `import("svelte")` is the
    // project's Svelte, not whichever this package was installed with.
    const shims = join(outDir, "shims.d.ts");
    write(shims, shim("shims.d.ts"));
    if (svelteMajor === 3) write(svelteHtml, shim("svelte3-elements.d.ts"));

    const rel = (path: string) => relativeTo(outDir, path);
    /** The program's root files: generated code in place of what it replaces. */
    const generatedFor = new Map(
      [...outputs].map(([genPath, gen]) => [gen.svelte, genPath]),
    );
    const replacedSet = new Set(replaced);
    const rootFiles = [
      ...new Set([
        ...listedFiles
          .filter((path) => path.endsWith(".svelte"))
          .map((path) => generatedFor.get(path))
          .filter((path): path is string => path !== undefined),
        ...[...outputs]
          .filter(([, gen]) => !gen.kit)
          .map(([genPath]) => genPath),
        // The project's own TypeScript, which can import components.
        ...listedFiles
          .filter((path) => !path.endsWith(".svelte"))
          .map((path) => {
            if (replacedSet.has(path)) return generatedFor.get(path);
            const dir = replaced.find((d) => under(path, d));
            return dir ? mirror(path) : path;
          })
          .filter((path): path is string => path !== undefined),
      ]),
    ];
    write(
      tsconfig,
      JSON.stringify(
        {
          ...(project.tsconfig ? { extends: rel(project.tsconfig) } : {}),
          compilerOptions: {
            ...(project.tsconfig
              ? svelteCheckOptions(project.options)
              : DEFAULT_COMPILER_OPTIONS),
            // Expanded here, `${configDir}` would be this folder.
            ...Object.fromEntries(
              Object.entries(project.configDirOptions).map(([name, value]) => [
                name,
                typeof value === "string" ? rel(value) : value.map(rel),
              ]),
            ),
            rootDirs: [rel(root), "svelte", ...rootDirs.map(rel)],
            ...(Object.keys(paths).length > 0
              ? {
                  paths: Object.fromEntries(
                    // Against the `baseUrl` ours inherits, if any.
                    Object.entries(paths).map(([key, targets]) => [
                      key,
                      targets.map((t) =>
                        relativeTo(project.baseUrl ?? outDir, t),
                      ),
                    ]),
                  ),
                }
              : {}),
            allowArbitraryExtensions: true,
            noEmit: true,
            // Ours, never the project's: a tsconfig's own `incremental` and
            // `tsBuildInfoFile` would have the checker write this program's
            // build info over the project's.
            composite: false,
            incremental,
            ...(incremental ? { tsBuildInfoFile: "./tsbuildinfo" } : {}),
          },
          // Listed rather than globbed: `include` skips dot folders and
          // `node_modules`, where the generated code lives by default. In
          // svelte-check's order, which decides how TypeScript prints a
          // union: components, the project's TS and JS, then the shims.
          files: [
            ...rootFiles,
            shims,
            svelteHtml,
            // Svelte 5's runes, as globals, as svelte2tsx references them.
            ...(svelteMajor >= 5 ? [join(svelteDir, "types/index.d.ts")] : []),
          ].map(rel),
          include: [],
          // The components are already TypeScript here. A content mapper
          // (TypeScript 7.1) the project's tsconfig declares would claim
          // them again, and needs `--runExternalCode` to run at all.
          contentMappers: [],
        },
        null,
        2,
      ),
    );
    write(join(outDir, MANIFEST), JSON.stringify([...written].sort()));
    // Code for a component that's gone, which an import could still find.
    // A manifest from before `cwd` was resolved can name this run's files
    // by another path.
    for (const path of previous)
      if (!written.has(path) && !written.has(realPath(path)))
        writes.push(limited(() => rm(path, { force: true })));
  }
  await Promise.all(writes);
  // The caches go here, generated code or not.
  if (incremental) await mkdir(outDir, { recursive: true });
  const emitted = performance.now();

  // The compiler pass runs while the checker's process works.
  const launch =
    checker && native && sources.has("js") ? await native : undefined;
  // What a last run learned of the tsconfig's deprecated options, so this
  // one runs the checker once, not twice.
  const deprecationsPath = join(outDir, DEPRECATIONS_CACHE);
  const deprecationsKey = hash(
    JSON.stringify([
      checker,
      // A forwarded compiler option can be a deprecated one.
      extraArgs,
      incremental ? await fileFacts.keysOf(project.configFiles) : [],
      packagesKey,
    ]),
  );
  const known = incremental
    ? await readFile(deprecationsPath, "utf-8")
        .then((text) => ownWrite<DeprecationsCache>(JSON.parse(text)))
        .then((c) => (c.key === deprecationsKey ? c : undefined))
        .catch(() => undefined)
    : undefined;
  const checking =
    checker && launch
      ? run(
          launch.command,
          [
            ...launch.prefix,
            ...checkerArgs(checker, tsconfig),
            ...extraArgs,
            ...(known ? ["--ignoreDeprecations", known.ignore] : []),
          ],
          cwd,
          launch.shell,
        ).then(({ output, code }) => ({ output, code, at: performance.now() }))
      : Promise.resolve({ output: "", code: 0, at: emitted });
  // In TypeScript's program order, as svelte-check lists them: a file's
  // imports before it; in a file, the compiler's before the checker's.
  // The generated code: as this run wrote it, or read back from disk
  // rather than generated again.
  const generatedOf = new Map(
    [...outputs].map(([genPath, gen]) => [gen.svelte, genPath]),
  );
  const ordering = programOrder(
    // Generated code, whose imports include SvelteKit's `./$types`.
    (file) => {
      const path = generatedOf.get(file) ?? file;
      return fileFacts.of(
        path,
        "specifiers",
        specifiersOf,
        generated.get(path),
      );
    },
    importResolver([root, ...project.rootDirs], project.paths),
  );
  // Every file TypeScript lists, in its order, not only those with errors:
  // an error-free `index.ts` that imports components puts them in its
  // import order. Ordered while the checker and the worker work, as what
  // they report doesn't change it; after a compile on this thread.
  const listedSet = new Set(listedFiles);
  if (compilingOffThread) ordering.add(listedFiles);

  const compiled: Diagnostic[] = [];
  const perFile: CompilerDiagnostic[][] = [];
  const perModule: CompilerDiagnostic[][] = [];
  if (sources.has("svelte")) {
    if (missing.length > 0) {
      // Here, once the checker runs, when there's no worker for it.
      const fresh =
        (await compilingOffThread) ?? (await compileAll(compileRequest));
      for (const [n, i] of missing.entries())
        cache.entries[keys[i] ?? ""] = fresh.results[n] ?? [];
      cache.shape = fresh.shape;
      cache.shapeKey = fresh.shape && shapeKey;
    }
    for (const key of keys) perFile.push(cache.entries[key] ?? []);
    if (compilingModules) {
      const fresh = await compilingModules;
      for (const [n, i] of missingModules.entries())
        cache.entries[moduleKeys[i] ?? ""] = fresh[n] ?? [];
    }
    for (const key of moduleKeys) perModule.push(cache.entries[key] ?? []);
    if (incremental) {
      const kept = Object.fromEntries(
        [...keys, ...moduleKeys].map((key) => [key, cache.entries[key] ?? []]),
      );
      await writeFile(
        cachePath,
        JSON.stringify({
          fingerprint,
          entries: kept,
          shape: cache.shape,
          shapeKey: cache.shapeKey,
        } satisfies CompileCache),
      );
    }
  }
  const byFile: (readonly [string, CompilerDiagnostic[] | undefined])[] = [
    ...files.map((path, i) => [path, perFile[i]] as const),
    ...modules.map((path, i) => [path, perModule[i]] as const),
  ];
  for (const [path, found] of byFile)
    for (const d of found ?? []) {
      const level = options.compilerWarnings?.[d.code];
      if (d.severity === "warning" && level === "ignore") continue;
      compiled.push({
        file: path,
        ...d,
        severity: level === "error" ? "error" : d.severity,
        source: "svelte",
      });
    }
  const compiledAt = (await compiledOffThreadAt) ?? performance.now();
  ordering.add(listedFiles);
  let { output: text, code, at: checked } = await checking;

  // An error on the generated tsconfig is about an option the project set:
  // ours extends its tsconfig.
  const onOptions = (d: RawDiagnostic) =>
    d.file !== "" && resolve(cwd, d.file) === tsconfig;
  let raw = [...(known?.diagnostics ?? []), ...parseDiagnostics(text)];
  // A deprecated option stops tsc before it type-checks. svelte-check's
  // language service checks anyway and warns of the option, so the checker
  // runs again, told to ignore it.
  const ignore = new Set(
    raw.map((d) => onOptions(d) && IGNORE_DEPRECATIONS.exec(d.message)?.[1]),
  );
  const [ignored] = ignore;
  if (checker && launch && !known && ignore.size === 1 && ignored) {
    const deprecated = raw;
    ({ output: text, code } = await run(
      launch.command,
      [
        ...launch.prefix,
        ...checkerArgs(checker, tsconfig),
        ...extraArgs,
        "--ignoreDeprecations",
        ignored,
      ],
      cwd,
      launch.shell,
    ));
    checked = performance.now();
    raw = [...deprecated, ...parseDiagnostics(text)];
    if (incremental)
      await writeFile(
        deprecationsPath,
        JSON.stringify({
          key: deprecationsKey,
          ignore: ignored,
          diagnostics: deprecated,
        } satisfies DeprecationsCache),
      );
  }
  const inOutput = (file: string) =>
    resolve(cwd, file).startsWith(`${outDir}${sep}`);
  // A syntax error in generated code stops the checker before it
  // type-checks anything, so it must fail the run, not pass it. A type
  // error anywhere means it type-checked, and a TS1xxx error was one of
  // the semantic ones (no default export, misplaced `await`). A repeated
  // key is one too: the checker reports it as it type-checks.
  const typeChecked = raw.some((d) => TYPE_CODE.test(d.code));
  const syntax = typeChecked
    ? []
    : raw.filter(
        (d) =>
          inOutput(d.file) &&
          SYNTAX_CODE.test(d.code) &&
          d.code !== REPEATED_KEY &&
          !outputs.get(resolve(cwd, d.file))?.kit &&
          !outputs.get(resolve(cwd, d.file))?.userSyntax,
      );
  // `bun check` stops on an option's error too, which is the project's.
  if (syntax.length > 0 || (STOPPED.test(text) && !raw.some(onOptions)))
    throw new EmitError(
      `Generated code has syntax errors:\n${syntax
        .slice(0, 20)
        .map((d) => `${d.file}(${d.line},${d.column}): ${d.code} ${d.message}`)
        .join("\n")}`,
    );
  // A checker that fails with no error to report didn't check: a wrong
  // binary, say, or a crash. Its output says why, and the run must fail,
  // not report a clean result and cache it.
  if (code !== 0 && raw.length === 0)
    throw new SvelteTypecheckError(
      "TC_CHECKER_FAILED",
      `The ${checker} checker exited with code ${code} and reported no errors:\n${text.trim()}`,
    );

  const locators = new Map<string, ReturnType<typeof createLocator>>();
  const locator = (key: string, content: () => string) => {
    let found = locators.get(key);
    if (!found) {
      found = createLocator(content());
      locators.set(key, found);
    }
    return found;
  };
  /** The end of the token an error starts at, as the editor underlines it. */
  const endOf = (source: string, offset: number, file: string) => {
    const length = TOKEN.exec(source.slice(offset))?.[0].length ?? 0;
    const end = locator(file, () => source).position(offset + length);
    return { endLine: end.line, endColumn: end.column };
  };
  // Where an offset in a component's source is in its file, and that
  // file's text: in a page, through its map, and `undefined` in code the
  // page doesn't have.
  const placeIn = (
    gen: { svelte: string; source: string; page?: PageMap | undefined },
    offset: number,
  ) => {
    if (!gen.page)
      return {
        ...locator(gen.svelte, () => gen.source).position(offset),
        offset,
        text: gen.source,
      };
    const at = gen.page.place(offset);
    return at && { ...at, text: gen.page.text };
  };
  // An error in a page's code that the page doesn't have: at the page.
  const generatedIn = (
    gen: { svelte: string; isTs: boolean },
    d: RawDiagnostic,
    message: string,
  ): Diagnostic => ({
    ...d,
    file: gen.svelte,
    line: 1,
    column: 1,
    severity: "error",
    source: gen.isTs ? "ts" : "js",
    message: inGeneratedCode(message),
    generated: true,
  });
  const diagnostics: Diagnostic[] = [];
  const dropped: Diagnostic[] = [];
  const storeErrors: Diagnostic[] = [];
  const seen = new Set<string>();
  for (const d of raw) {
    if (d.file === "") {
      // About the generated code (a root file it can't read): our bug.
      if (d.message.includes(outDir))
        throw new EmitError(`${d.code}: ${d.message}`);
      // An option's, as svelte-check reports one: on the tsconfig.
      diagnostics.push({
        ...d,
        file: project.tsconfig ?? workspace,
        severity: "error",
        source: "ts",
      });
      continue;
    }
    if (onOptions(d)) {
      // As svelte-check reports it: at the option in the project's
      // tsconfig, else at its `compilerOptions`. A deprecated one, which
      // didn't stop the check, warns.
      const file = project.tsconfig ?? workspace;
      const content = project.tsconfig
        ? readFileSync(project.tsconfig, "utf-8")
        : "";
      const offset = optionOffset(content, d.message);
      diagnostics.push({
        ...d,
        // `baseUrl`'s replacement, which names a folder from ours.
        message: d.message.replace(
          BASE_URL_HINT,
          (_, target: string, rest: string) =>
            `"paths": {"*": ["${relativeTo(dirname(file), resolve(dirname(tsconfig), target))}${rest}"]}`,
        ),
        file,
        ...locator(file, () => content).position(offset),
        ...endOf(content, offset, file),
        severity: IGNORE_DEPRECATIONS.test(d.message) ? "warning" : "error",
        source: "ts",
      });
      continue;
    }
    const abs = resolve(cwd, d.file);
    const gen = outputs.get(abs);
    let mapped: Diagnostic;
    if (gen) {
      const offset = locator(abs, () => gen.output.code).offset(
        d.line,
        d.column,
      );
      const source = gen.output.toSource(offset);
      if (source === null) {
        // svelte-check reports a `$name` that isn't a store at each use.
        const store = STORE_ERROR.test(d.code)
          ? gen.emitted.storeDeclarations.find(
              (s) => s.start <= offset && offset < s.end,
            )
          : undefined;
        if (store) {
          // After the file's other errors, as svelte-check adds them.
          for (const use of store.uses) {
            const at = placeIn(gen, use);
            const end = placeIn(gen, use + store.name.length + 1) ?? at;
            const message = `Cannot use '${store.name}' as a store. '${store.name}' needs to be an object with a subscribe method on it.\n\n${d.message}`;
            storeErrors.push(
              at
                ? {
                    ...d,
                    file: gen.svelte,
                    line: at.line,
                    column: at.column,
                    endLine: end?.line ?? at.line,
                    endColumn: end?.column ?? at.column,
                    severity: "error",
                    source: gen.isTs ? "ts" : "js",
                    message,
                  }
                : generatedIn(gen, d, message),
            );
          }
          continue;
        }
        // svelte-check names a `bind:` of a prop that isn't `$bindable()`.
        const binding =
          d.code === "TS2322"
            ? gen.emitted.bindingChecks.find(
                (b) => b.start <= offset && offset < b.end,
              )
            : undefined;
        if (binding) {
          const at = placeIn(gen, binding.from);
          const end = placeIn(gen, binding.to) ?? at;
          const message = nonBindableMessage(d.message);
          diagnostics.push(
            at
              ? {
                  ...d,
                  file: gen.svelte,
                  line: at.line,
                  column: at.column,
                  endLine: end?.line ?? at.line,
                  endColumn: end?.column ?? at.column,
                  severity: "error",
                  source: gen.isTs ? "ts" : "js",
                  message,
                }
              : generatedIn(gen, d, message),
          );
          continue;
        }
        dropped.push({ ...d, file: abs, severity: "error", source: "ts" });
        continue;
      }
      // What svelte-check filters out: a `$:` label TypeScript calls unused,
      // a no-op comma in `$: a, b`, a transition's third argument, and a
      // repeated `on:`'s repeated key.
      const within = (ranges: [number, number][]) =>
        ranges.some(([from, to]) => from <= source && source < to);
      if (
        (REACTIVE_NOISE.test(d.code) && within(gen.emitted.reactive)) ||
        (d.code === "TS2554" &&
          d.message.startsWith("Expected 3 arguments") &&
          within(gen.emitted.transitions)) ||
        (d.code === REPEATED_KEY && within(gen.emitted.repeatedKeys))
      )
        continue;
      const start = placeIn(gen, source);
      mapped = withHint(
        start
          ? {
              ...d,
              file: gen.svelte,
              line: start.line,
              column: start.column,
              ...endOf(start.text, start.offset, gen.svelte),
              severity: "error",
              source: gen.isTs ? "ts" : "js",
            }
          : generatedIn(gen, d, d.message),
        svelteMajor,
      );
    } else if (inOutput(d.file) || !project.reports(abs)) {
      // svelte-check reports nothing in a package's component either.
      if (inOutput(d.file) && !under(abs, packagesDir))
        dropped.push({ ...d, file: abs, severity: "error", source: "ts" });
      continue;
    } else {
      const content = readFileSync(abs, "utf-8");
      const offset = locator(abs, () => content).offset(d.line, d.column);
      mapped = {
        ...d,
        file: abs,
        ...endOf(content, offset, abs),
        severity: "error",
        source: JS_FILE.test(abs) ? "js" : "ts",
      };
    }
    // Errors in a page's generated code are all at its start: by their
    // position in the generated code instead.
    const key = mapped.generated
      ? `${mapped.file}:${d.file}:${d.line}:${d.column}:${mapped.code}`
      : `${mapped.file}:${mapped.line}:${mapped.column}:${mapped.code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    diagnostics.push(mapped);
  }
  diagnostics.push(...storeErrors);
  // A message that names generated code names its source, as svelte-check's
  // name the `.svelte` file: `<out>/svelte/src/A.d.svelte` is
  // `src/A.svelte`. TypeScript names a file `/`-separated, and on Windows
  // svelte-check with a lowercase drive letter, as a file URI's path has it.
  const pagePaths = new Set(pageFiles.map((page) => page.path));
  const generatedPath = new RegExp(
    `${escapeRegExp(`${toPosix(genDir)}/`)}[^"'\\s]*`,
    "gi",
  );
  for (const d of diagnostics) {
    if (UNRESOLVED_MODULE.test(d.code))
      d.message = d.message.replace(OTHER_TYPES, "");
    d.message = d.message.replace(generatedPath, (path) => {
      const named = join(root, relative(toPosix(genDir), path)).replace(
        GENERATED_NAME,
        "$1.svelte",
      );
      // A page's code, `++A.md.svelte.ts`, names `A.md`,
      // never `A.md.svelte`.
      const page = named.slice(0, -".svelte".length);
      return asTypeScriptPath(pagePaths.has(page) ? page : named);
    });
    if (process.platform === "win32")
      d.message = d.message.replace(DRIVE_PATH, (drive) => drive.toLowerCase());
    // TypeScript gives another line when the program has the package's
    // types, or its `@types`, from another import. Rare, and the checker
    // doesn't say, so this is the usual one.
    if (d.code === "TS7016")
      d.message = d.message.replace(
        UNUSABLE_TYPES,
        (_, head: string, specifier: string) => {
          // `@scope/name`'s `@types` package is `@types/scope__name`.
          const pkg = PACKAGE_NAME.exec(specifier)?.[0] ?? specifier;
          const name = pkg.includes("/")
            ? pkg.slice(1).replace("/", "__")
            : pkg;
          return `${head}\n  Try \`npm i --save-dev @types/${name}\` if it exists or add a new declaration (.d.ts) file containing \`declare module '${specifier}';\``;
        },
      );
  }
  diagnostics.push(...compiled);
  if (sources.has("js")) diagnostics.push(...parseErrors);
  // Without `allowJs`, svelte-check still loads a JS component, so an
  // import of it from TypeScript is untyped (TS7016). It isn't in this
  // program, so the import is found here. So is one of a component that
  // isn't there (TS2307), which Svelte's types declare to the checker.
  const sideEffectsChecked =
    project.noUncheckedSideEffectImports ??
    // TypeScript 6 turned it on; tsgo, tsrs and Bun check them too.
    !(checker === "tsc" && Number.parseInt(command?.version ?? "") < 6);
  const importErrors = [
    ...untypedImports.map((i) => ({
      ...i,
      source: "ts" as const,
      code: "TS7016",
      message: `Could not find a declaration file for module '${i.specifier}'. '${asTypeScriptPath(i.target)}' implicitly has an 'any' type.`,
    })),
    ...missingImports
      // A side-effect import is checked only with that option.
      .filter((i) => i.form !== "side-effect" || sideEffectsChecked)
      .map((i) => ({
        ...i,
        ...(i.form === "side-effect"
          ? {
              code: "TS2882",
              message: `Cannot find module or type declarations for side-effect import of '${i.specifier}'.`,
            }
          : {
              code: "TS2307",
              message: `Cannot find module '${i.specifier}' or its corresponding type declarations.`,
            }),
      })),
  ];
  if (importErrors.length > 0) {
    /** `@ts-expect-error`s that these errors would have used, by file and line. */
    const expected = new Set<string>();
    const untypedErrors: Diagnostic[] = [];
    for (const i of importErrors) {
      // With `skipLibCheck`, a declaration file's errors aren't reported.
      if (project.skipLibCheck && DECLARATION_FILE.test(i.path)) continue;
      if (i.directive) {
        if (i.directive === "expect-error")
          expected.add(`${i.path}:${i.line - 1}`);
        continue;
      }
      untypedErrors.push({
        file: i.path,
        line: i.line,
        column: i.column,
        // The specifier, quotes included, as the editor underlines it.
        endLine: i.line,
        endColumn: i.column + i.length,
        severity: "error",
        source: i.source,
        code: i.code,
        message: i.message,
      });
    }
    untypedErrors.sort(
      (a, b) =>
        a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column,
    );
    // Where TypeScript reports it: after the errors before the import in
    // its file (another import's, say), and before those after it.
    for (const error of untypedErrors) {
      const after = diagnostics.findIndex(
        (d) =>
          d.file === error.file &&
          d.source !== "svelte" &&
          (d.line > error.line ||
            (d.line === error.line && d.column > error.column)),
      );
      diagnostics.splice(after === -1 ? diagnostics.length : after, 0, error);
    }
    // An `@ts-expect-error` that TS7016 would have used isn't unused, as
    // TypeScript reports it here, where nothing reads the import.
    if (expected.size > 0) {
      const kept = diagnostics.filter(
        (d) => !(d.code === "TS2578" && expected.has(`${d.file}:${d.line}`)),
      );
      diagnostics.length = 0;
      diagnostics.push(...kept);
    }
  }
  // TypeScript fails a tsconfig that includes nothing, and svelte-check
  // reports it; one that includes no components, svelte-check warns of.
  // A page is an input too, so a project of pages alone has some.
  const pageCount = pageFiles.length;
  if (
    project.tsconfig &&
    project.inputSpecs &&
    listedFiles.length === 0 &&
    pageCount === 0
  )
    diagnostics.push({
      file: project.tsconfig,
      line: 1,
      column: 1,
      severity: "error",
      source: "ts",
      code: "TS18003",
      message: `No inputs were found in config file '${asTypeScriptPath(project.tsconfig)}'. Specified 'include' paths were '${JSON.stringify(project.inputSpecs.include)}' and 'exclude' paths were '${JSON.stringify(project.inputSpecs.exclude)}'.`,
    });
  else if (
    project.tsconfig &&
    !options.components &&
    files.length === 0 &&
    pageCount === 0
  )
    diagnostics.push({
      file: project.tsconfig,
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 1,
      severity: "warning",
      source: "svelte",
      code: "100001",
      message: `No svelte input files were found in config file '${asTypeScriptPath(project.tsconfig)}'. Did you forget to add svelte files to the 'include' in your ${basename(project.tsconfig)}? Specified 'include' paths were '${JSON.stringify(project.raw.include)}' and 'exclude' paths were '${JSON.stringify(project.raw.exclude)}'`,
    });
  // A component that doesn't parse has its error from both passes, as in
  // svelte-check: once here, as the compiler's, which names its code.
  const fromCompiler = diagnostics.filter((d) => d.source === "svelte");
  const compilerErrors = new Set(fromCompiler.map(sameErrorKey));
  // svelte-check's two copies come from the project's own parser, so they
  // always match; svelte-ast's can word it as another Svelte version
  // does. Where the compiler failed the file, its copy is the one.
  const compilerFailed = new Set(
    fromCompiler.filter((d) => d.severity === "error").map((d) => d.file),
  );
  const parseErrorSet = new Set(parseErrors.filter((d) => d.code === "-1"));
  const reported = diagnostics.filter(
    (d) =>
      (!errorsOnly || d.severity === "error") &&
      (d.source === "svelte" ||
        (!compilerErrors.has(sameErrorKey(d)) &&
          !(parseErrorSet.has(d) && compilerFailed.has(d.file)))),
  );
  // A reported file outside the listed ones comes after them.
  ordering.add(
    [...new Set(reported.map((d) => d.file))]
      .filter((file) => !listedSet.has(file))
      .sort(byFolder),
  );
  const { order, imports } = ordering;
  // Only some files' diagnostics: those, and the files that import them,
  // whose errors a change to them can cause.
  let skipped = 0;
  if (options.only) {
    const shown = new Set(options.only.map((path) => resolve(cwd, path)));
    for (const [file, targets] of imports)
      for (const target of targets)
        if (options.only.some((path) => resolve(cwd, path) === target))
          shown.add(file);
    const kept = reported.filter((d) => shown.has(d.file));
    skipped = reported.length - kept.length;
    reported.length = 0;
    reported.push(...kept);
  }
  const sourceRank = (d: Diagnostic) => (d.source === "svelte" ? 0 : 1);
  // Stable: in a file, the checker's order (generated code's, so a hoisted
  // snippet's errors come first), as svelte-check keeps it.
  reported.sort(
    (a, b) =>
      (order.get(a.file) ?? 0) - (order.get(b.file) ?? 0) ||
      sourceRank(a) - sourceRank(b),
  );

  const result: TypecheckResult = {
    diagnostics: reported,
    workspace,
    tsconfig: project.tsconfig,
    components: files.length,
    ...(pageSet
      ? {
          pages: sources.has("js") ? pageFiles.length - jsPages : 0,
          uncheckedJsPages: jsPages,
          pageExtensions: pageSet.extensions,
        }
      : {}),
    skipped,
    dropped,
    failed,
    checker,
    checkerVersion: command?.version,
    timings: {
      emit: emitted - started,
      check: checked - emitted,
      // Not from `emitted`: on the worker, it can start well before.
      compile: compiledAt - (compileStartedAt ?? emitted),
    },
  };
  const inputs = [
    ...[...order.keys()].filter((path) => !under(path, outDir)),
    // The components packages export, read outside the program.
    ...packageComponents.map(({ path }) => path),
  ]
    .flatMap((path) => [path, ...declarationsBeside(path)])
    .concat(packageComponents.map(({ manifest }) => manifest))
    // What the pages' preprocessors read.
    .concat(pageSet?.dependencies() ?? []);
  // A result with an import that resolved to nothing isn't kept: the file
  // it names can appear anywhere resolution looks, which nothing here stats.
  if (
    incremental &&
    (missingImports.length > 0 ||
      diagnostics.some((d) => UNRESOLVED_MODULE.test(d.code)))
  ) {
    await fileFacts.save();
    await rm(resultPath, { force: true });
  } else if (incremental) {
    const inputsKey = hash(JSON.stringify(await fileFacts.keysOf(inputs)));
    await fileFacts.save();
    await writeFile(
      resultPath,
      JSON.stringify({
        key: runKey,
        inputs,
        inputsKey,
        result,
      } satisfies ResultCache),
    );
  }
  // Nothing of the run's left running once it returns.
  await cleared?.deleted;
  return result;
}

const FACTS_CACHE = "files.json";
const DEPRECATIONS_CACHE = "deprecations.json";
interface DeprecationsCache {
  /** The checker, and the stats of the tsconfigs and package files. */
  key: string;
  /** The `ignoreDeprecations` the checker asked for. */
  ignore: string;
  /** The checker's errors for the deprecated options. */
  diagnostics: RawDiagnostic[];
}
interface Facts {
  /** Its size and modification time. */
  stat: string;
  // Its text's hash, which a run after a checkout or a `touch` knows it by
  // once the stat differs.
  hash: string;
  /** Its imports' specifiers, in TypeScript's order. */
  specifiers?: string[];
  /** Its `.svelte` imports. */
  svelteImports?: SvelteImport[];
}

/** An import of a `.svelte` file, from a TS file or component. */
interface SvelteImport {
  specifier: string;
  /** The specifier's. */
  line: number;
  column: number;
  /** A `@ts-ignore` or `@ts-expect-error` on the line before. */
  directive: "ignore" | "expect-error" | null;
  /** The names it imports, or re-exports. */
  names: string[];
  /** The specifier's length, quotes included. */
  length: number;
  /** `import "./A.svelte"`, which binds nothing, or `import("./A.svelte")`. */
  form?: "side-effect" | "dynamic";
}

/** A declaration of every `.svelte` module, as Svelte's types have one. */
const SVELTE_MODULE_DECLARATION = /declare\s+module\s+(["'])\*\.svelte\1/;
/** A file's leading comments, where TypeScript reads `@ts-nocheck`. */
const LEADING_COMMENTS = /^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/;
const NO_CHECK = /^\s*(?:\/\/|\/\*|\*)\s*@ts-nocheck\b/m;

/** Whether a module, or a component's script, starts with `@ts-nocheck`. */
function hasNoCheck(content: string, component: boolean): boolean {
  const lexed = component ? lexComponent(content) : undefined;
  const scripts = lexed
    ? [lexed.module, lexed.instance].flatMap((script) =>
        script ? [content.slice(script.content.start, script.content.end)] : [],
      )
    : [content];
  return scripts.some((script) =>
    NO_CHECK.test(LEADING_COMMENTS.exec(script)?.[0] ?? ""),
  );
}

/** The folder of the package a bare specifier names, from `from` up. */
function packageDirOf(from: string, specifier: string): string | undefined {
  const parts = specifier.split("/");
  const name = (
    specifier.startsWith("@") ? parts.slice(0, 2) : parts.slice(0, 1)
  ).join("/");
  for (let dir = dirname(from); ; dir = dirname(dir)) {
    const path = join(dir, "node_modules", name);
    if (existsSync(path)) return path;
    if (dirname(dir) === dir) return;
  }
}

/** `import` alone before a specifier: an import for its side effects. */
const SIDE_EFFECT_IMPORT = /^import\s*$/;

/** A source's `.svelte` imports: a module's, or a component's scripts'. */
function svelteImportsOf(content: string, component: boolean): SvelteImport[] {
  if (!content.includes(".svelte")) return [];
  const lexed = component ? lexComponent(content) : undefined;
  const ranges = lexed
    ? [lexed.module, lexed.instance].flatMap((script) =>
        script ? [[script.content.start, script.content.end] as const] : [],
      )
    : [[0, content.length] as const];
  const locate = createLocator(content);
  const lines = content.split("\n");
  const at = (
    offset: number,
  ): Pick<SvelteImport, "line" | "column" | "directive"> => {
    const position = locate.position(offset);
    const directive = TS_DIRECTIVE.exec(lines[position.line - 2] ?? "")?.[1];
    return {
      line: position.line,
      column: position.column,
      directive:
        directive === "ignore" || directive === "expect-error"
          ? directive
          : null,
    };
  };
  return ranges.flatMap(([start, end]) => {
    const script = content.slice(start, end);
    const statements = lexImportsExports(script).flatMap(
      (statement): SvelteImport[] => {
        const source = statement.source;
        if (!source?.value.endsWith(".svelte")) return [];
        const sideEffect =
          statement.kind === "import" &&
          SIDE_EFFECT_IMPORT.test(script.slice(statement.start, source.start));
        return [
          {
            specifier: source.value,
            ...at(start + source.start),
            length: source.end - source.start,
            names: statement.specifiers.flatMap((spec) => {
              // An import's name in the module, or a re-export's.
              const name = "imported" in spec ? spec.imported : spec.local;
              return name === "*" ? [] : [name];
            }),
            ...(sideEffect ? { form: "side-effect" as const } : {}),
          },
        ];
      },
    );
    const dynamic = lexDynamicImports(script).flatMap(
      ({ kind, source }): SvelteImport[] =>
        kind === "import" && source?.value.endsWith(".svelte")
          ? [
              {
                specifier: source.value,
                ...at(start + source.start),
                length: source.end - source.start,
                names: [],
                form: "dynamic",
              },
            ]
          : [],
    );
    return [...statements, ...dynamic].sort(
      (a, b) => a.line - b.line || a.column - b.column,
    );
  });
}

/**
 * An untyped module, as TypeScript has one: its default export is `any`,
 * and so is each name it's imported by, each as a value and as a type that
 * takes type arguments, unused but for the type to read them.
 */
function untypedDeclaration(names: Set<string>): string {
  const declare = (name: string) =>
    `declare const ${name}: any;\ntype ${name}<${UNTYPED_PARAMS}> = any & [${UNTYPED_ARGS}];\n`;
  const named = [...names].filter(
    (name) => name !== "default" && IDENTIFIER.test(name),
  );
  return `${[UNTYPED, ...named].map(declare).join("")}export default ${UNTYPED};\n${named.length > 0 ? `export { ${named.join(", ")} };\n` : ""}`;
}
const UNTYPED = "$$untyped";
const UNTYPED_ARGS = "A, B, C, D, E, F, G, H";
const UNTYPED_PARAMS = UNTYPED_ARGS.split(", ")
  .map((p) => `${p} = any`)
  .join(", ");

/**
 * Facts about files, read once per change of a file's text. A file is
 * known as git's index knows it: by its size and modification time, and
 * when those differ, by its text's hash, which keeps its facts when it
 * matches the last run's and refreshes the stat it's known by.
 */
async function factsCache(path: string, enabled: boolean) {
  const entries: Record<string, Facts> = enabled
    ? await readFile(path, "utf-8")
        .then((text) => {
          const cache = ownWrite<{
            format: number;
            entries: Record<string, Facts>;
          }>(JSON.parse(text));
          return cache.format === CACHE_FORMAT ? cache.entries : {};
        })
        .catch(() => ({}))
    : {};
  const used: Record<string, Facts> = {};
  // Whether a stat was refreshed or a file hashed, so a run that keeps
  // the last result saves them.
  let refreshed = false;
  /** Each file's stat, once a run. */
  const stats = new Map<string, string>();
  const statOf = (file: string) => {
    let stat = stats.get(file);
    if (stat === undefined) {
      const found = statSync(file, { throwIfNoEntry: false });
      stat = found ? `${found.size}:${found.mtimeMs}` : "";
      stats.set(file, stat);
    }
    return stat;
  };
  /** Texts `read` read, until `of` has what it needs from them. */
  const texts = new Map<string, string>();
  // A file's facts as they stand: the last run's if its stat or its text
  // is the same, else none yet. `undefined` for a file that's missing.
  const factsOf = (file: string, text?: string): Facts | undefined => {
    const stat = statOf(file);
    if (!stat) return;
    const last = used[file] ?? entries[file];
    if (last?.stat === stat) return (used[file] = last);
    const content = text ?? texts.get(file) ?? readText(file);
    if (content === undefined) return;
    const hash = contentHash(content);
    refreshed = true;
    return (used[file] =
      last?.hash === hash ? { ...last, stat } : { stat, hash });
  };
  // `undefined` for a file gone since its stat, so its key says
  // it's missing.
  const readText = (file: string) => {
    try {
      return readFileSync(file, "utf-8");
    } catch {
      return undefined;
    }
  };
  // The texts a stat can't vouch for, read at once rather than one at a
  // time as they're needed, unless a file's facts have what's `wanted`.
  const prefetch = (files: readonly string[], wanted: (f: Facts) => boolean) =>
    // eslint-disable-next-line no-restricted-syntax -- each read waits for `limited`, a few files at a time
    Promise.all(
      files.map(async (file) => {
        const stat = statOf(file);
        const facts = used[file] ?? entries[file];
        if (!stat || (facts?.stat === stat && wanted(facts))) return;
        if (texts.has(file)) return;
        const text = await limited(() => readFile(file, "utf-8")).catch(
          () => undefined,
        );
        if (text !== undefined) texts.set(file, text);
      }),
    );
  return {
    of<K extends "specifiers" | "svelteImports">(
      file: string,
      kind: K,
      compute: (text: string) => NonNullable<Facts[K]>,
      /** The file's text, when it's known without reading it. */
      text?: string,
    ): NonNullable<Facts[K]> {
      const facts = factsOf(file, text);
      const content = () =>
        text ?? texts.get(file) ?? readFileSync(file, "utf-8");
      const value = facts
        ? (facts[kind] ??= compute(content()))
        : compute(content());
      // A run reads `specifiers` last: `svelteImports` comes first, if at all.
      if (facts?.specifiers) texts.delete(file);
      return value;
    },
    /**
     * Reads the files whose facts aren't kept, all at once, for `of`: one
     * at a time, a run's first read of a project's TS files can take a
     * few hundred milliseconds.
     */
    async read(
      files: string[],
      kind: "specifiers" | "svelteImports",
    ): Promise<void> {
      await prefetch(files, (facts) => facts[kind] !== undefined);
    },
    // Each file as a run's key holds it: by its text, `-` when it's
    // missing. A stat that's the last run's gives its hash unread.
    async keysOf(files: readonly string[]): Promise<string[]> {
      await prefetch(files, () => true);
      return files.map((file) => `${file}:${factsOf(file)?.hash ?? "-"}`);
    },
    // What the run read already, so it's read once.
    textOf: (file: string): string | undefined => texts.get(file),
    // After a run that keeps the last result: the stats it refreshed, so
    // the next run knows the files unread again.
    saveRefreshed: () =>
      refreshed
        ? writeFile(
            path,
            JSON.stringify({
              format: CACHE_FORMAT,
              entries: { ...entries, ...used },
            }),
          )
        : Promise.resolve(),
    save: () =>
      writeFile(path, JSON.stringify({ format: CACHE_FORMAT, entries: used })),
  };
}

/**
 * The declarations TypeScript reads in place of a JS file or a component
 * an import names (`X.svelte.d.ts`, which a build can write beside it), so
 * a change to them, or their creation, is a change to the run.
 */
function declarationsBeside(path: string): string[] {
  if (path.endsWith(".svelte")) return [`${path}.d.ts`];
  return JS_EXTENSION.test(path) ? [path.replace(JS_EXTENSION, ".d.$1ts")] : [];
}

// Old output folders deleted at once: more than stopped runs leave, so
// every deletion starts right away.
const OLD_OUT_DIRS = 8;

/**
 * Empties `outDir` for a run that keeps nothing from the last: moved
 * aside, to a dot folder no glob enters, and deleted while the run goes
 * on, where deleting it first took a tenth of a second on a large
 * project. One an earlier run left, as a stopped one can, goes too.
 * `deleted` is that deletion, which the run waits for before it returns.
 */
async function clearOutDir(
  outDir: string,
): Promise<{ deleted: Promise<unknown> }> {
  const parent = dirname(outDir);
  const prefix = `.${basename(outDir)}.old-`;
  try {
    await rename(outDir, join(parent, `${prefix}${process.pid}-${Date.now()}`));
  } catch (error) {
    // Nothing to clear, or it can't move (Windows, while a file's open).
    if (codeOf(error) !== "ENOENT")
      await rm(outDir, { recursive: true, force: true });
    return { deleted: Promise.resolve() };
  }
  const names = await readdir(parent).catch(() => []);
  return {
    deleted: mapLimit(
      names.filter((name) => name.startsWith(prefix)),
      OLD_OUT_DIRS,
      (name) =>
        rm(join(parent, name), { recursive: true, force: true }).catch(
          () => {},
        ),
    ),
  };
}

const PACKAGE_FILES = [
  "package.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
];

/**
 * The manifests and lockfiles from `dir` up, which a change of
 * dependencies touches.
 */
function packageFilesOf(dir: string): string[] {
  const found: string[] = [];
  for (let at = dir; ; at = dirname(at)) {
    found.push(...PACKAGE_FILES.map((name) => join(at, name)));
    if (dirname(at) === at) return found;
  }
}
