/** A type checker that reads a tsconfig and prints errors as `tsc` does. */
export type Checker = "bun" | "tsrs" | "tsgo" | "tsc";

export interface TypecheckOptions {
  /**
   * The project root the other paths resolve
   * against. Default: `process.cwd()`.
   */
  cwd?: string | undefined;
  /** The project folder, relative to `cwd`. Default: `"."`. */
  workspace?: string | undefined;
  /**
   * The tsconfig or jsconfig, relative to the workspace. With one, the
   * components it includes are checked, and its TS and JS files' errors are
   * reported too. Default: the nearest from the workspace up. `false`: none,
   * so every component under the workspace, and only theirs.
   */
  tsconfig?: string | false | undefined;
  /**
   * With no tsconfig: paths to skip, relative to the workspace, as
   * svelte-check's `--ignore` (a prefix, or `**` at the start or end).
   */
  ignore?: string[] | undefined;
  /**
   * The svelte.config to read preprocessors from, relative to the
   * workspace. Default: the nearest.
   */
  config?: string | undefined;
  /**
   * Default: the project's own TypeScript (`tsc`; native in TypeScript 7),
   * then the first of `tsgo`, `tsrs` and `bun` that's installed.
   */
  checker?: Checker | undefined;
  /**
   * More arguments for the checker, after svelte-typecheck's own: the
   * CLI's after `--`, such as tsrs's `["--fast"]` or tsgo's
   * `["--checkers", "8"]`. Flags that change how the checker runs or
   * what it prints, such as `--watch` or `--pretty`, throw.
   */
  checkerArgs?: string[] | undefined;
  /**
   * Globs of the components to check, relative to the workspace, instead of
   * the tsconfig's.
   */
  components?: string[] | undefined;
  /**
   * Where to write the generated
   * code. Default: `node_modules/.cache/svelte-typecheck/<workspace>`.
   */
  outDir?: string | undefined;
  /**
   * Whether an import of a checked component resolves to its generated
   * code (the default). With `false`, it resolves to the component's own
   * `.svelte.d.ts`, as a library's generated declarations are.
   */
  declarations?: boolean | undefined;
  /**
   * The Svelte package to check against. Default: `svelte`, resolved
   * from `cwd`.
   */
  svelte?: string | undefined;
  /**
   * What to report: `js` for type errors (in TS and JS), `svelte` for the
   * compiler's warnings and errors. `css` is accepted, as svelte-check
   * takes it, and reports nothing. Default: all.
   */
  diagnosticSources?: DiagnosticSource[] | undefined;
  /** `error` reports errors only. Default: `warning`. */
  threshold?: "warning" | "error" | undefined;
  /** Compiler warnings to drop (`ignore`) or report as errors, by code. */
  compilerWarnings?: Record<string, "ignore" | "error"> | undefined;
  /**
   * Keep the generated code between runs: rewrite only what changed, and
   * let `tsc`, tsgo and tsrs reuse their last run. Default `true`.
   */
  incremental?: boolean | undefined;
  /**
   * Report only these files' diagnostics, and those of the files that
   * import them, relative to `cwd`. The whole program is still checked.
   * `--changed` and `--since` pass git's changed files.
   */
  only?: string[] | undefined;
  /**
   * Whether to check pages too: files in the extensions the Svelte config
   * lists besides `.svelte`, such as `.md`, once the config's markup
   * preprocessors make components of them. Each error is reported at its
   * line in the page, or at the page, as `generated`, when it's in code
   * the page doesn't have. svelte-check doesn't check them.
   * Default: `false`.
   */
  pages?: boolean | undefined;
}

/** A kind of check, as svelte-check's `--diagnostic-sources` names them. */
export type DiagnosticSource = "js" | "svelte" | "css";

/**
 * An error or warning, at its line and column (both 1-based) in
 * the source.
 */
export interface Diagnostic {
  /** An absolute path. */
  file: string;
  line: number;
  column: number;
  /** Where the range ends, when known. */
  endLine?: number;
  endColumn?: number;
  severity: "error" | "warning";
  /**
   * `ts` or `js` for a type error (by the file's language), `svelte` for
   * the compiler.
   */
  source: "ts" | "js" | "svelte";
  /** `TS2322`, or a compiler code such as `a11y_missing_attribute`. */
  code: string;
  message: string;
  /**
   * In a page's code that the page doesn't have, which its preprocessors
   * generated: at the page's start, as no line of it is the error's.
   */
  generated?: true;
}

