// A run, past its flags: the check, or the watch, and its report. It
// loads the checker, and each opt-in flag's module, only once the flags
// are known to be right, so a usage error loads none of them.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { CHECKERS } from "./checker.ts";
import {
  colors,
  OUTPUT_FORMATS,
  type OutputFormat,
  summarize,
  writer,
} from "./format.ts";
import type * as Live from "./live.ts";
import type { Look } from "./live.ts";
import {
  type Flags,
  front,
  parse,
  processEnv,
  UsageError,
  usageError,
} from "./main.ts";
import {
  agentVariableOf,
  createPaint,
  isAgent,
  PLAIN,
  plural,
  SEPARATOR,
  wantsColor,
} from "./terminal.ts";
import type {
  Baseline,
  Checker,
  DiagnosticSource,
  TypecheckOptions,
  TypecheckResult,
} from "./types.ts";
import { errorOf } from "./unknown.ts";

type Values = Flags["values"];

// The CLI, run here, as a daemon runs each of its clients' runs: it
// needs one function from the arguments to the exit code.
export async function main(argv: string[]): Promise<number> {
  const flags = await front(argv);
  return typeof flags === "number" ? flags : run(flags);
}

// Its own exit 2 on a usage error, since a daemon's client runs it here
// when the daemon can't.
export async function run({ values, rest }: Flags): Promise<0 | 1 | 2> {
  try {
    return await check(values, rest);
  } catch (error) {
    return usageError(error);
  }
}

async function check(values: Values, rest: string[]): Promise<0 | 1> {
  const options = optionsOf(values, rest);
  const baselinePath = values.baseline && resolve(values.baseline);
  if (values["update-baseline"] && !baselinePath)
    throw new UsageError("--update-baseline needs --baseline <file>");
  const strict = values["strict-baseline"];
  if (strict && !baselinePath)
    throw new UsageError("--strict-baseline needs --baseline <file>");
  // A baseline of some files' diagnostics would drop the rest's, and the
  // rest would look fixed.
  for (const flag of ["update-baseline", "strict-baseline"] as const)
    if (values[flag] && (values.changed || values.since))
      throw new UsageError(`--${flag} takes every file's: drop --changed`);
  const baselines = baselinePath ? await import("./baseline.ts") : undefined;
  let baseline: Baseline | undefined;
  if (baselinePath && !values["update-baseline"]) {
    let text: string;
    try {
      text = readFileSync(baselinePath, "utf-8");
    } catch {
      throw new UsageError(
        `no baseline at ${baselinePath}: write one with --update-baseline`,
      );
    }
    try {
      // eslint-disable-next-line typescript/consistent-type-assertions -- a baseline is this tool's own output, from --update-baseline
      baseline = JSON.parse(text) as Baseline;
    } catch (error) {
      throw new UsageError(
        `the baseline at ${baselinePath} isn't valid JSON: ${errorOf(error).message}`,
      );
    }
  }
  const env = processEnv();
  const { format, agentVariable } = formatOf(values.output, env);
  if (agentVariable) {
    process.stderr.write(
      `svelte-typecheck: ${agentVariable} is set, so --output agent; pass --output or set SVELTE_TYPECHECK_OUTPUT for another.\n`,
    );
  }
  const out = writer(
    format,
    (text) => process.stdout.write(text),
    colors(colorFlag(values.color, values["no-color"])),
  );
  if (values.changed || values.since) {
    const { changedFiles } = await import("./git.ts");
    try {
      options.only = changedFiles(process.cwd(), values.since);
    } catch (error) {
      out.failure(errorOf(error));
      return 1;
    }
  }
  const errorsOnly = values.threshold === "error";
  const failOnWarnings = values["fail-on-warnings"];
  const { EmitError, typecheck } = await import("./check.ts");

  // Kept so the line Ctrl-C leaves in --watch says what the last run
  // found, since its report is already on screen.
  const last: { run?: LastRun } = {};
  // Prints a run as svelte-check does and returns its exit code: a
  // function, since --watch prints each of its runs.
  const report = (result: TypecheckResult | Error, watching: boolean) => {
    if (result instanceof Error) {
      last.run = "failed";
      out.failure(
        result instanceof EmitError
          ? new Error(
              `${result.message}\nThis is a svelte-typecheck bug; please report it.`,
            )
          : result,
      );
      return 1;
    }
    if (baselines && baselinePath && values["update-baseline"]) {
      const written = baselines.createBaseline(
        result.diagnostics,
        result.workspace,
      );
      writeFileSync(baselinePath, `${JSON.stringify(written, null, 2)}\n`);
      out.note(
        `Wrote ${result.diagnostics.length} diagnostics to ${baselinePath}`,
      );
      return 0;
    }
    const known =
      baselines && baseline
        ? baselines.applyBaseline(
            result.diagnostics,
            baseline,
            result.workspace,
          )
        : undefined;
    const shown = known ? known.diagnostics : result.diagnostics;
    out.start(result.workspace, watching && !values.preserveWatchOutput);
    // The threshold hides warnings, which still count, as in svelte-check.
    for (const d of shown)
      if (!errorsOnly || d.severity === "error")
        out.diagnostic(d, result.workspace);
    for (const f of result.failed)
      out.failure(new Error(`${f.file}: failed to parse: ${f.message}`));
    if (result.pageExtensions?.length === 0)
      out.notice(
        "No pages: the Svelte config lists no extensions besides .svelte",
      );
    const unchecked = result.uncheckedJsPages ?? 0;
    if (unchecked > 0)
      out.notice(
        unchecked === 1
          ? "1 page not checked: its script is JS and the tsconfig has no allowJs"
          : `${unchecked} pages not checked: their scripts are JS and the tsconfig has no allowJs`,
      );
    const summary = summarize(shown, result.components, result.pages);
    last.run = summary;
    if (known?.known)
      out.note(`${known.known} more in the baseline, not shown`);
    if (known?.fixed)
      out.note(
        `${known.fixed} in the baseline are fixed: --update-baseline drops them`,
      );
    if (result.skipped > 0)
      out.note(
        `${result.skipped} more in files the changes don't reach, not shown`,
      );
    out.completion(summary, watching);
    return summary.errors > 0 ||
      result.failed.length > 0 ||
      (failOnWarnings && summary.warnings > 0) ||
      (strict && (known?.fixed ?? 0) > 0)
      ? 1
      : 0;
  };

  if (values.watch) {
    const [{ watch }, live] = await Promise.all([
      import("./watch.ts"),
      import("./live.ts"),
    ]);
    const stop = watch(options, (result) => report(result, true));
    stopOnInterrupt(
      live,
      () => {
        stop();
        return last.run;
      },
      colorFlag(values.color, values["no-color"]),
      env,
    );
    return new Promise(() => {});
  }
  try {
    return report(await typecheck(options), false);
  } catch (error) {
    return report(errorOf(error), false);
  }
}

