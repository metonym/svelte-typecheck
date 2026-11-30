// Pages: files in the extensions a Svelte config lists besides `.svelte`,
// such as Markdown its markup preprocessors make components of. Each is
// checked as the component it becomes, and an error in it maps back to
// the page, or to none of it.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { preprocessMarkup } from "./compiler.ts";
import { configFilesOf, type SvelteConfig, svelteConfigOf } from "./config.ts";
import { limited } from "./limit.ts";
import { createLocator } from "./output.ts";
import { mappedPosition } from "./sourcemap.ts";
import { field, messageOf, ownWrite, positionOf, stringOf } from "./unknown.ts";

const PAGES_CACHE = "pages.json";
interface PagesCache {
  fingerprint: string;
  extensions: string[];
  // By a hash of a page's path and text.
  entries: Record<string, CachedPage>;
}
interface CachedPage {
  code: string;
  mappings?: string;
  // The files the preprocessors said they read, and their texts then.
  dependencies: string[];
  dependenciesKey: string;
}

// A page with the component its preprocessors made, kept together so an
// error in one maps to the other.
export interface Page {
  path: string;
  // The extension it was found by, from the config.
  extension: string;
  text: string;
  code: string;
  // The preprocessors' source map, when they gave one.
  mappings?: string | undefined;
  // What they threw, when they did, and where in the page, when its
  // line is found there.
  error?: string;
  errorAt?: { line: number; column: number } | undefined;
}

const hash = (text: string) => createHash("sha1").update(text).digest("hex");

// A local module a config imports, such as `./markdown.js`: its change
// changes what the preprocessors make, so it's in the cache's key.
const RELATIVE_IMPORT =
  /(?:\bfrom\s*|^\s*import\s*|\bimport\s*\(\s*)["'](\.\.?\/[^"']+)["']/gm;
// compat: bunfig.toml lists its plugins as strings, not imports; its
// `preload` modules are never loaded, so they aren't in the key.
const BUNFIG_PLUGINS = /\bplugins\s*=\s*\[([^\]]*)\]/g;
const RELATIVE_STRING = /["'](\.\.?\/[^"']+)["']/g;
const SOURCE_EXTENSIONS = [".ts", ".js", ".mts", ".mjs", ".cts", ".cjs"];
const JS_EXTENSION = /\.([cm]?)js$/;
// Enough for a docs site's scripts, so a config that imports more is
// known by its first ones only.
const MAX_SOURCES = 500;

// The config files and the local modules they import, hashed with their
// paths: the preprocessors' own code, which the installed packages' stats
// don't cover, since it's outside `node_modules`.
function sourcesOf(dir: string, explicit?: string): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  const queue = configFilesOf(dir, explicit);
  for (let path = queue.shift(); path; path = queue.shift()) {
    if (seen.has(path) || seen.size >= MAX_SOURCES) continue;
    seen.add(path);
    let text: string;
    try {
      text = readFileSync(path, "utf-8");
    } catch {
      continue;
    }
    parts.push(path, text);
    const imports = path.endsWith("bunfig.toml")
      ? [...text.matchAll(BUNFIG_PLUGINS)].flatMap(([, list = ""]) => [
          ...list.matchAll(RELATIVE_STRING),
        ])
      : text.matchAll(RELATIVE_IMPORT);
    for (const [, specifier = ""] of imports) {
      const target = resolve(dirname(path), specifier);
      const found = [
        target,
        target.replace(JS_EXTENSION, ".$1ts"),
        ...SOURCE_EXTENSIONS.map((ext) => `${target}${ext}`),
        ...SOURCE_EXTENSIONS.map((ext) => join(target, `index${ext}`)),
      ].find(
        (candidate) =>
          !candidate.includes("node_modules") &&
          SOURCE_EXTENSIONS.some((ext) => candidate.endsWith(ext)) &&
          existsSync(candidate),
      );
      if (found) queue.push(found);
    }
  }
  return hash(JSON.stringify(parts));
}

