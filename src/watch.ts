import { type FSWatcher, watch as watchFiles } from "node:fs";
import { resolve, sep } from "node:path";

import { typecheck } from "./check.ts";
import type { TypecheckOptions, TypecheckResult } from "./types.ts";
import { errorOf } from "./unknown.ts";

const WATCHED = /\.(?:svelte|[cm]?[jt]sx?|json)$/;
const DEBOUNCE_MS = 100;

/**
 * Checks, then checks again whenever a component, TS or JS file, or a
 * config under the workspace changes, as svelte-check `--watch` does. Runs
 * are incremental. Returns a function that stops watching.
 */
export function watch(
  options: TypecheckOptions,
  onResult: (result: TypecheckResult | Error) => void,
): () => void {
  const cwd = resolve(options.cwd ?? process.cwd());
  const workspace = resolve(cwd, options.workspace ?? ".");
  const run = { ...options, cwd, incremental: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let again = false;
  let stopped = false;
  // With `pages`, their extensions, as the last run read them, since only
  // a run loads the config.
  let pageExtensions: string[] = [];

  const check = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      const result = await typecheck(run);
      pageExtensions = result.pageExtensions ?? [];
      if (!stopped) onResult(result);
    } catch (error) {
      if (!stopped) onResult(errorOf(error));
    }
    running = false;
    if (again && !stopped) {
      again = false;
      await check();
    }
  };

  const ignored = (path: string) =>
    path
      .split(sep)
      .some((part) => part === "node_modules" || part.startsWith("."));
  const watcher: FSWatcher = watchFiles(
    workspace,
    { recursive: true },
    (_, filename) => {
      if (
        !filename ||
        ignored(filename) ||
        !(
          WATCHED.test(filename) ||
          pageExtensions.some((ext) => filename.endsWith(ext))
        )
      )
        return;
      clearTimeout(timer);
      timer = setTimeout(check, DEBOUNCE_MS);
    },
  );
  void check();
  return () => {
    stopped = true;
    clearTimeout(timer);
    watcher.close();
  };
}
