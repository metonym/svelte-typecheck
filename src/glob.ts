// From bivium (MIT): https://github.com/metonym/bivium/blob/master/src/glob.ts

import { readdirSync } from "node:fs";
import { join } from "node:path";

const GLOB_LITERAL = /[.+^${}()|[\]\\]/g;
const LEADING_DOT_SLASH = /^\.\//;

interface GlobOptions {
  /** Whether `{a,b}` is a group, or matches itself. */
  braces?: boolean;
}

// Paired first, since a brace with no partner matches itself.
function bracePairs(pattern: string): Set<number> {
  const open: number[] = [];
  const pairs = new Set<number>();
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "{") open.push(i);
    const start = pattern[i] === "}" ? open.pop() : undefined;
    if (start !== undefined) pairs.add(start).add(i);
  }
  return pairs;
}

// Only `**`, `*`, `?` and `{a,b}` are wildcards: any other character,
// `[` included, matches itself.
function globToRegExp(pattern: string, { braces = true }: GlobOptions): RegExp {
  const pairs = braces ? bracePairs(pattern) : new Set<number>();
  let source = "";
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] ?? "";
    if (char === "*" && pattern[i + 1] === "*") {
      const slash = pattern[i + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else if (pairs.has(i)) {
      source += char === "{" ? "(?:" : ")";
      depth += char === "{" ? 1 : -1;
    } else if (char === "," && depth > 0) source += "|";
    else source += char.replace(GLOB_LITERAL, String.raw`\$&`);
  }
  return new RegExp(`^${source}$`);
}

export function matcher(
  globs: readonly string[],
  options: GlobOptions = {},
): (path: string) => boolean {
  if (globs.length === 0) return () => false;
  const res = globs.map((pattern) =>
    globToRegExp(pattern.replace(LEADING_DOT_SLASH, ""), options),
  );
  return (path) => res.some((re) => re.test(path));
}

// Relative, `/`-separated paths, since the globs match those.
// `node_modules` is never entered, and a dot folder only when a glob
// names one (`.cache/**`).
export function glob(
  root: string,
  globs: readonly string[],
  options: GlobOptions = {},
): string[] {
  const matches = matcher(globs, options);
  const dotFolders = globs.some((g) => g.startsWith(".") || g.includes("/."));
  const found: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix + entry.name;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        if (entry.name.startsWith(".") && !dotFolders) continue;
        walk(join(dir, entry.name), `${rel}/`);
      } else if (matches(rel)) found.push(rel);
    }
  };
  walk(root, "");
  return found.sort();
}