interface PagesRequest {
  outDir: string;
  incremental: boolean;
  // What the preprocessors' output depends on besides the pages and the
  // config's own code: svelte-typecheck, Svelte, the installed packages.
  fingerprint: string;
  // Each file by its text, as the run's own inputs are known.
  keysOf(paths: readonly string[]): Promise<string[]>;
  svelteDir: string;
  configDir: string;
  configFile?: string | undefined;
}

// The config's page extensions, from the last run's cache when the config
// is unchanged, so a warm run never loads it; `preprocess` makes
// components of pages, through the cache, and `save` keeps what it made.
export async function openPages(request: PagesRequest): Promise<{
  // What the pages' components depend on, the config's own code included.
  key: string;
  extensions: string[];
  preprocess(found: { path: string; extension: string }[]): Promise<Page[]>;
  // The files the preprocessors said they read, once they ran.
  dependencies(): string[];
  save(): Promise<void>;
}> {
  const { configDir, configFile, svelteDir } = request;
  const fingerprint = hash(
    JSON.stringify([request.fingerprint, sourcesOf(configDir, configFile)]),
  );
  const cachePath = join(request.outDir, PAGES_CACHE);
  const cached = request.incremental
    ? await readFile(cachePath, "utf-8")
        .then((text) => ownWrite<PagesCache>(JSON.parse(text)))
        .then((c) => (c.fingerprint === fingerprint ? c : undefined))
        .catch(() => undefined)
    : undefined;
  let config: SvelteConfig | undefined;
  const loadConfig = async () =>
    (config ??= await svelteConfigOf(configDir, configFile));
  const extensions =
    cached?.extensions ??
    ((await loadConfig()).extensions ?? []).filter((ext) => ext !== ".svelte");
  const next: PagesCache = { fingerprint, extensions, entries: {} };
  // Read only by an incremental run, the one that keeps the cache.
  const dependenciesKeyOf = async (paths: string[]) =>
    request.incremental
      ? hash(JSON.stringify(await request.keysOf(paths)))
      : "";
  return {
    key: fingerprint,
    extensions,
    dependencies: () => [
      ...new Set(Object.values(next.entries).flatMap((e) => e.dependencies)),
    ],
    async preprocess(found) {
      return Promise.all(
        found.map(async ({ path, extension }) => {
          const text = await limited(() => readFile(path, "utf-8"));
          const key = hash(`${path}\0${text}`);
          const hit = cached?.entries[key];
          if (
            hit &&
            (await dependenciesKeyOf(hit.dependencies)) === hit.dependenciesKey
          ) {
            next.entries[key] = hit;
            return { path, extension, text, ...hit };
          }
          const { preprocess = [] } = await loadConfig();
          try {
            const made = await preprocessMarkup(
              text,
              path,
              svelteDir,
              preprocess,
            );
            const dependencies = made.dependencies.map((dep) =>
              resolve(dirname(path), dep),
            );
            const entry: CachedPage = {
              code: made.code,
              ...(made.mappings ? { mappings: made.mappings } : {}),
              dependencies,
              dependenciesKey: await dependenciesKeyOf(dependencies),
            };
            next.entries[key] = entry;
            return { path, extension, text, ...entry };
          } catch (error) {
            return {
              path,
              extension,
              text,
              code: "",
              error: messageOf(error),
              errorAt: thrownAt(text, error),
            };
          }
        }),
      );
    },
    async save() {
      if (!request.incremental) return;
      await mkdir(request.outDir, { recursive: true });
      await writeFile(cachePath, JSON.stringify(next));
    },
  };
}

// The token an error starts at, as check.ts reads it: the text a source
// map must land on, so a map that points at other text isn't trusted.
const TOKEN = /^(?:[\w$]+|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`]*`)/;
// A page's line shorter than this, less its indentation, maps an error
// only when it's the generated line, whole: a `}` or `</p>` is in too much
// generated code to say an error there is the page's.
const SHORT_LINE = 8;

// A text's lines, less their indentation, so a line a preprocessor
// indents still matches: each line's text, where the line and its text
// start, and the lines with each text, in order.
interface Lines {
  contents: string[];
  lineStarts: number[];
  starts: number[];
  byContent: Map<string, number[]>;
}

