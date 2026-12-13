import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { Worker } from "node:worker_threads";

import { lexComponent } from "svelte-ast/lexer";

import { mapLimit } from "./bounded.ts";
import {
  configNeedsChdir,
  type Preprocessor,
  type SvelteConfig,
  svelteConfigOf,
} from "./config.ts";
import { limited } from "./limit.ts";
import { createLocator } from "./output.ts";
import { originalPosition } from "./sourcemap.ts";
import { blankTypes } from "./strip.ts";
import type { CompilerDiagnostic } from "./types.ts";
import { field, messageOf, ownWrite, positionOf, stringOf } from "./unknown.ts";

interface Warning {
  code: string;
  message: string;
  start?: { line: number; column: number };
  end?: { line: number; column: number };
}
// Read field by field, since the compiler throws more than one shape.
function warningOf(error: unknown): Warning {
  const start = positionOf(field(error, "start"));
  const end = positionOf(field(error, "end"));
  return {
    code: stringOf(error, "code") ?? "compile_error",
    message: messageOf(error),
    ...(start && { start }),
    ...(end && { end }),
  };
}

interface Compiler {
  compile(
    source: string,
    options: { filename: string; generate: false; dev?: boolean },
  ): { warnings: Warning[] };
  /** Svelte 5's, for `.svelte.js` and `.svelte.ts` modules. */
  compileModule?(
    source: string,
    options: { filename: string; generate: false; dev?: boolean },
  ): { warnings: Warning[] };
  /** Svelte 4's, for svelte2tsx's markup parse. */
  parse(source: string): unknown;
  preprocess(
    source: string,
    preprocessors: Preprocessor | Preprocessor[],
    options: { filename: string },
  ): Promise<{
    code: string;
    map?: string | { mappings: string } | null;
    dependencies?: string[];
  }>;
}

// The project's own Svelte, from `cwd`, unless `svelte` names one.
export function svelteDirOf(cwd: string, svelte?: string): string {
  return svelte
    ? resolve(cwd, svelte)
    : dirname(
        createRequire(join(cwd, "package.json")).resolve("svelte/package.json"),
      );
}

const compilers = new Map<string, Compiler>();

// compat: through `require`, which every Svelte from 3 up exports, so a
// project's own version reports its own warnings.
function compilerOf(svelteDir: string): Compiler {
  let compiler = compilers.get(svelteDir);
  if (!compiler) {
    compiler = createRequire(join(svelteDir, "package.json"))(
      "svelte/compiler",
    ) as Compiler;
    compilers.set(svelteDir, compiler);
  }
  return compiler;
}

function diagnosticsOf(
  compiler: Compiler,
  source: string,
  filename: string,
  compilerOptions: Record<string, unknown> = {},
): CompilerDiagnostic[] {
  try {
    const { warnings } = compiler.compile(source, {
      ...compilerOptions,
      filename,
      generate: false,
    });
    return warnings.map((w) => ({
      severity: "warning",
      code: w.code,
      message: w.message,
      ...positionsOf(w),
    }));
  } catch (error) {
    const e = warningOf(error);
    return [
      {
        severity: "error",
        code: e.code ?? "compile_error",
        message: e.message,
        ...positionsOf(e),
      },
    ];
  }
}

export const isSvelteModule = (path: string): boolean =>
  /\.svelte\.[jt]s$/.test(path);

// As a build would report them. A `.svelte.ts` module's types are
// blanked first, as Svelte parses only JavaScript. Nothing before Svelte
// 5, which has no modules, or for TypeScript that isn't only types, as an
// `enum` is.
function moduleDiagnostics(
  source: string,
  filename: string,
  svelteDir: string,
): CompilerDiagnostic[] {
  const compiler = compilerOf(svelteDir);
  if (!compiler.compileModule) return [];
  const code = filename.endsWith(".ts") ? blankTypes(source) : source;
  if (code === undefined) return [];
  try {
    const { warnings } = compiler.compileModule(code, {
      filename,
      generate: false,
      dev: true,
    });
    return warnings.map((w) => ({
      severity: "warning",
      code: w.code,
      message: w.message,
      ...positionsOf(w),
    }));
  } catch (error) {
    const e = warningOf(error);
    return [
      {
        severity: "error",
        code: e.code ?? "compile_error",
        message: e.message,
        ...positionsOf(e),
      },
    ];
  }
}

