// The CLI's front: its flags, help and version, and whether a run goes
// to a daemon. It imports no other module: --version and a usage error
// load only this file and cli.ts, and --help terminal.ts to fit the
// help to it.
import { parseArgs } from "node:util";

const HELP = `Usage: svelte-typecheck [options] [-- checker args]

Type-checks Svelte components, as svelte-check does.

svelte-check's options:
  --workspace <dir>         Project folder (default: the current one)
  --output <format>         human, human-verbose, machine, machine-verbose,
                            agent or github, for GitHub Actions annotations
                            (default: human-verbose, or agent when
                            AGENT, AI_AGENT, CLAUDECODE, CODEX_CI or
                            CODEX_THREAD_ID is set, and not to 0, which it
                            says on stderr; SVELTE_TYPECHECK_OUTPUT sets
                            another)
  --tsconfig <path>         tsconfig or jsconfig, relative to the workspace;
                            its TS and JS files' errors are reported too
                            (default: the nearest from the workspace up)
  --no-tsconfig             Check every component under the workspace, and
                            no TS or JS files
  --ignore <list>           With --no-tsconfig: paths to skip, relative to
                            the workspace, comma-separated
  --config <path>           vite.config, svelte.config or a module exporting a
                            Svelte plugin, to read preprocessors, extensions
                            and compilerOptions from (default: the nearest)
  --diagnostic-sources <list>
                            js, svelte and css, comma-separated (default: all;
                            css reports nothing)
  --threshold <level>       error reports errors only (default: warning)
  --compiler-warnings <list>
                            code:ignore or code:error, comma-separated
  --fail-on-warnings        Exit 1 on a warning too
  --color, --no-color       Force color on or off
  --watch                   Check again when a file changes
  --preserveWatchOutput     Don't clear the screen between watch runs
  --incremental             Keep generated code between runs, and let the
                            checker reuse its last run (the default)
  --no-incremental          Start from nothing each run
  --tsgo                    Check with tsgo (same as --checker tsgo)
  -h, --help                Show this help
  -v, --version             Show the version

svelte-typecheck's own:
  --checker <name>          tsc, tsgo, tsrs or bun (default: the project's
                            TypeScript, then the first installed)
  --components <glob>       Components to check, relative to the workspace,
                            instead of the tsconfig's; repeatable
  --out-dir <dir>           Where to write the generated code (default:
                            node_modules/.cache/svelte-typecheck/<workspace>)
  --no-declarations         Resolve component imports to their own
                            .svelte.d.ts
  --svelte <dir>            Svelte package to check against
  --pages                   Also check pages: files in the extensions the
                            Svelte config lists besides .svelte, such as
                            .md, after its markup preprocessors
  --changed                 Report only files changed from HEAD (and
                            untracked), and the files that import them
  --since <ref>             As --changed, from where the branch left <ref>
  --baseline <file>         Report only diagnostics the baseline doesn't have
  --update-baseline         Write the run's diagnostics to the baseline
  --strict-baseline         Exit 1 when the baseline has fixed diagnostics,
                            so it only goes down
  --daemon                  Run on a process kept alive for this folder,
                            started if none runs (SVELTE_TYPECHECK_DAEMON=1
                            for every run; not on CI or with --watch)
  --no-daemon               Run here, whatever SVELTE_TYPECHECK_DAEMON says
  -- <args>                 Pass the rest to the checker, after its own:
                            -- --fast for tsrs's fast mode, or
                            -- --checkers 8 for tsgo's or tsrs's threads

The daemon:
  svelte-typecheck start    Start it for this folder
  svelte-typecheck stop     Stop it
  svelte-typecheck status   Show whether it runs, and its log

Exits 1 on an error, or a warning with --fail-on-warnings, and 2 when
called wrong: an unknown option, or a missing or bad value.`;

/** Turns `--daemon` on for every run, as the flag does. */
export const DAEMON_ENV = "SVELTE_TYPECHECK_DAEMON";
/** A daemon's own argument, before its socket. */
export const SERVE = "--serve-daemon";

const truthy = (value: string | undefined) =>
  value !== undefined && value !== "" && value !== "0" && value !== "false";

/**
 * Whether a run goes to a daemon: `--daemon` or `SVELTE_TYPECHECK_DAEMON`,
 * but not with `--no-daemon`, `--watch` (a process kept alive already) or
 * on CI, where a machine runs once and a daemon would only linger. Never
 * for a daemon itself, which would start another, and that one another.
 */