// `failed` when the last run couldn't check, since it has no counts.
type LastRun = ReturnType<typeof summarize> | "failed";

// Ctrl-C in --watch: the last run's result is already on screen, so it
// stops the watch, prints one line, what that run found, in place of the
// `^C`, and exits 130.
function stopOnInterrupt(
  live: typeof Live,
  stop: () => LastRun | undefined,
  forced: boolean | undefined,
  env: Record<string, string | undefined>,
) {
  const { ASCII_GLYPHS, UNICODE_GLYPHS, handleInterrupt } = live;
  const { stderr } = process;
  const agent = isAgent(env);
  const terminal = stderr.isTTY === true;
  const erases = live.wantsRedraw(terminal, env, agent);
  const look: Look = {
    paint: wantsColor(forced, terminal, env, agent) ? createPaint() : PLAIN,
    glyphs: live.wantsAscii(env) ? ASCII_GLYPHS : UNICODE_GLYPHS,
    columns: stderr.columns || 80,
  };
  handleInterrupt({
    process,
    write: (text) => stderr.write(text),
    terminal: erases,
    // Without the erase, the line needs its own start, since the
    // terminal's ^C echo ends the line before.
    echo: erases ? "erase" : terminal ? "newline" : "keep",
    onStop: () => {
      stderr.write(`${stopLine(look, stop())}\n`);
    },
  });
}

