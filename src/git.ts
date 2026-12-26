import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { SvelteTypecheckError } from "./unknown.ts";

function git(args: string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (result.status !== 0)
    throw new SvelteTypecheckError(
      "TC_GIT_FAILED",
      `git ${args.join(" ")} failed: ${(result.stderr || result.error?.message || "").trim()}`,
    );
  return result.stdout;
}

// With `since`, against where the branch left it (`git merge-base`), so
// a branch's commits count too; untracked files count as changed.
export function changedFiles(cwd: string, since?: string): string[] {
  const top = git(["rev-parse", "--show-toplevel"], cwd).trim();
  const base = since ? git(["merge-base", since, "HEAD"], cwd).trim() : "HEAD";
  // `-z`: git quotes a name with a non-ASCII character otherwise.
  const names = [
    git(["diff", "--name-only", "-z", base], cwd),
    git(["ls-files", "--others", "--exclude-standard", "-z"], top),
  ].flatMap((output) => output.split("\0").filter(Boolean));
  return [...new Set(names.map((name) => join(top, name)))];
}
