import { shimText } from "./shim-text.ts" with { type: "macro" };

// A branch per file, since a macro runs at bundle time and takes only a
// literal argument.
export function shim(file: "shims.d.ts" | "svelte3-elements.d.ts"): string {
  return file === "shims.d.ts"
    ? shimText("shims.d.ts")
    : shimText("svelte3-elements.d.ts");
}