export function wantsDaemon(
  argv: string[],
  env: NodeJS.ProcessEnv = processEnv(),
): boolean {
  if (argv[0] === SERVE) return false;
  const own = ownArguments(argv);
  if (own.includes("--no-daemon") || own.includes("--watch")) return false;
  if (truthy(env.CI)) return false;
  return own.includes("--daemon") || truthy(env[DAEMON_ENV]);
}

/** svelte-typecheck's arguments: those before `--`, the checker's after. */
const ownArguments = (argv: string[]) => {
  const end = argv.indexOf("--");
  return end === -1 ? argv : argv.slice(0, end);
};

/** The arguments without the daemon's own flags, as the run takes them. */
export const runArguments = (argv: string[]): string[] => {
  const own = ownArguments(argv);
  return [
    ...own.filter((arg) => arg !== "--daemon" && arg !== "--no-daemon"),
    ...argv.slice(own.length),
  ];
};

/** A run's flags, and the checker's arguments after `--`. */
export interface Flags {
  values: Values;
  rest: string[];
}
type Values = ReturnType<
  typeof parseArgs<{ options: typeof OPTIONS }>
>["values"];

/**
 * The run's flags, or the exit code once it's answered here: help, the
 * version, or a usage error.
 */
export async function front(argv: string[]): Promise<Flags | 0 | 2> {
  let flags: Flags;
  try {
    flags = parse(argv);
  } catch (error) {
    return usageError(error);
  }
  if (flags.values.help) {
    const { fitHelp } = await import("./terminal.ts");
    const { stdout } = process;
    console.log(
      fitHelp(HELP, stdout.isTTY === true, stdout.columns, { words: "keep" }),
    );
    return 0;
  }
  if (flags.values.version) {
    const { version } = await import("../package.json");
    console.log(version);
    return 0;
  }
  return flags;
}

// One line that points the way: the whole usage would bury it.
export function usageError(error: unknown): 2 {
  if (!(error instanceof UsageError)) throw error;
  const hint = error.hint ? ` (${error.hint})` : "";
  console.error(`svelte-typecheck: ${error.message}${hint}`);
  return 2;
}

// Read when asked, since a daemon swaps in each run's environment.
export function processEnv(): NodeJS.ProcessEnv {
  // eslint-disable-next-line no-restricted-properties -- the one env reader
  return process.env;
}

// A separate class so a run called wrong exits 2, and a script tells it
// from a run that found problems, which exits 1.
export class UsageError extends Error {
  readonly hint: string;
  constructor(message: string, hint = "see --help") {
    super(message);
    this.hint = hint;
  }
}

/**
 * svelte-typecheck's flags, and the checker's: whatever follows `--`, as
 * `npm run` and `cargo test` take theirs.
 */
export function parse(argv: string[]): Flags {
  const end = argv.indexOf("--");
  const rest = end === -1 ? [] : argv.slice(end + 1);
  try {
    const { values } = parseArgs({
      args: end === -1 ? argv : argv.slice(0, end),
      options: OPTIONS,
    });
    return { values, rest };
  } catch (error) {
    throw usageOf(error) ?? error;
  }
}