// A page's markup preprocessors alone, which make it a component: its
// script and style ones would turn its TypeScript into JavaScript, as
// svelte-check never runs them on a component's types either.
export async function preprocessMarkup(
  source: string,
  filename: string,
  svelteDir: string,
  preprocess: Preprocessor[],
): Promise<{ code: string; mappings?: string; dependencies: string[] }> {
  const markups = preprocess.flatMap((p) =>
    typeof p.markup === "function" ? [{ name: p.name, markup: p.markup }] : [],
  );
  if (markups.length === 0) return { code: source, dependencies: [] };
  const processed = await compilerOf(svelteDir).preprocess(source, markups, {
    filename,
  });
  const map: unknown =
    typeof processed.map === "string"
      ? JSON.parse(processed.map)
      : processed.map;
  const mappings = stringOf(map, "mappings");
  return {
    code: processed.code,
    ...(mappings ? { mappings } : {}),
    dependencies: processed.dependencies ?? [],
  };
}

// compat: Svelte's line is 1-based and its column 0-based, so the
// column gets 1.
function positionsOf(w: Warning) {
  const line = w.start?.line ?? 1;
  const column = (w.start?.column ?? 0) + 1;
  return {
    line,
    column,
    endLine: w.end?.line ?? line,
    endColumn: w.end ? w.end.column + 1 : column,
  };
}

/**
 * What `svelte/compiler` reports for a component (a11y, unused CSS,
 * invalid markup), without generating code. `<!-- svelte-ignore -->`
 * applies, as in a build. A compile error comes back as one `error`.
 */
export function compilerDiagnostics(
  source: string,
  filename: string,
  options: { cwd?: string; svelte?: string } = {},
): CompilerDiagnostic[] {
  const compiler = compilerOf(
    svelteDirOf(resolve(options.cwd ?? process.cwd()), options.svelte),
  );
  return diagnosticsOf(compiler, source, filename);
}

// compat: after svelte.config's preprocessors, with each position mapped
// back to the source, as svelte-check does.
async function preprocessedDiagnostics(
  source: string,
  filename: string,
  svelteDir: string,
  config: SvelteConfig,
  /** Whether the config has preprocessors, when they're left out of `config`. */
  preprocessed = Boolean(config.preprocess),
  /** Whether no config loaded, when `config` is only its compiler options. */
  unconfigured = config.found === false,
): Promise<CompilerDiagnostic[]> {
  const compiler = compilerOf(svelteDir);
  const { preprocess, compilerOptions } = config;
  let diagnostics: CompilerDiagnostic[];
  const processed = preprocess
    ? await compiler.preprocess(source, preprocess, { filename })
    : undefined;
  if (!processed || processed.code === source) {
    // With no config, svelte-check strips a TS script's types, so Svelte
    // 3 and 4, which read only JavaScript, compile the whole component.
    // Svelte 5 reads TypeScript itself.
    const code =
      unconfigured && !compiler.compileModule ? blankScripts(source) : source;
    // svelte-check transpiles TypeScript blanking can't remove, such as an
    // `enum`, and compiles it. The compiler can't read it here, so it
    // reports nothing, rather than a false error.
    if (code === undefined) return [];
    diagnostics = diagnosticsOf(compiler, code, filename, compilerOptions);
  } else {
    const map =
      typeof processed.map === "string"
        ? { mappings: stringOf(JSON.parse(processed.map), "mappings") ?? "" }
        : (processed.map ?? undefined);
    const toOriginal = originalPosition(map);
    diagnostics = diagnosticsOf(
      compiler,
      processed.code,
      filename,
      compilerOptions,
    ).map((d) => {
      const start = toOriginal(d.line, d.column);
      const end = toOriginal(d.endLine ?? d.line, d.endColumn ?? d.column);
      return { ...d, ...start, endLine: end.line, endColumn: end.column };
    });
  }
  return asSvelteCheck(diagnostics, source, preprocessed);
}