export interface TypecheckResult {
  diagnostics: Diagnostic[];
  /** The workspace, as an absolute path. */
  workspace: string;
  /** The tsconfig used, if any. */
  tsconfig?: string | undefined;
  /** How many components were checked. */
  components: number;
  /** With `pages`: how many pages were checked. */
  pages?: number | undefined;
  /**
   * With `pages`: how many pages weren't checked, as their scripts are JS
   * and the tsconfig has no `allowJs`, as a JS component isn't.
   */
  uncheckedJsPages?: number | undefined;
  /** With `pages`: the extensions they were found by, from the config. */
  pageExtensions?: string[] | undefined;
  /** Diagnostics left out by `only`. */
  skipped: number;
  /** Errors in generated code, which map to no source. */
  dropped: Diagnostic[];
  /** Components that failed to parse. */
  failed: { file: string; message: string }[];
  /**
   * The checker that ran. Unset when only the compiler's diagnostics were
   * asked for and no checker is installed.
   */
  checker?: Checker | undefined;
  /** The checker's version, when its package says. */
  checkerVersion?: string | undefined;
  /** Milliseconds spent emitting, type-checking and compiling. */
  timings: { emit: number; check: number; compile: number };
}

/** A warning or error the Svelte compiler reports for a component. */
export interface CompilerDiagnostic {
  severity: "error" | "warning";
  code: string;
  message: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
}

/**
 * Diagnostics a project accepts for now, to report only new ones. Each is
 * known by its file, code, message and the text of its line, not the
 * line's number, so an edit above it doesn't make it new.
 */
export interface Baseline {
  version: 1;
  diagnostics: BaselineEntry[];
}

export interface BaselineEntry {
  /** Relative to the workspace, `/`-separated. */
  file: string;
  code: string;
  message: string;
  /** The text of the diagnostic's line, trimmed. */
  line: string;
  /** How many such diagnostics there are. */
  count: number;
}

/** What a baseline leaves of a run's diagnostics. */
export interface BaselineResult {
  /** The diagnostics the baseline doesn't have. */
  diagnostics: Diagnostic[];
  /** How many it has, and were left out. */
  known: number;
  /** How many it has that the run no longer reports. */
  fixed: number;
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
export declare function typecheck(
  options?: TypecheckOptions,
): Promise<TypecheckResult>;

/**
 * Checks, then checks again whenever a component, TS or JS file, or a
 * config under the workspace changes, as svelte-check `--watch` does. Runs
 * are incremental. Returns a function that stops watching.
 */
export declare function watch(
  options: TypecheckOptions,
  onResult: (result: TypecheckResult | Error) => void,
): () => void;

/**
 * What `svelte/compiler` reports for a component (a11y, unused CSS,
 * invalid markup), without generating code. `<!-- svelte-ignore -->`
 * applies, as in a build. A compile error comes back as one `error`.
 */
export declare function compilerDiagnostics(
  source: string,
  filename: string,
  options?: { cwd?: string; svelte?: string },
): CompilerDiagnostic[];

/** A baseline of a run's diagnostics, sorted so it diffs well. */
export declare function createBaseline(
  diagnostics: Diagnostic[],
  workspace: string,
): Baseline;

/** A run's diagnostics less the baseline's: what's new since it. */
export declare function applyBaseline(
  diagnostics: Diagnostic[],
  baseline: Baseline,
  workspace: string,
): BaselineResult;

/**
 * What a caller does about an error: `usage`, svelte-typecheck was called
 * wrong; `config`, the tsconfig named isn't there; `checker`, install the
 * type checker, or read why it failed; `git`, git can't list the changed
 * files; `other`, a svelte-typecheck bug, to report.
 */
export type SvelteTypecheckErrorKind =
  "usage" | "config" | "checker" | "git" | "other";

/**
 * Which failure it is, stable across releases: a code is never reused for
 * another meaning.
 */
export type SvelteTypecheckErrorCode =
  /** `tsconfig` names a file that isn't there. */
  | "TC_TSCONFIG_NOT_FOUND"
  /** An `ignore` pattern with a `*` other than `**` at its start or end. */
  | "TC_INVALID_IGNORE"
  /** A checker argument that would break the run, as `--watch`. */
  | "TC_BLOCKED_CHECKER_ARG"
  /** No type checker installed, or not the one `checker` names. */
  | "TC_NO_CHECKER"
  /** The checker exited with an error and reported none: its output says why. */
  | "TC_CHECKER_FAILED"
  /** The code generated from a component doesn't parse: a bug. */
  | "TC_EMIT_INVALID"
  /** git failed listing the changed files; the message carries its words. */
  | "TC_GIT_FAILED";

/**
 * An error svelte-typecheck names: its `code` says which failure, its
 * `kind` what to do.
 */
export declare class SvelteTypecheckError extends Error {
  readonly code: SvelteTypecheckErrorCode;
  readonly kind: SvelteTypecheckErrorKind;
  constructor(
    code: SvelteTypecheckErrorCode,
    message: string,
    options?: ErrorOptions,
  );
}
