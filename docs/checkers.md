# Bring your own checker

svelte-typecheck doesn't bundle or import TypeScript.
It writes the generated code and a tsconfig to disk
and runs a checker on them as a separate process, so any of these works,
at whatever version your project installs:

| `--checker` | Install                                                                                     | Runs                                               | Notes                                                                                                                                   |
| :---------- | :------------------------------------------------------------------------------------------ | :------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------- |
| `tsc`       | `typescript`                                                                                | `tsc -p <generated tsconfig> --pretty false`       | The default outside a Bun project. TypeScript 7's `tsc` is native; with 6, JS files' JSDoc reads as svelte-check reads it                                     |
| `tsgo`      | TypeScript 7: `@typescript/native` (an alias), `@typescript/native-preview` or `typescript` | `tsc -p … --pretty false` (`tsgo` for the preview) | The first of these installed; `typescript` only if it's 7. svelte-check's `--tsgo` looks for the first two. `--tsgo` picks this checker |
| `tsrs`      | [`tsrs`](https://github.com/oxc-project/tsrs)                                               | `tsrs -p … --pretty false`                         | oxc's Rust port of TypeScript 7                                                                                                         |
| `bun`       | [Bun](https://bun.sh) 1.5.0                                                                 | `bun check --no-script -p … --no-pretty --all`     | The default in a Bun project. Bun's own TypeScript; since 1.5 it keeps incremental build info, so a changed run rechecks only what the change affects                  |

```sh
svelte-typecheck                    # the default for your project
svelte-typecheck --checker tsc      # your project's typescript
svelte-typecheck --checker tsgo     # or tsrs, or bun
```

```ts
const result = await typecheck({ checker: "tsrs" });
result.checker; // "tsrs"
result.checkerVersion; // "7.1.0-rc.4", from its package.json
```

## Which checker runs

With no `--checker`:

| Your project                      | Checker                                                           |
| :-------------------------------- | :---------------------------------------------------------------- |
| Has TypeScript 6 or earlier       | `tsc`, that TypeScript                                            |
| Is a Bun project, with Bun 1.5 or later | `bun`                                                       |
| Any other                         | The first installed of `tsc` (TypeScript 7), `tsgo`, `tsrs`, `bun` |

A Bun project is one whose nearest lockfile, from the workspace up,
is `bun.lock` or `bun.lockb`, so everyone in it gets the same checker,
whether they run the command with Bun, npm or an editor.
With no lockfile at all, it's one whose command Bun started:
`bun run`, `bunx`, or Bun as the runtime.

`bun check` reports what TypeScript 7's `tsc` does, in the same words,
in about half the time on a cold run (see [Benchmarks](benchmarks.md)),
so a `--baseline` written with one holds with the other.
It's the TypeScript inside Bun that checks, though,
not the version your `package.json` pins: `--checker tsc` runs that one.

TypeScript 6 keeps its own `tsc`, since 7 words some errors differently
and reads JSDoc in JS files more strictly.
So does a run with flags for the checker after `--` and no `--checker`:
they're read as `tsc`'s.

## How a checker is found and run

| Step      | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| :-------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pick      | `--checker`, or else the project's default: see [Which checker runs](#which-checker-runs)                                                                                                                                                                                                                                                                                                                      |
| Find      | Its package in `node_modules`, from the workspace up, as Node resolves one (a hoisted install counts), then its `bin` in the package's `package.json`; failing that, the command on `PATH` (on Windows, by `PATHEXT`: `tsc.cmd`, `bun.exe`). `bun` is the running Bun, if svelte-typecheck runs on Bun under the name `bun`. Under `--bun`, a package bin runs on Bun named `node`, which can't run `bun check`, so `bun` comes from `PATH` instead |
| Launch    | tsgo, tsrs and TypeScript 7's `tsc` start their native binary directly, found with the package's own lookup, as their launcher would. TypeScript 6's Node launcher runs on the current runtime, Node or Bun, rather than through its shebang, so it works on Windows too; a native binary on `PATH` runs directly; a Windows `.cmd` shim runs through the shell                                                                                     |
| Configure | The generated tsconfig `extends` yours, so your compiler options (`strict`, `paths`, `lib`, `types`…) apply. It adds the generated code to `files` and `rootDirs`, and sets `noEmit` and its own `incremental` build info, so your files are never written. It turns off your `contentMappers`, as the components are already TypeScript                                                                                                            |
| Read      | The checker prints errors as `tsc` does, `file(line,col): error TSxxxx: message`; each one maps back to its `.svelte` line, or to your TS file as it is. An error that names no file (a bad option) is reported on your tsconfig. A checker that exits with an error and prints none fails the run with its output                                                                                                                                  |

To pass the checker flags of its own,
put them after `--`
(see [The checker's flags](cli.md#the-checkers-flags)).
To try tsrs's
[fast mode](https://github.com/oxc-project/tsrs#fast-mode), pass
`--fast`: it adapts the checker count to your cores
and resolves types lazily.
On a big program it can check up to 2× faster, at some extra memory.
On a small one it gains nothing, and can be slower.
tsrs warns that it can change a diagnostic in rare cases,
though none of the test fixtures hit one.
Switching it on or off discards tsrs's build cache,
so the next run checks everything.

```sh
svelte-typecheck --checker tsrs -- --fast
```

Any version works as long as it reads a tsconfig
and prints `tsc`'s format: to pin one, install it in the project.
TypeScript 7 reads JSDoc in JS files more strictly than 6,
so a JS codebase's error count can move a little between them.