function linesOf(text: string): Lines {
  const lines: Lines = {
    contents: [],
    lineStarts: [],
    starts: [],
    byContent: new Map(),
  };
  let at = 0;
  for (const line of text.split("\n")) {
    const content = line.trim();
    const n = lines.contents.push(content) - 1;
    lines.lineStarts.push(at);
    lines.starts.push(at + line.indexOf(content));
    if (content) {
      const same = lines.byContent.get(content) ?? [];
      same.push(n);
      lines.byContent.set(content, same);
    }
    at += line.length + 1;
  }
  return lines;
}

// Where an offset in a page's component is in the page: through the
// preprocessors' source map, when it has one and the text there is the
// same; else by the page's own lines; `undefined` in code the page doesn't
// have, such as generated markup.
function pageOffsets(
  page: Pick<Page, "text" | "code" | "mappings">,
): (offset: number) => number | undefined {
  const { text, code } = page;
  if (code === text) return (offset) => offset;
  const toPage = page.mappings
    ? mappedPosition({ mappings: page.mappings })
    : undefined;
  const generated = createLocator(code);
  const original = createLocator(text);
  const pageLines = linesOf(text);
  const codeLines = linesOf(code);
  const isSame = (offset: number, to: number) => {
    const token = TOKEN.exec(code.slice(offset))?.[0] ?? code[offset] ?? "";
    return text.startsWith(token, to);
  };
  return (offset) => {
    if (toPage) {
      const from = generated.position(offset);
      const mapped = toPage(from.line, from.column);
      const to = mapped && original.offset(mapped.line, mapped.column);
      if (to !== undefined && isSame(offset, to)) return to;
    }
    return byLine(code, generated.position(offset), pageLines, codeLines);
  };
}

// Lines either side that agree, up to this many: what tells apart lines
// of a page with the same text, when their count can't.
const CONTEXT_LINES = 3;

// The page's line that's in the generated line around the position,
// whole, the longest if several are: where its text starts in the page,
// plus the way in. With the same text on several lines of the page: the
// one as many in as there are copies in the generated code, if there are
// as many, else the one whose neighbors are the generated line's, if
// only one is; else none.
function byLine(
  code: string,
  position: { line: number; column: number },
  pageLines: Lines,
  codeLines: Lines,
): number | undefined {
  const n = position.line - 1;
  const lineStart = codeLines.lineStarts[n] ?? 0;
  const column = position.column - 1;
  const line = code.slice(
    lineStart,
    codeLines.lineStarts[n + 1] ?? code.length,
  );
  const whole = codeLines.contents[n] ?? "";
  const best = longestIn(line, column, whole, pageLines);
  if (!best) return;
  const { content, at } = best;
  const candidates = pageLines.byContent.get(content) ?? [];
  const into = column - at;
  const startOf = (i: number | undefined) =>
    i === undefined ? undefined : (pageLines.starts[i] ?? 0) + into;
  if (candidates.length === 1) return startOf(candidates[0]);
  // Copies of the same kind only, whole lines or text within lines, since
  // a line's text can be in a string too, as an example's code.
  const copies =
    content === whole
      ? (codeLines.byContent.get(content) ?? []).map(
          (i) => codeLines.starts[i] ?? 0,
        )
      : occurrencesOf(code, content);
  if (copies.length === candidates.length)
    return startOf(candidates[copies.indexOf(lineStart + at)]);
  const scores = candidates.map((i) => agreement(pageLines, i, codeLines, n));
  const top = Math.max(...scores);
  return top > 0 && scores.filter((score) => score === top).length === 1
    ? startOf(candidates[scores.indexOf(top)])
    : undefined;
}

// The longest of the page's lines in a line of code, around its column,
// so a line that holds a shorter one wins: its text, and where in the
// line it starts.
function longestIn(
  line: string,
  column: number,
  whole: string,
  pageLines: Lines,
): { content: string; at: number } | undefined {
  let best: { content: string; at: number } | undefined;
  for (const content of pageLines.byContent.keys()) {
    if (best && content.length <= best.content.length) continue;
    if (content.length < SHORT_LINE && content !== whole) continue;
    const at = line.lastIndexOf(content, column);
    if (at === -1 || at + content.length <= column) continue;
    best = { content, at };
  }
  return best;
}

