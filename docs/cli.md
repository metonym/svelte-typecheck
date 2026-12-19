# CLI

A drop-in replacement for svelte-check: the same options,
the same output in all four formats, the same exit codes,
but for a usage error.
It exits 0 when the check passes, 1 on an error
(or a warning with `--fail-on-warnings`), and 2 when called wrong:
an unknown option, a missing or bad value,
or flags that don't go together.
Ctrl-C stops `--watch` with one line, what the last check found,
and exit 130.
A usage error is one line on stderr that names the nearest
option:
`svelte-typecheck: unknown option --hlep (did you mean --help?)`.
A flag and its value in one argument,
as an unsplit shell variable passes them, is quoted whole,
and the error names the fix: `--checker=tsc` for `"--checker tsc"`,
or each as its own argument.

```diff
- "check": "svelte-check --tsconfig ./tsconfig.json"
+ "check": "svelte-typecheck --tsconfig ./tsconfig.json"
```

| svelte-check's options        |                                                                                                                                                                                                                                                                                                                  |
| :---------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--workspace <dir>`           | Project folder (default: the current one)                                                                                                                                                                                                                                                                        |
| `--output <format>`           | `human`, `human-verbose` (default), `machine`, `machine-verbose`, `agent` (default when `AGENT`, `AI_AGENT`, `CLAUDECODE`, `CODEX_CI` or `CODEX_THREAD_ID` is set, and not to `0`, which it says on stderr; `SVELTE_TYPECHECK_OUTPUT` sets another) or `github`, GitHub Actions annotations                                                                                       |
| `--tsconfig <path>`           | tsconfig or jsconfig, relative to the workspace (default: the nearest from the workspace up). The components it includes are checked, and its TS and JS files' errors reported                                                                                                                                   |
| `--no-tsconfig`               | Check every component under the workspace, and no TS or JS files                                                                                                                                                                                                                                                 |
| `--ignore <list>`             | With `--no-tsconfig`: paths to skip, comma-separated                                                                                                                                                                                                                                                             |
| `--config <path>`             | The vite.config, svelte.config, or module whose default export is a Svelte plugin, to read preprocessors, `extensions` and `compilerOptions` from; see [The Svelte config](#the-svelte-config) |
| `--diagnostic-sources <list>` | `js`, `svelte` and `css`, comma-separated (default: all). `js` alone checks types only and never compiles, which is faster, for when a linter such as [svelte-lint](https://github.com/metonym/svelte-lint) reports the compiler's warnings; it also drops the warnings of `.svelte.js` and `.svelte.ts` modules |
| `--threshold error`           | Print errors only                                                                                                                                                                                                                                                                                                |
| `--compiler-warnings <list>`  | `code:ignore` or `code:error`, comma-separated                                                                                                                                                                                                                                                                   |
| `--fail-on-warnings`          | Exit 1 on a warning too                                                                                                                                                                                                                                                                                          |
| `--watch`                     | Check again when a file changes                                                                                                                                                                                                                                                                                  |
| `--color`, `--no-color`       | Force color on or off                                                                                                                                                                                                                                                                                            |
| `--tsgo`                      | Check with tsgo                                                                                                                                                                                                                                                                                                  |

| Its own               |                                                                                                                                                                |
| :-------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--checker <name>`    | `tsc` (default: your `typescript`), `tsgo`, `tsrs` or `bun`                                                                                                    |
| `--components <glob>` | Components to check, relative to the workspace, instead of the tsconfig's; repeatable                                                                          |
| `--out-dir <dir>`     | Where the generated code goes (default: `node_modules/.cache/svelte-typecheck/<workspace>`)                                                                    |
| `--no-declarations`   | Type component imports only by their own `.svelte.d.ts`, never the generated code                                                                              |
| `--svelte <dir>`      | The Svelte install to check against, e.g. a Svelte 4 test harness's                                                                                            |
| `--pages`             | Check pages too: files in the extensions the Svelte config lists besides `.svelte`, such as `.md`; see [Pages](#pages) |
| `--no-incremental`    | Start from nothing: by default, the generated code and the checker's build cache are kept between runs                                                         |
| `--changed`           | Report only the files changed from `HEAD` (and untracked ones), and the files that import them; see [Beyond svelte-check](svelte-check.md#beyond-svelte-check) |
| `--since <ref>`       | As `--changed`, from where the branch left `<ref>`: `--since origin/main`                                                                                      |
| `--baseline <file>`   | Report only diagnostics the baseline doesn't have; see [Beyond svelte-check](svelte-check.md#beyond-svelte-check)                                              |
| `--update-baseline`   | Write the run's diagnostics to `--baseline`'s file                                                                                                             |
| `--strict-baseline`   | Exit 1 when diagnostics in the baseline are fixed, until `--update-baseline` drops them, so the baseline only goes down                                        |
| `--daemon`            | Run on a daemon kept alive for the folder; see [The daemon](#the-daemon)                                                                                       |
| `--no-daemon`         | Run here, whatever `SVELTE_TYPECHECK_DAEMON` says                                                                                                              |
| `-- <args>`           | Pass the rest to the checker; see [The checker's flags](#the-checkers-flags)                                                                                   |

## The checker's flags

Everything after `--` goes to the checker,
after svelte-typecheck's own arguments,
as `npm run` and `cargo test` pass theirs on:

```sh
svelte-typecheck --checker tsrs -- --fast            # tsrs's fast mode
svelte-typecheck --checker tsgo -- --checkers 8      # 8 checker threads
svelte-typecheck -- --noUncheckedIndexedAccess       # a stricter option, without editing the tsconfig
svelte-typecheck --checker tsrs -- --fast --checkers 8 --maxMemory 4G  # several flags
```

A compiler option works with every checker.
The rest are the checker's own:

| Checker                    | Flags                                                                                                                                |
| :------------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| `tsc` (TypeScript 6)       | `--generateTrace <dir>`, `--generateCpuProfile <file>`                                                                               |
| `tsc` (TypeScript 7), tsgo | `--checkers <n>`, `--singleThreaded`, `--pprofDir <dir>`, `--generateTrace <dir>`                                                    |
| tsrs                       | TypeScript 7's, and `--fast`, `--maxMemory <size>`, `--checkerCostCache <file>`, `--checkerAssignment go\|locality`, `--lazyMembers` |
| `bun check`                | `--threads <n>`, `--force` (check every file, ignoring the incremental cache; `-i` also passes, but the generated tsconfig already sets `incremental`, and `--incremental` itself is refused as svelte-typecheck's to set) |

A flag that changes how the checker runs,
what it prints or what it writes, such as `--watch`, `--pretty`,
`--outDir` or `--extendedDiagnostics`, fails the run.
A flag the checker doesn't know fails as the checker reports it:
on your tsconfig for `tsc`, tsgo and tsrs.
Through an npm script, npm takes the first `--`,
so pass two (`npm run check -- -- --fast`),
or write the flags into the script.
The API takes them as an array, one item per
word: `checkerArgs: ["--fast", "--checkers", "8"]`.

## The daemon

Each run starts a runtime, loads and optimizes svelte-typecheck,
loads the Svelte compiler and config, and reads its caches.
With `--daemon`, a process kept alive for the folder does all of that
once, and each run is handed to it.
It's for tools that check again and again: an agent after each edit,
a pre-commit hook, scripts that run several checks.
For a terminal you're watching, `--watch` already keeps a process alive.

```sh
svelte-typecheck --daemon --changed     # started on the first run, reused after
export SVELTE_TYPECHECK_DAEMON=1        # or for every run, without the flag
```

On carbon-components-svelte (1,276 components),
a run after one component changes is about 15 to 24% faster with tsrs,
tsgo and `bun check`, and one with nothing changed about 10%.
The checker still starts fresh each run.

A run on the daemon prints what it would print here,
with its own arguments, environment and terminal: under Claude Code,
machine output, as here.
A daemon:

- serves one folder, built from one install of svelte-typecheck,
  and its runs one at a time.
- starts again when its config
  (`svelte.config.*`, `vite.config.*`, and under Bun `bunfig.toml`),
  the lockfile or the installed Svelte changes, as it keeps them loaded.
- runs the check here instead when it can't start or fails partway;
  its output is printed once the run ends, so nothing is printed twice.
- exits after 10 idle minutes
  (`SVELTE_TYPECHECK_DAEMON_IDLE` in seconds).
- isn't used on CI (`CI` set), with `--watch` or with `--no-daemon`.

```sh
svelte-typecheck status   # whether one runs for this folder, and its log
svelte-typecheck start    # start one ahead of the first run
svelte-typecheck stop
```

Its socket and log are in a folder of the user's own
(`$XDG_RUNTIME_DIR` or the temp folder), or a named pipe on Windows.

## The Svelte config

Preprocessors, `extensions` and `compilerOptions` come from the Svelte
config, found as svelte-check finds it: from the workspace up,
the first folder with a vite.config,
read through the project's own Vite for SvelteKit's
or vite-plugin-svelte's options, or a svelte.config.
`--config <path>` names the file instead.

A config file whose default export is a Svelte plugin is read through
the plugin's `api.options`, for its `preprocess`,
`extensions` and `compilerOptions`.
A plugin is known by its shape, an `api.options` with `preprocess`
or `extensions`, as svelte-bun's plugin has,
so the module a `bunfig.toml` loads can be the config:

```sh
svelte-typecheck --config scripts/svelte.ts --pages
```

Under Bun, a folder with no vite.config and no svelte.config is checked
for a `bunfig.toml` too.
The first module its `[serve.static] plugins` lists whose default export
is a Svelte plugin is the config, so such a project needs no `--config`.
A folder's vite.config wins over its svelte.config,
and both over its `bunfig.toml`.
The modules in `preload` and `[test] preload` are never imported,
as they register plugins when they load.
Under Node, no `bunfig.toml` is read; `--config` works on both.

svelte-bun's `api.options` holds the options its plugin was given,
merged over `svelte.config.*`.
It doesn't hold the compiler options svelte-bun adds per file
when it compiles: `bunfig.toml`'s `[svelte-bun]` overrides
and `SVELTE_BUN_COMPILER_OPTIONS`, which svelte-typecheck doesn't read.

svelte-bun's plugin takes its `root` from the working directory
unless it's given one, and reads `svelte.config.*`
from there, so run svelte-typecheck from the project's folder.

`--config` imports a file named anything but `vite.config.*`
first: a default export that's a Svelte config or plugin is the config,
and Vite never starts.
Anything else, and every `vite.config.*`,
is resolved by the project's own Vite.

## Pages

A Svelte config's `extensions` can list more than `.svelte`,
such as `.md` for Markdown that a markup preprocessor
(mdsvex, or a docs site's own) turns into a component.
svelte-check checks only `.svelte` files,
so a type error in such a page, in its `<script>`
or in an example's markup, reaches no check until the page is built.
`--pages` checks them, and `pages: true` in the API;
without it, nothing changes.

```sh
svelte-typecheck --pages
```

```
svelte-typecheck found 2 errors and 0 warnings in 1 file, checked 807 components and 164 pages
```

The extensions come from the config svelte-typecheck already
reads ([The Svelte config](#the-svelte-config)).
A page is found as a component is, by the tsconfig's `include`
and `exclude`, or with `--no-tsconfig` under the workspace
less `--ignore`.
With no extension besides `.svelte`, a run says so in one line,
and checks the components as usual.
The `machine` formats print such a line on stderr,
so their stdout keeps svelte-check's lines.

Each page goes through the config's markup preprocessors,
as a build would run them, and the component they make is checked as if
it were at the page's path, so its imports resolve from the
page's folder.
Script and style preprocessors don't run,
as they'd turn its TypeScript into JavaScript:
svelte-check doesn't run them for a component's types either.
A page whose script isn't `lang="ts"` is checked as a JS component is:
with `allowJs` and `checkJs`.
Without `allowJs` it isn't checked, nor counted in `checked … pages`,
and one line says how many:

```
2 pages not checked: their scripts are JS and the tsconfig has no allowJs
```

A preprocessor that throws on a page is an error at the page.
When the error is Svelte's, with a `start` and a code `frame` in the
code the preprocessor made, the frame's marked line is found in the page
by the page's own lines, below, and the error is reported there,
at its column into that line; when the page doesn't have the line,
or can't tell its copies apart, at `1:1`.

An error maps back to the page:

- **Through a source map**, when the preprocessors return one:
  the generated position maps to the page's,
  as long as the text there is the same.
- **By the page's own lines**, when they don't,
  or the map points at other text.
  A page's `<script>` and its examples' markup usually pass through
  unchanged, so an error maps to the line of the page that's in the
  generated code around it, whole, at the same column.
  A line the page has more than once maps by the order of its copies,
  or by the lines around it; when neither tells them apart,
  it doesn't map.
- **In generated code**, when neither finds it:
  markup the preprocessors wrote, such as props from the page's
  front matter.
  The error is reported at the page, not at a line of it,
  with "(in generated code)" after its message,
  and `generated: true` in the API and in `machine-verbose`'s JSON.

The counts in the summary keep pages apart:
`checked 807 components and 164 pages`; `machine`'s `COMPLETED` line,
which scripts parse, counts them as files.
Only type errors are reported for a page, not the compiler's warnings.

What the preprocessors make of each page is kept between runs,
by the page's text, svelte-typecheck's and Svelte's versions,
the text of the `package.json` and lockfiles,
and the config with the local modules it imports,
so a run after a change preprocesses only the pages that changed,
and a lockfile touched but unchanged keeps them all.
A file a preprocessor reads is kept track of only if it's in the
`dependencies` it returns; after editing one it doesn't list,
`--no-incremental` starts over.
