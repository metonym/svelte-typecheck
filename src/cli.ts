#!/usr/bin/env node
import { enableCompileCache } from "node:module";

// perf[node compile cache]: Node keeps each module's compiled code on
// disk, so a later run skips compiling it: 20 components checked in
// 51.9 ms, not 55.9, on Node 24.18. main.ts loads after it, so its
// graph is cached too.
enableCompileCache();
const { front, runArguments, SERVE, wantsDaemon } = await import("./main.ts");

// Help, the version and a usage error load only main.ts; a run loads
// run.ts, and the checker once its flags are right; a run handed to a
// daemon loads only the daemon's client.
const argv = process.argv.slice(2);
const command = argv.length === 1 ? argv[0] : undefined;
const daemon = () => import("./daemon.ts");
const here = () => import("./run.ts");
if (argv[0] === SERVE && argv[1]) {
  // A daemon `cli.ts` started for `--daemon`: it serves runs, and never
  // hands them on.
  const [{ serveDaemon }, { main }] = await Promise.all([daemon(), here()]);
  await serveDaemon(argv[1], main);
} else if (command === "start" || command === "stop" || command === "status") {
  process.exitCode = await (await daemon()).daemonCommand(command);
} else {
  const handOff = wantsDaemon(argv);
  const args = handOff ? runArguments(argv) : argv;
  const flags = await front(args);
  if (typeof flags === "number") process.exitCode = flags;
  else if (handOff) {
    const { runThroughDaemon } = await daemon();
    process.exitCode = await runThroughDaemon(args, async () =>
      (await here()).run(flags),
    );
  } else process.exitCode = await (await here()).run(flags);
}