// Svelte's code frame: each line `  7: <div>`, its leading tabs two
// spaces each, so the caret under the marked one counts columns in that
// text, not in `start`'s.
const FRAME_LINE = /^( *\d+): (.*)$/;
const FRAME_CARET = /^ *\^$/;

// Where in the page a preprocessor's thrown error is. Svelte's errors
// have a `start` and a `frame` in the code the preprocessor made, not the
// page, so the frame's marked line is found in the page as a type error's
// line is, told apart from its copies by the frame's lines around it;
// `undefined` when the page doesn't have it, or can't tell which.
function thrownAt(
  text: string,
  error: unknown,
): { line: number; column: number } | undefined {
  const start = positionOf(field(error, "start"));
  const frame = stringOf(error, "frame");
  if (!start || frame === undefined) return;
  const rows: { line: number; text: string; caret?: number }[] = [];
  // The number and its `: `, padded to one width, so the caret's column
  // is past it.
  let gutter = 0;
  for (const row of frame.split("\n")) {
    const numbered = FRAME_LINE.exec(row);
    const last = rows.at(-1);
    if (numbered) {
      gutter = (numbered[1] ?? "").length + 2;
      rows.push({ line: Number(numbered[1]), text: numbered[2] ?? "" });
    } else if (last && FRAME_CARET.test(row))
      last.caret = row.length - 1 - gutter;
  }
  const g = rows.findIndex((row) => row.line === start.line);
  const marked = rows[g];
  if (!marked) return;
  // The caret's column is the expanded line's, which `start` isn't.
  const column = marked.caret ?? start.column;
  const pageLines = linesOf(text);
  const best = longestIn(marked.text, column, marked.text.trim(), pageLines);
  if (!best) return;
  const candidates = pageLines.byContent.get(best.content) ?? [];
  const frameLines = linesOf(rows.map((row) => row.text).join("\n"));
  const scores = candidates.map((i) => agreement(pageLines, i, frameLines, g));
  const top = Math.max(...scores);
  const found =
    candidates.length === 1
      ? candidates[0]
      : top > 0 && scores.filter((score) => score === top).length === 1
        ? candidates[scores.indexOf(top)]
        : undefined;
  if (found === undefined) return;
  const offset = (pageLines.starts[found] ?? 0) + column - best.at;
  return createLocator(text).position(offset);
}

function occurrencesOf(text: string, part: string): number[] {
  const found: number[] = [];
  for (let i = text.indexOf(part); i !== -1; i = text.indexOf(part, i + 1))
    found.push(i);
  return found;
}

// How many lines either side of page line `p` and generated line `g`
// agree, up to `CONTEXT_LINES` each side, blank lines skipped, since a
// preprocessor adds and drops those.
function agreement(page: Lines, p: number, code: Lines, g: number): number {
  let score = 0;
  for (const step of [-1, 1]) {
    let i = p;
    let j = g;
    for (let k = 0; k < CONTEXT_LINES; k++) {
      do i += step;
      while (page.contents[i] === "");
      do j += step;
      while (code.contents[j] === "");
      const a = page.contents[i];
      if (a === undefined || a !== code.contents[j]) break;
      score++;
    }
  }
  return score;
}

// Where an offset in a page's component is in the page, as a line and
// column there, or `undefined` in code the page doesn't have.
export interface PageMap {
  text: string;
  place(
    offset: number,
  ): { offset: number; line: number; column: number } | undefined;
}

// Built on its first error, since most pages have none.
export function pageMapOf(page: Page): PageMap {
  let mapped:
    | {
        offsetOf: ReturnType<typeof pageOffsets>;
        locate: ReturnType<typeof createLocator>;
      }
    | undefined;
  return {
    text: page.text,
    place(offset) {
      mapped ??= {
        offsetOf: pageOffsets(page),
        locate: createLocator(page.text),
      };
      const at = mapped.offsetOf(offset);
      return at === undefined
        ? undefined
        : { offset: at, ...mapped.locate.position(at) };
    },
  };
}
