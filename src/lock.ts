// One run at a time in an output folder. Two runs on one project (an
// editor's task and a pre-commit hook, a monorepo's tasks) would otherwise
// clear or rewrite the generated code while the other's checker reads it.
// The lock is a file beside the folder, as clearing moves the folder
// aside: made with "wx", which fails while another run holds it.
import { readFileSync, unlinkSync } from "node:fs";
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";

import { codeOf, isRecord } from "./unknown.ts";

// A run touches its lock this often, so a waiting run on another host,
// which can't see its process, still knows it runs.
const HEARTBEAT_MS = 5000;
// A lock not touched for this long is a stopped run's, wherever it ran.
// invariant: well above HEARTBEAT_MS, so a late tick doesn't look like
// a stop.
const STALE_MS = 30_000;
// A run held this long is stuck, so the next one goes ahead.
const LONGEST_RUN_MS = 10 * 60_000;
// The wait between looks doubles up to this, so a waiting run sees the
// lock freed within a fifth of a second.
const MAX_POLL_MS = 200;

interface Holder {
  pid: number;
  host: string;
  started: number;
}

// With what each lock says, so exit removes only its own, never one
// another run took over.
const held = new Map<string, string>();
let exitHook = false;

// Beside `outDir`, since clearing moves the folder aside; a dot file, so
// no glob enters it.
export const lockPathOf = (outDir: string): string =>
  join(dirname(outDir), `.${basename(outDir)}.lock`);

// One try, out of the loop so it waits on just the outcome: made, taken
// over from a holder that's gone, held by a live one, or denied while
// Windows deletes the last one.
async function tryLock(
  path: string,
  content: string,
  retryDenied: boolean,
): Promise<"made" | "taken over" | "held" | "denied"> {
  try {
    const file = await open(path, "wx");
    try {
      await file.writeFile(content);
    } finally {
      await file.close();
    }
    return "made";
  } catch (error) {
    const code = codeOf(error);
    // Windows can't make a file while the last one's delete is pending.
    if (code === "EPERM" && process.platform === "win32" && retryDenied)
      return "denied";
    if (code !== "EEXIST") throw error;
  }
  return (await takeOver(path)) ? "taken over" : "held";
}

// The run must call the release when it's done, error or not. A process
// that exits drops its locks; one killed leaves its lock, which the next
// run sees is a dead process's.
export async function lockOutDir(outDir: string): Promise<() => Promise<void>> {
  const path = lockPathOf(outDir);
  await mkdir(dirname(path), { recursive: true });
  const content = JSON.stringify({
    pid: process.pid,
    host: hostname(),
    started: Date.now(),
  } satisfies Holder);
  let wait = 5;
  let denied = 0;
  for (;;) {
    // eslint-disable-next-line eslint/no-await-in-loop -- one try at a time, until it's free
    const outcome = await tryLock(path, content, denied < 100);
    if (outcome === "made") break;
    if (outcome === "taken over") continue;
    if (outcome === "denied") denied++;
    // eslint-disable-next-line eslint/no-await-in-loop -- as above
    await sleep(wait);
    if (outcome === "held") wait = Math.min(wait * 2, MAX_POLL_MS);
  }

  held.set(path, content);
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => {
      for (const [lock, ours] of held) releaseSync(lock, ours);
    });
  }
  const heartbeat = setInterval(() => {
    const now = new Date();
    utimes(path, now, now).catch(() => {});
  }, HEARTBEAT_MS);
  heartbeat.unref();
  return async () => {
    clearInterval(heartbeat);
    held.delete(path);
    // Not another run's, which took over this one as stopped.
    if ((await readFile(path, "utf-8").catch(() => undefined)) === content)
      await rm(path, { force: true }).catch(() => {});
  };
}

// Only a stopped run's lock goes: its process is gone, it wasn't touched
// for `STALE_MS`, or it's held past `LONGEST_RUN_MS`. True when the
// caller should try for the lock again at once.
async function takeOver(path: string): Promise<boolean> {
  const [text, stats] = await Promise.all([
    readFile(path, "utf-8").catch(() => undefined),
    stat(path).catch(() => undefined),
  ]);
  // Released since: try again.
  if (text === undefined || !stats) return true;
  const holder = parse(text);
  const now = Date.now();
  const stopped =
    now - stats.mtimeMs > STALE_MS ||
    (holder !== undefined &&
      (now - holder.started > LONGEST_RUN_MS ||
        (holder.host === hostname() && !alive(holder.pid))));
  if (!stopped) return false;
  // Moved aside, then read: another run waiting can take over first and
  // make its own lock, which this run must not delete.
  const aside = `${path}.stale-${process.pid}-${now}`;
  try {
    await rename(path, aside);
  } catch {
    return true;
  }
  const moved = await readFile(aside, "utf-8").catch(() => undefined);
  if (moved !== undefined && moved !== text)
    await rename(aside, path).catch(() => {});
  else await rm(aside, { force: true }).catch(() => {});
  return true;
}

function parse(text: string): Holder | undefined {
  try {
    const holder: unknown = JSON.parse(text);
    if (!isRecord(holder)) return undefined;
    const { pid, host, started } = holder;
    return typeof pid === "number" &&
      typeof host === "string" &&
      typeof started === "number"
      ? { pid, host, started }
      : undefined;
  } catch {
    // Half-written, as a run writes it right after making it.
    return undefined;
  }
}

// Signal 0 checks without sending anything.
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Another user's process, which this one can't signal.
    return codeOf(error) === "EPERM";
  }
}

function releaseSync(path: string, content: string): void {
  try {
    if (readFileSync(path, "utf-8") === content) unlinkSync(path);
  } catch {
    // Gone already.
  }
}

const sleep = (ms: number) =>
  new Promise<void>((done) => {
    setTimeout(done, ms);
  });