function stopLine(look: Look, run: LastRun | undefined): string {
  const { paint, glyphs } = look;
  const line = (mark: string, detail: string) =>
    `${mark} Stopped watching${paint.dim(`${SEPARATOR}${detail}`)}`;
  if (run === undefined)
    return line(paint.dim(glyphs.skipped), "the first check hadn't finished");
  if (run === "failed")
    return line(paint.bad(glyphs.failed), "the last check failed");
  const { errors, warnings, files, filesWithProblems } = run;
  if (errors + warnings === 0)
    return line(
      paint.good(glyphs.done),
      `no errors or warnings in ${plural(files, "component")}`,
    );
  const found = [
    ...(errors > 0 ? [plural(errors, "error")] : []),
    ...(warnings > 0 ? [plural(warnings, "warning")] : []),
  ].join(" and ");
  const mark =
    errors > 0 ? paint.bad(glyphs.failed) : paint.warn(glyphs.failed);
  return line(mark, `${found} in ${plural(filesWithProblems, "file")}`);
}

const SOURCES: readonly DiagnosticSource[] = ["js", "svelte", "css"];

// Checked here, so a misspelled flag fails at once instead of finding no
// checker, or no diagnostics, later.
function checkerOf(name: string | undefined): Checker | undefined {
  if (name === undefined) return undefined;
  const checker = CHECKERS.find((c) => c === name);
  if (!checker)
    throw new UsageError(`--checker takes ${CHECKERS.join(", ")}, not ${name}`);
  return checker;
}

function sourceOf(name: string): DiagnosticSource {
  const source = SOURCES.find((s) => s === name);
  if (!source)
    throw new UsageError(
      `--diagnostic-sources takes ${SOURCES.join(", ")}, not ${name}`,
    );
  return source;
}

// The flags as `typecheck` takes them, apart from the run so the parity
// eval's `cliOptions` checks with the options the CLI would.
function optionsOf(values: Values, rest: string[]): TypecheckOptions {
  return {
    workspace: values.workspace ?? ".",
    tsconfig: values["no-tsconfig"] ? false : values.tsconfig,
    ignore: values.ignore?.split(","),
    config: values.config,
    checker: checkerOf(
      values.checker ??
        (values.tsgo || values["tsgo-experimental-api"] ? "tsgo" : undefined),
    ),
    checkerArgs: rest.length > 0 ? rest : undefined,
    components: values.components,
    outDir: values["out-dir"],
    declarations: !values["no-declarations"],
    svelte: values.svelte,
    diagnosticSources: values["diagnostic-sources"]
      ?.split(",")
      .map((source) => sourceOf(source.trim())),
    compilerWarnings: parseCompilerWarnings(values["compiler-warnings"]),
    // On unless `--no-incremental`; `--incremental` is svelte-check's flag.
    incremental: !values["no-incremental"],
    // Left out unless given, so a run without it is keyed as before.
    ...(values.pages ? { pages: true } : {}),
  };
}

// The options the CLI runs with for `argv`, so the parity eval runs the
// same check.
export function cliOptions(argv: string[]): TypecheckOptions {
  const { values, rest } = parse(argv);
  return optionsOf(values, rest);
}

// svelte-check's default, human-verbose, unless an `AGENT_ENV` variable
// is set to a value other than empty or `0`, as `bun check` reads its
// own: then agent.
function formatOf(
  output: string | undefined,
  env: Record<string, string | undefined>,
): {
  format: OutputFormat;
  agentVariable?: string;
} {
  const given = output ?? env.SVELTE_TYPECHECK_OUTPUT;
  const format = OUTPUT_FORMATS.find((f) => f === given);
  if (format) return { format };
  const agentVariable = agentVariableOf(env);
  return agentVariable
    ? { format: "agent", agentVariable }
    : { format: "human-verbose" };
}

// `a11y_missing_attribute:ignore,css_unused_selector:error`, as
// svelte-check takes it, so a list written for it works unchanged.
function parseCompilerWarnings(
  list: string | undefined,
): Record<string, "ignore" | "error"> | undefined {
  if (!list) return;
  const levels: Record<string, "ignore" | "error"> = {};
  for (const entry of list.split(",")) {
    const [code, level] = entry.trim().split(":");
    if (code && (level === "ignore" || level === "error")) levels[code] = level;
  }
  return levels;
}

function colorFlag(on: boolean, off: boolean): boolean | undefined {
  if (on) return true;
  if (off) return false;
  return;
}