const OPTIONS = {
  workspace: { type: "string" },
  output: { type: "string" },
  tsconfig: { type: "string" },
  "no-tsconfig": { type: "boolean", default: false },
  ignore: { type: "string" },
  config: { type: "string" },
  "diagnostic-sources": { type: "string" },
  threshold: { type: "string" },
  "compiler-warnings": { type: "string" },
  "fail-on-warnings": { type: "boolean", default: false },
  color: { type: "boolean", default: false },
  "no-color": { type: "boolean", default: false },
  tsgo: { type: "boolean", default: false },
  incremental: { type: "boolean", default: false },
  "no-incremental": { type: "boolean", default: false },
  watch: { type: "boolean", default: false },
  preserveWatchOutput: { type: "boolean", default: false },
  // svelte-check's, accepted for a drop-in.
  "tsgo-experimental-api": { type: "boolean", default: false },
  checker: { type: "string" },
  components: { type: "string", multiple: true },
  "out-dir": { type: "string" },
  "no-declarations": { type: "boolean", default: false },
  svelte: { type: "string" },
  pages: { type: "boolean", default: false },
  changed: { type: "boolean", default: false },
  baseline: { type: "string" },
  "update-baseline": { type: "boolean", default: false },
  "strict-baseline": { type: "boolean", default: false },
  since: { type: "string" },
  // `cli.ts`'s, which hands the run to a daemon.
  daemon: { type: "boolean", default: false },
  "no-daemon": { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
  version: { type: "boolean", short: "v", default: false },
} as const;

// compat: parseArgs's messages differ between Node and Bun, and run to
// several lines, so each is rewritten from its code; each names its
// option or argument first, in quotes.
function usageOf(error: unknown): UsageError | undefined {
  // unknown.ts's messageOf and codeOf, here so a usage error loads no
  // other module.
  const message = error instanceof Error ? error.message : String(error);
  const named = /'([^' ]+)/.exec(message)?.[1] ?? "";
  const code =
    error instanceof Error && "code" in error ? String(error.code) : undefined;
  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    // A flag and its value in one argument, as a shell variable that
    // isn't split passes them: the fix, not the flag it already names.
    const whole = QUOTED_OPTION.exec(message)?.[1] ?? "";
    if (whole.startsWith("--") && SPACE.test(whole)) return spaced(whole);
    // compat: Bun names a short option in a group without its dash.
    const flag = named.startsWith("-") ? named : `-${named}`;
    const near = nearestOption(flag);
    return new UsageError(
      `unknown option ${flag}`,
      near ? `did you mean ${near}?` : undefined,
    );
  }
  if (code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL")
    return new UsageError(
      `unexpected argument ${named}: the checker's arguments go after --`,
    );
  if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE")
    return new UsageError(
      message.includes("does not take")
        ? `${named} takes no value`
        : `${named} needs a value`,
    );
  return undefined;
}

// The argument parseArgs quotes, whole, since Node's message goes on past
// it and an argument can hold a quote.
const QUOTED_OPTION = /^Unknown option '(.*?)'(?:\.|$)/s;
const SPACE = /\s/;
const SPACES = /\s+/;
// Echoed in an error, so a long one is cut.
const MAX_ECHOED = 60;

// An unknown option with a space in it: a known flag before the space
// gets the fix, since it would be its own suggestion; an unknown one,
// the nearest.
function spaced(whole: string): UsageError {
  const echoed = JSON.stringify(
    whole.length > MAX_ECHOED ? `${whole.slice(0, MAX_ECHOED)}…` : whole,
  );
  const [flag = "", ...words] = whole.split(SPACES);
  const option = Object.entries(OPTIONS).find(
    ([name]) => `--${name}` === flag,
  )?.[1];
  if (option?.type === "string")
    return new UsageError(
      `unknown option ${echoed}: pass the value as its own argument, or ${flag}=${words.join(" ")}`,
      "",
    );
  if (option)
    return new UsageError(
      `unknown option ${echoed}: pass each option as its own argument`,
      "",
    );
  const near = nearestOption(flag);
  return new UsageError(
    `unknown option ${echoed}`,
    near ? `did you mean ${near}?` : undefined,
  );
}

// A long option within a third of its length in edits, so a typo finds
// its flag and another word finds none. A short one is a letter from any
// other, so it gets none.
function nearestOption(flag: string): string | undefined {
  if (!flag.startsWith("--")) return undefined;
  const typed = flag.slice(2);
  let nearest: string | undefined;
  let best = Math.max(1, Math.floor(typed.length / 3)) + 1;
  for (const name of Object.keys(OPTIONS)) {
    const edits = distance(typed, name);
    if (edits < best) {
      nearest = `--${name}`;
      best = edits;
    }
  }
  return nearest;
}

// A swap of two neighbors, as in `--hlep`, counts as one edit, as typing
// fast swaps letters; Levenshtein would count two.
function distance(a: string, b: string): number {
  const width = b.length + 1;
  const cells = Array.from({ length: (a.length + 1) * width }, (_, k) =>
    k < width ? k : k % width === 0 ? k / width : 0,
  );
  const at = (i: number, j: number) => cells[i * width + j] ?? 0;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      let edits = Math.min(
        at(i - 1, j) + 1,
        at(i, j - 1) + 1,
        at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        edits = Math.min(edits, at(i - 2, j - 2) + 1);
      cells[i * width + j] = edits;
    }
  return at(a.length, b.length);
}
