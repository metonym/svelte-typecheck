# Benchmarks

The fastest of 5 cold runs (10 for bits-ui) on an 8-core Apple M2 with
8 GB of memory, each factor against svelte-check's default mode.
svelte-check's own TypeScript 7 mode is in for comparison:
the same native checker, driven differently.

| Tool                                   | Checker                      | carbon-components-svelte | bits-ui       | realworld     |
| :------------------------------------- | :--------------------------- | :----------------------- | :------------ | :------------ |
| svelte-check                           | TypeScript 6                 | 26.2 s                   | 5.9 s         | 1.68 s        |
| svelte-check `--tsgo-experimental-api` | TypeScript 7                 | see below                | 2.3 s (2.6×)  | 1.05 s (1.6×) |
| svelte-typecheck                       | TypeScript 6 (`tsc`)         | 28.6 s (0.9×)            | 5.5 s (1.1×)  | 1.27 s (1.3×) |
| svelte-typecheck                       | TypeScript 7 (`tsc`, `tsgo`) | 4.4 s (6.0×)             | 1.7 s (3.6×)  | 0.70 s (2.4×) |
| svelte-typecheck                       | tsrs                         | 2.6 s (10.0×)            | 1.5 s (4.0×)  | 0.64 s (2.6×) |
| svelte-typecheck                       | `bun check`                  | 2.4 s (10.8×)            | 1.40 s (4.2×) | 0.63 s (2.7×) |

With no `--checker`, a Bun project gets the `bun check` row,
and another project its own
TypeScript's ([Which checker runs](checkers.md#which-checker-runs)).

carbon-components-svelte is its `tests` workspace:
1,021 components and about 1,000 test files that render them.
svelte-check's TypeScript 7 mode has no time there,
as it reported none of the type errors planted in it;
its default mode and svelte-typecheck do.
On bits-ui, both tools report one error with TypeScript 7 that neither
does with 6.

Versions: svelte-typecheck after 0.9.2 on Node 24.18,
svelte-check 4.8.2, TypeScript 6.0.3 and 7.1.2,
tsrs 7.1.0-rc.4 and Bun 1.5.0, in December 2026.
The machine ran other work (a load average of 9 to 32),
so the slower runs took up to three times as long,
TypeScript 6's most of all, as it needs the most memory:
the largest process peaks at 1.3 GB in svelte-check
and 0.4 GB in svelte-typecheck with `bun check`.

On carbon-components-svelte, it also replaced svelte-check in CI,
where the type tests went from 6 to 30 s to 1 to 3 s.

Those are cold runs.
After the first, a run regenerates and recompiles only the components
that changed, the checker reuses its build cache,
and with nothing changed, the last result comes back without checking
at all.
On the same workspace, the fastest of 5 runs, 10 with nothing changed:

| Run                                  | TypeScript 6 | TypeScript 7 | tsrs   | `bun check` |
| :----------------------------------- | :----------- | :----------- | :----- | :---------- |
| Cold                                 | 28.6 s       | 4.4 s        | 2.6 s  | 2.4 s       |
| One component changed                | 3.4 s        | 0.85 s       | 0.70 s | 0.62 s      |
| Nothing changed                      | 0.10 s       | 0.11 s       | 0.10 s | 0.10 s      |
| `--watch`, from a save to its result | n/a          | 0.55 s       | 0.40 s | 0.33 s      |

`bun check` keeps incremental build info too:
the generated tsconfig's `incremental` makes it keep its state in the
output folder, as `tsbuildinfo.bun-check.tsbuildinfo`,
so it rechecks only what a change affects.
A run with nothing changed is known by each input's size
and modification time: the components,
the files the tsconfig includes and those it extends,
the package manifests and lockfiles, the Svelte config and the versions,
and the files the last run's program imported.
An edit that none of those see, such as a hand-patched package in
`node_modules`, needs `--no-incremental`.

## Generated projects

`tests/generate.ts` writes projects of any size:
here, a barrel
(`index.ts` re-exports every component, and each imports the next
through it), a hub (every component imports one),
and a chain (each imports the next).
Each component has one planted error,
and every run that finished reported all of them.
One cold run each, on the same 8-core Apple M2 with 8 GB of memory,
while the machine ran other work (a load average of about 15),
so the times are approximate.
Node 24, svelte-check 4.7.8, TypeScript 6.0.3 and 7.0.2, tsrs 0.22.

At 2,000 components:

| Shape  | svelte-check                              | svelte-check `--tsgo` | `tsc` (TypeScript 6) | tsgo  | tsrs  |
| :----- | :---------------------------------------- | :-------------------- | :------------------- | :---- | :---- |
| barrel | 12.6 s                                    | 11.5 s                | 4.0 s                | 2.1 s | 1.3 s |
| hub    | 10.3 s                                    | 8.3 s                 | 4.2 s                | 1.2 s | 1.0 s |
| chain  | fails: "Maximum call stack size exceeded" | 6.4 s                 | 3.1 s                | 1.1 s | 1.1 s |

At 8,000 components, where svelte-check runs out of Node's default heap
(2.35 GB here) after about 21 s, and finishes
with `--max-old-space-size=8192`:

| Shape  | svelte-check, 8 GB heap | svelte-check `--tsgo` | `tsc` (TypeScript 6) | tsgo  | tsrs  |
| :----- | :---------------------- | :-------------------- | :------------------- | :---- | :---- |
| barrel | 665 s                   | 54 s                  | 18.8 s               | 6.0 s | 3.8 s |
| hub    | 419 s                   | 59 s                  | 13.3 s               | 5.5 s | 4.9 s |

From 2,000 to 8,000 components, svelte-check's time grows 40 to 50
times, as it asks the language service for each file's diagnostics in
turn, and with `--tsgo` 5 to 7 times.
svelte-typecheck's grows 3 to 5 times with each checker,
about in proportion, which `tests/timing/scale.test.ts` checks.
Peak memory at 8,000 is 2.3 to 2.8 GB for svelte-check
and 0.4 GB for svelte-typecheck with tsrs.
The components are small and alike, so a real project's factors differ:
see carbon-components-svelte's above.