// Blanked, not stripped, so every position stays the source's; undefined
// for TypeScript with a runtime meaning, such as an `enum`.
function blankScripts(source: string): string | undefined {
  const lexed = lexComponent(source);
  let out = source;
  for (const script of [lexed.instance, lexed.module]) {
    if (!script) continue;
    const lang = script.attributes.find((a) => a.name === "lang")?.value;
    if (lang !== "ts" && lang !== "typescript") continue;
    const { start, end } = script.content;
    const blanked = blankTypes(source.slice(start, end));
    if (blanked === undefined) return;
    out = out.slice(0, start) + blanked + out.slice(end);
  }
  return out;
}

// compat: svelte2tsx's script and style tags; one inside a comment stays
// as it is, as there.
const VERBATIM =
  /(<!--[^]*?-->)|(<(script|style)((?:\s+[^=>'"/\s]+=(?:"[^"]*"|'[^']*'|[^>\s]+)|\s+[^=>'"/\s]+)*\s*)>)([\S\s]*?)<\/\3>/g;

// compat: throws as svelte2tsx's parse for svelte-check does: each script
// and style blanked, so TypeScript in the markup (`{x as number}`) or
// Svelte 5 syntax (`{#snippet}`) is an error, as in Svelte 4's build.
export function parseAsLegacy(source: string, svelteDir: string): void {
  const blanked = source.replace(
    VERBATIM,
    (
      match,
      comment: string | undefined,
      open: string,
      _tag,
      _attrs,
      body: string,
    ) =>
      comment
        ? match
        : open +
          body
            .replace(/[^\n]/g, " ")
            .replace(/[^\n][^\n][^\n][^\n]\n/g, "/**/\n") +
          match.slice(open.length + body.length),
  );
  compilerOf(svelteDir).parse(blanked);
}

/**
 * What a later run needs to know of a config to compile a component
 * without loading it: its preprocessors, by name and the tags they read,
 * and its compiler options.
 */
export interface ConfigShape {
  preprocess: { name: string; hooks: Hook[] }[];
  preprocessed: boolean;
  unconfigured: boolean;
  compilerOptions: Record<string, unknown>;
}
type Hook = "markup" | "script" | "style";
const HOOKS: Hook[] = ["markup", "script", "style"];
// Preprocessors that never change code: SvelteKit's only warns.
const UNCHANGING = new Set(["sveltekit:warnings"]);

// Components preprocessed at once, since a preprocessor may start a
// transform for each (esbuild, Sass, PostCSS) and hold it in memory
// until it ends.
export const PREPROCESSING = 8;

// Anywhere in the markup, since Svelte's `preprocess` hands a hook each
// such tag, nested ones included.
const TAG: Record<Exclude<Hook, "markup">, RegExp> = {
  script: /<script[\s/>]/i,
  style: /<style[\s/>]/i,
};

// Only JSON, since the shape is kept for a later run: a function
// (`warningFilter`, `cssHash`) can't be.
function isJson(value: unknown): boolean {
  if (value === null || ["string", "number", "boolean"].includes(typeof value))
    return true;
  if (Array.isArray(value)) return value.every(isJson);
  return (
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.values(value).every((v) => v === undefined || isJson(v))
  );
}

function readersOf(preprocess: Preprocessor[] = []): ConfigShape["preprocess"] {
  return preprocess.map((p) => ({
    name: typeof p.name === "string" ? p.name : "",
    hooks: HOOKS.filter((hook) => typeof p[hook] === "function"),
  }));
}

function shapeOf(config: SvelteConfig): ConfigShape | undefined {
  if (!isJson(config.compilerOptions)) return;
  return {
    preprocess: readersOf(config.preprocess),
    preprocessed: Boolean(config.preprocess),
    unconfigured: config.found === false,
    compilerOptions: config.compilerOptions,
  };
}

// A markup hook gets all of the source, so only a script or style hook
// can pass over a component, one without its tag.
function untouched(
  source: string,
  readers: ConfigShape["preprocess"],
): boolean {
  return readers.every(
    (p) =>
      UNCHANGING.has(p.name) ||
      p.hooks.every((hook) => hook !== "markup" && !TAG[hook].test(source)),
  );
}

/** Components to compile, with what finds their compiler and config. */
export interface CompileRequest {
  svelteDir: string;
  configDir: string;
  configFile?: string | undefined;
  /** The config's shape, as the last run that loaded it found it. */
  shape?: ConfigShape | undefined;
  components: { source: string; filename: string }[];
}

export interface CompileResult {
  results: CompilerDiagnostic[][];
  /** The shape of the config this run loaded, or used without loading. */
  shape?: ConfigShape | undefined;
}

// The config loads once, and not at all when, by its shape, no
// preprocessor that can change code reads any component, since a Vite
// config can take half a second.
export async function compileAll(
  request: CompileRequest,
): Promise<CompileResult> {
  const { shape, svelteDir } = request;
  if (
    shape &&
    request.components.every((c) => untouched(c.source, shape.preprocess))
  ) {
    return {
      shape,
      results: await mapLimit(
        request.components,
        PREPROCESSING,
        ({ source, filename }) =>
          preprocessedDiagnostics(
            source,
            filename,
            svelteDir,
            { compilerOptions: shape.compilerOptions },
            shape.preprocessed,
            shape.unconfigured,
          ),
      ),
    };
  }
  const config = await svelteConfigOf(request.configDir, request.configFile);
  // A component no preprocessor can change compiles as it is: Svelte's
  // `preprocess` would hand none of it to a hook, and parse it for nothing.
  const readers = readersOf(config.preprocess);
  const unprocessed = {
    compilerOptions: config.compilerOptions,
    found: config.found,
  };
  return {
    shape: shapeOf(config),
    results: await mapLimit(
      request.components,
      PREPROCESSING,
      ({ source, filename }) =>
        untouched(source, readers)
          ? preprocessedDiagnostics(
              source,
              filename,
              svelteDir,
              unprocessed,
              Boolean(config.preprocess),
            )
          : preprocessedDiagnostics(source, filename, svelteDir, config),
    ),
  };
}

interface Pending {
  done: (result: unknown) => void;
  fail: (error: Error) => void;
  /** The job, run on this thread, when the worker can't run it. */
  here: () => Promise<unknown>;
}

// One worker for the process, kept for the next run (`--watch`'s) with
// its compiler and config loaded; unreferenced while idle, so it never
// keeps the process alive.
let worker: Worker | undefined;
const pending = new Map<number, Pending>();
// Only jobs a run waits for keep the worker referenced, so an idle one
// never holds the process open.
const waitedFor = new Set<number>();
let nextId = 0;

function startWorker(): Worker {
  // Beside this module, in the source and in the bundle; the built
  // name is a literal so the bundler finds the worker.
  const url = import.meta.url.endsWith(".ts")
    ? new URL("./compile-worker.ts", import.meta.url)
    : new URL("./compile-worker.js", import.meta.url);
  const started = new Worker(url);
  started.unref();
  started.on(
    "message",
    (reply: { id: number; result?: unknown; error?: string }) => {
      const job = pending.get(reply.id);
      if (!job) return;
      pending.delete(reply.id);
      waitedFor.delete(reply.id);
      if (waitedFor.size === 0) started.unref();
      if (reply.error === undefined) job.done(reply.result);
      else job.fail(new Error(reply.error));
    },
  );
  // A worker that can't start, or dies: what it had runs here instead.
  const fallBack = () => {
    if (worker !== started) return;
    worker = undefined;
    const jobs = [...pending.values()];
    pending.clear();
    waitedFor.clear();
    for (const job of jobs) job.here().then(job.done, job.fail);
  };
  started.on("error", fallBack);
  started.on("exit", fallBack);
  return started;
}

// The worker stays referenced for a job only once `wait` runs, so a job
// no run waits for never holds the process open.
function post<T>(message: object, here: () => Promise<T>) {
  const running = (worker ??= startWorker());
  const id = nextId++;
  const result = new Promise<T>((done, fail) => {
    // The worker's reply, or `here`'s result, is the job's own result.
    pending.set(id, { done: (r) => done(ownWrite<T>(r)), fail, here });
    running.postMessage({ id, ...message });
  });
  // Unhandled until waited for: a rejection is the run's then.
  result.catch(() => {});
  return {
    result,
    wait(): Promise<T> {
      if (pending.has(id)) {
        waitedFor.add(id);
        worker?.ref();
      }
      return result;
    },
  };
}

// On a worker thread, so the compiler's pass runs while this one
// generates code and the checker checks it; `undefined` when loading the
// config needs `process.chdir`, which a worker can't do, or there's
// no worker.
export function compileOffThread(
  request: CompileRequest,
): Promise<CompileResult> | undefined {
  if (configNeedsChdir(request.configDir, request.configFile)) return;
  try {
    return post({ request }, () => compileAll(request)).wait();
  } catch {
    return;
  }
}

/** Svelte modules to compile with the project's compiler. */
export interface CompileModulesRequest {
  svelteDir: string;
  modules: { source: string; filename: string }[];
}

export function compileModules({
  svelteDir,
  modules,
}: CompileModulesRequest): CompilerDiagnostic[][] {
  return modules.map(({ source, filename }) =>
    moduleDiagnostics(source, filename, svelteDir),
  );
}

// On the worker, while the checker runs, so this thread doesn't load the
// compiler; here when there's no worker.
export function compileModulesOffThread(
  request: CompileModulesRequest,
): Promise<CompilerDiagnostic[][]> {
  const here = async () => compileModules(request);
  try {
    return post({ modules: request }, here).wait();
  } catch {
    return here();
  }
}

/** What finds a project's compiler and config, and the files to compile. */
export interface CompileFilesRequest extends Omit<
  CompileRequest,
  "components" | "shape"
> {
  files: { path: string; filename: string }[];
}

interface CompileFilesResult extends CompileResult {
  /** `compileKey` of each file, as it was read and compiled. */
  keys: string[];
}

export const compileKey = (filename: string, source: string): string =>
  createHash("sha1").update(`${filename}\0${source}`).digest("hex");

export async function compileFiles(
  request: CompileFilesRequest,
): Promise<CompileFilesResult> {
  const { files, ...source } = request;
  // eslint-disable-next-line no-restricted-syntax -- each read waits for `limited`, a few files at a time
  const components = await Promise.all(
    files.map(async ({ path, filename }) => ({
      source: await limited(() => readFile(path, "utf-8")),
      filename,
    })),
  );
  return {
    ...(await compileAll({ ...source, components })),
    keys: components.map((c) => compileKey(c.filename, c.source)),
  };
}

// On the worker, for a run that compiles every component: it starts as
// soon as the components are found, while this thread reads them,
// generates code and starts the checker. The worker is referenced for it
// only once the run waits for it, so a run that ends first doesn't wait.
// `undefined` as for `compileOffThread`.
export function compileFilesOffThread(request: CompileFilesRequest):
  | {
      wait: () => Promise<CompileFilesResult>;
      /** When it started, for the run's timings. */
      at: number;
    }
  | undefined {
  if (configNeedsChdir(request.configDir, request.configFile)) return;
  const at = performance.now();
  try {
    return { ...post({ files: request }, () => compileFiles(request)), at };
  } catch {
    return;
  }
}

// `early` compiled each component as the worker read it, so one edited
// since, whose key in `keys` isn't the worker's, compiles again as the run
// read it. Both lists are by component.
export async function withEdits(
  early: CompileFilesResult,
  keys: string[],
  compileAgain: (edited: number[]) => Promise<CompilerDiagnostic[][]>,
): Promise<CompileResult> {
  const edited = keys.flatMap((key, i) => (early.keys[i] === key ? [] : [i]));
  if (edited.length === 0) return early;
  const again = await compileAgain(edited);
  const results = [...early.results];
  for (const [n, i] of edited.entries()) results[i] = again[n] ?? [];
  return { ...early, results };
}

const TEXT_TYPE = /^text\//;
const EXPORTED_TYPE = (name: string) =>
  new RegExp(`\\bexport\\s+?(enum|namespace)\\s+?${name}\\b`);

// compat: what svelte-check does with the compiler's diagnostics. Without
// preprocessors, a `lang` it can't compile (`lang="scss"`, a non-TS
// script) makes a parse error and that section's warnings false
// positives; a parse error in a script or style gets a hint
// about preprocessors.
function asSvelteCheck(
  diagnostics: CompilerDiagnostic[],
  source: string,
  preprocessed: boolean,
): CompilerDiagnostic[] {
  const lexed = lexComponent(source);
  const script = lexed.instance ?? lexed.module;
  const langOf = (
    attributes: { name: string; value: string | true }[] = [],
  ) => {
    const lang =
      attributes.find((a) => a.name === "lang") ??
      attributes.find((a) => a.name === "type");
    return typeof lang?.value === "string"
      ? lang.value.replace(TEXT_TYPE, "")
      : "";
  };
  const scriptLang = langOf(script?.attributes);
  const styleLang = langOf(lexed.css?.attributes);
  const ignoreScript =
    !preprocessed && scriptLang !== "" && scriptLang !== "ts";
  const ignoreStyle = !preprocessed && styleLang !== "";
  const offsetOf = createLocator(source).offset;
  const inside = (
    d: CompilerDiagnostic,
    tag?: { content: { start: number; end: number } } | null,
  ) => {
    if (!tag) return false;
    const at = offsetOf(d.line, d.column);
    return tag.content.start <= at && at <= tag.content.end;
  };
  const kept: CompilerDiagnostic[] = [];
  for (const d of diagnostics) {
    if (d.severity === "error") {
      if (d.message.includes("expected")) {
        if (!preprocessed && (scriptLang || styleLang)) continue;
        const inScript = inside(d, script);
        if (inScript || inside(d, lexed.css))
          d.message +=
            "\n\nIf you expect this syntax to work, here are some suggestions: " +
            (inScript
              ? '\nIf you use typescript with `svelte-preprocess`, did you add `lang="ts"` to your `script` tag? '
              : '\nIf you use less/SCSS with `svelte-preprocess`, did you add `lang="scss"`/`lang="less"` to your `style` tag? If you use SCSS, it may be necessary to add the path to your NODE runtime to the setting `svelte.language-server.runtime`, or use `sass` instead of `node-sass`. ') +
            "\nDid you setup a `svelte.config.js` or `vite.config.js`? \nSee https://github.com/sveltejs/language-tools/tree/master/docs#using-with-preprocessors for more info.";
      }
      kept.push(d);
      continue;
    }
    if (ignoreScript && !d.code.startsWith("a11y")) continue;
    if (
      ignoreStyle &&
      (d.code === "css_unused_selector" || d.code === "css-unused-selector")
    )
      continue;
    if (d.code === "export_let_unused" || d.code === "unused-export-let") {
      const name = d.message.slice(
        d.message.indexOf("'") + 1,
        d.message.lastIndexOf("'"),
      );
      if (EXPORTED_TYPE(name).test(source)) continue;
    }
    kept.push(d);
  }
  return kept;
}
