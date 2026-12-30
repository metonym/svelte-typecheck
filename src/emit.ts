import {
  isReference,
  isRunesMode,
  parse,
  parseModule,
  SKIP,
  walk,
} from "svelte-ast";
import type {
  Expression,
  Identifier,
  Program,
  SequenceExpression,
  SimpleCallExpression,
  StringLiteral,
  VariableDeclarator,
} from "svelte-ast";
import { analyzeScopes, type Scopes } from "svelte-ast/scope";
import type { AST } from "svelte-ast/walk";

import {
  isKitErrorFile,
  isKitRouteFile,
  kitPropType,
  kitRuneProp,
} from "./kit.ts";
import { Output } from "./output.ts";
import { field } from "./unknown.ts";

// Turns a component into TypeScript (or JS with JSDoc, for a component
// without `lang="ts"`) that a type checker can read, the way svelte2tsx
// does: the instance script becomes a `$$render` function, the markup an
// `async () => {}` inside it, and the component the default export, typed
// from what `$$render` returns. The `$$check` helpers it calls are
// declared in `shims.d.ts`, and `svelteHTML` in
// svelte's `svelte-html.d.ts`.

const TS_LANG = /^(ts|typescript)$/;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const OWNS_TEMPLATE = /@(typedef|callback)\b/;
const JSDOC_BLOCK = /\/\*\*[\s\S]*?\*\//g;
const CALL_PARENS = /\s*\(\s*\)$/;
const JSDOC_LINE_START = /^\s*\/?\*+\s?/;
const JSDOC_END = /\s*\*\/\s*$/;
const USES_ALL_PROPS = /\$\$(restProps|props)\b/;
const WHITESPACE = /\s/;
// A legacy component's own names, each declared only where the source
// uses it, since otherwise it's a symbol the checker makes for
// every component.
const LEGACY_NAMES: [RegExp, string][] = [
  [/\$\$props(?![\w$])/, "let $$props = $$check.props();"],
  [/\$\$restProps(?![\w$])/, "let $$restProps = $$check.props();"],
  [/\$\$slots(?![\w$])/, "let $$slots = $$check.any(0);"],
];

const RUNES = new Set(
  "$state $derived $props $bindable $effect $inspect $host".split(" "),
);
const TYPING_INTERFACES = new Set(["$$Props", "$$Events", "$$Slots"]);
// compat: svelte2tsx passes these as numbers when their text is numeric.
const NUMBER_ATTRIBUTES = new Set(
  "aria-colcount aria-colindex aria-colspan aria-level aria-posinset aria-rowcount aria-rowindex aria-rowspan aria-setsize aria-valuemax aria-valuemin aria-valuenow results span marginheight marginwidth maxlength minlength currenttime defaultplaybackrate volume high low optimum start size border cols rows colspan rowspan tabindex".split(
    " ",
  ),
);

// Bare when it can be, so a key reads as a message prints it.
const keyOf = (name: string) =>
  IDENTIFIER.test(name) ? name : JSON.stringify(name);

/**
 * A generated `$$bindings` check for a component's `bind:`, and
 * the directive.
 */
interface BindingCheck {
  /** The check, as generated offsets. */
  start: number;
  end: number;
  /** The directive, as source offsets. */
  from: number;
  to: number;
}

/** A generated `$name` declaration, and the source's `$name` uses. */
interface StoreDeclaration {
  /** The declaration, as generated offsets. */
  start: number;
  end: number;
  name: string;
  /** Source offsets of `$name`. */
  uses: number[];
}

export interface EmitOptions {
  /** A new specifier for an import that leaves the workspace, if any. */
  rewriteImport?: (specifier: string) => string | undefined;
  /** Svelte's major version: Svelte 3 types a component as a class. */
  svelte?: number;
  /** The file's name, for SvelteKit's route components: `+page.svelte`. */
  basename?: string;
  /** Whether a JS component's types are checked (`checkJs`). Default `true`. */
  checkJs?: boolean;
}

/** A `generics` parameter, its offsets in the attribute's text. */
interface GenericParam {
  start: number;
  end: number;
  name: string;
  isConst: boolean;
  constraint?: string | undefined;
  fallback?: string | undefined;
}

const GENERICS_HEAD = "function $$generics<";
const LEADING_NAME = /^\s*(?:const\s+)?([$\w]+)/;

// `generics="T extends A = B, U"` as its parameters, read by the TS
// parser, so a comma or `=>` in a constraint doesn't split it. Generics
// that don't parse come back as one parameter over the whole text, so
// TypeScript reports their syntax errors there, as svelte-check does.
function parseGenerics(generics: string): {
  params: GenericParam[];
  parsed: boolean;
} {
  const code = `${GENERICS_HEAD}${generics}\n>() {}`;
  const whole = () => ({
    params: [
      {
        start: 0,
        end: generics.length,
        name: generics.match(LEADING_NAME)?.[1] ?? "",
        isConst: false,
      },
    ],
    parsed: false,
  });
  let declaration;
  try {
    declaration = parseModule(code, { typescript: true }).body[0];
  } catch {
    return whole();
  }
  const list =
    declaration?.type === "FunctionDeclaration"
      ? declaration.typeParameters
      : undefined;
  // A `>` in the text closes the list early.
  if (list?.end !== GENERICS_HEAD.length + generics.length + 2) return whole();
  const text = (node: { start: number; end: number } | null) =>
    node ? code.slice(node.start, node.end) : undefined;
  const params = list.params.map((p) => ({
    start: p.start - GENERICS_HEAD.length,
    end: p.end - GENERICS_HEAD.length,
    name: p.name,
    isConst: Boolean(p.const),
    constraint: text(p.constraint ?? null),
    fallback: text(p.default ?? null),
  }));
  return { params, parsed: true };
}

// compat: JSDoc spells `generics="T extends A = B, U"` as
// `@template {A} [T=B]`, `@template U`.
function jsdocTemplates(params: GenericParam[]) {
  return params.map(({ name, isConst, constraint, fallback }) => {
    const modifier = isConst ? "const " : "";
    return ` * @template ${constraint ? `{${constraint}} ` : ""}${fallback ? `[${modifier}${name}=${fallback}]` : `${modifier}${name}`}`;
  });
}

const JSDOC_TYPE = /@type\b/;
const JSDOC_TAG = /(?:^|\n)[ \t]*(?:\*[ \t]*)?@(\w+)/g;
// compat: the tags a `@typedef` or `@callback` reads after it. A
// `@typedef` reads tags only when it has no type or `{object}`, and then
// a `@type` is its own.
const TYPEDEF_CHILDREN: Record<string, RegExp> = {
  typedef: /^(property|prop|type)$/,
  callback: /^(param|arg|argument|returns?)$/,
};
const TYPEDEF_READS_TAGS =
  /^@typedef\s+(?:\{\s*[Oo]bject(?:\[\])?\s*\}|[^{\s])/;

// `others` says whether the block holds any other tag, such as a `@type`
// for the declaration below it, since those stay in place while the
// owned tags move.
function typedefTags(block: string, offset: number) {
  const close = block.length - 2;
  const tags = [...block.slice(3, close).matchAll(JSDOC_TAG)].map((m) => ({
    name: m[1] ?? "",
    at: 3 + (m.index ?? 0) + m[0].length - (m[1] ?? "").length - 1,
  }));
  const owned: [number, number][] = [];
  let others = false;
  let parent = "";
  for (const [i, { name, at }] of tags.entries()) {
    if (name === "callback") parent = name;
    else if (name === "typedef")
      parent = TYPEDEF_READS_TAGS.test(block.slice(at)) ? name : "";
    else if (name !== "template" && !TYPEDEF_CHILDREN[parent]?.test(name)) {
      parent = "";
      others = true;
      continue;
    }
    owned.push([offset + at, offset + (tags[i + 1]?.at ?? close)]);
  }
  return { owned, others };
}

const FUNCTION =
  /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|MethodDefinition|PropertyDefinition)$/;

// svelte2tsx infers a prop's type from its default, so this infers
// the same.
function typeOfDefault(init: Expression, source: string): string {
  if (init.type === "TSAsExpression")
    return source.slice(init.typeAnnotation.start, init.typeAnnotation.end);
  if (init.type === "Literal") {
    if (typeof init.value === "string") return "string";
    if (typeof init.value === "number") return "number";
    if (typeof init.value === "boolean") return "boolean";
    return "any";
  }
  if (init.type === "Identifier" && init.name !== "undefined")
    return `typeof ${init.name}`;
  if (init.type === "ArrowFunctionExpression") return "Function";
  if (init.type === "ObjectExpression") return "Record<string, any>";
  if (init.type === "ArrayExpression") return "any[]";
  return "any";
}

// Runes mode declares props with `let { … } = $props()`, so that
// declarator marks them.
function propsDeclaratorOf(
  s: Program["body"][number],
): VariableDeclarator | undefined {
  if (s.type !== "VariableDeclaration") return;
  return s.declarations.find(
    (d) =>
      d.init?.type === "CallExpression" &&
      d.init.callee.type === "Identifier" &&
      d.init.callee.name === "$props",
  );
}

// Not a Fragment, since it's the one svelte-ast node without offsets.
type AnyNode = Exclude<AST.SvelteNode, AST.Fragment>;

/** TypeScript-only syntax in a JS script, as TypeScript reports it. */
export interface TsInJs {
  /** The source offset TypeScript reports it at. */
  at: number;
  code: string;
  message: string;
}

// compat: as svelte2tsx parses a component: when a script doesn't parse,
// the markup is parsed with the scripts left out, and the scripts with
// TypeScript's grammar, so a JS script with TypeScript in it is still
// typed. A script that isn't TypeScript either, or markup that doesn't
// parse, throws the parser's error.
function parseComponent(source: string): {
  ast: AST.Root;
  tsInJs: TsInJs[];
} {
  const parsed = parseComponentSource(source);
  includeLeadingCasts(parsed.ast.fragment, source);
  return parsed;
}

const LEADING_CAST =
  /\/\*\*(?:(?!\*\/)[\s\S])*@(?:type|satisfies)\b(?:(?!\*\/)[\s\S])*\*\/\s*$/;
const TEMPLATE_EXPRESSIONS = ["expression", "test"];

// A JSDoc cast in markup, `{/** @type {T} *\/ (value).x}`, comes before
// the expression's start, the parenthesis, so code copied from the start
// would drop it. Each template expression starts at its cast instead, as
// svelte2tsx keeps it.
function includeLeadingCasts(node: unknown, source: string): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) includeLeadingCasts(child, source);
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (!value || typeof value !== "object" || key === "parent") continue;
    if (TEMPLATE_EXPRESSIONS.includes(key)) {
      const start: unknown = Reflect.get(value, "start");
      if (typeof start === "number" && source[start] === "(") {
        const cast = LEADING_CAST.exec(
          source.slice(Math.max(0, start - 1000), start),
        );
        if (cast) Reflect.set(value, "start", start - cast[0].length);
      }
      continue;
    }
    includeLeadingCasts(value, source);
  }
}

function parseComponentSource(source: string): {
  ast: AST.Root;
  tsInJs: TsInJs[];
} {
  try {
    return { ast: parse(source, { css: false }), tsInJs: [] };
  } catch (error) {
    if (!field(error, "start")) throw error;
    const ast = parse(source, { css: false, script: false });
    const tsInJs: TsInJs[] = [];
    for (const script of [ast.instance, ast.module]) {
      if (!script) continue;
      const { start, end } = script.content;
      let program: AnyNode;
      try {
        // Spaces keep the offsets the component's.
        program = parseModule(" ".repeat(start) + source.slice(start, end), {
          typescript: true,
        });
      } catch {
        throw error;
      }
      program.start = start;
      program.end = end;
      script.content = program;
      tsInJs.push(...typescriptOnly(program));
    }
    return { ast, tsInJs };
  }
}

const TS_ONLY: Record<string, [code: string, message: string]> = {
  TSTypeAnnotation: [
    "TS8010",
    "Type annotations can only be used in TypeScript files.",
  ],
  TSAsExpression: [
    "TS8016",
    "Type assertion expressions can only be used in TypeScript files.",
  ],
  TSSatisfiesExpression: [
    "TS8037",
    "Type satisfaction expressions can only be used in TypeScript files.",
  ],
  TSNonNullExpression: [
    "TS8013",
    "Non-null assertions can only be used in TypeScript files.",
  ],
  TSInterfaceDeclaration: [
    "TS8006",
    "'interface' declarations can only be used in TypeScript files.",
  ],
  TSEnumDeclaration: [
    "TS8006",
    "'enum' declarations can only be used in TypeScript files.",
  ],
  TSTypeAliasDeclaration: [
    "TS8008",
    "Type aliases can only be used in TypeScript files.",
  ],
  TSTypeParameterDeclaration: [
    "TS8004",
    "Type parameter declarations can only be used in TypeScript files.",
  ],
  TSTypeParameterInstantiation: [
    "TS8011",
    "Type arguments can only be used in TypeScript files.",
  ],
};

// compat: where TypeScript reports a JS file's TypeScript syntax: the
// type, the name, or the node.
function typescriptOnly(program: AST.SvelteNode): TsInJs[] {
  const found: TsInJs[] = [];
  walk(program, {
    enter(node) {
      if (
        (node.type === "ImportDeclaration" && node.importKind === "type") ||
        (node.type === "ExportNamedDeclaration" && node.exportKind === "type")
      ) {
        const keyword = node.type === "ImportDeclaration" ? "import" : "export";
        found.push({
          at: node.start,
          code: "TS8006",
          message: `'${keyword} type' declarations can only be used in TypeScript files.`,
        });
        return SKIP;
      }
      const ts = TS_ONLY[node.type];
      if (!ts) return;
      const at =
        startOf(node, "id") ??
        startOf(node, "typeAnnotation") ??
        startOf(node, "params") ??
        ("start" in node ? node.start : 0);
      found.push({ at, code: ts[0], message: ts[1] });
      // An assertion's expression can hold more; a type can't.
      return node.type === "TSNonNullExpression" ||
        node.type === "TSAsExpression" ||
        node.type === "TSSatisfiesExpression"
        ? undefined
        : SKIP;
    },
  });
  return found;
}

// TypeScript's own nodes keep their offsets in different fields, so the
// first one present is read without knowing the node's type.
function startOf(node: object, key: string): number | undefined {
  const value: unknown = Reflect.get(node, key);
  const first: unknown = Array.isArray(value) ? value[0] : value;
  if (typeof first !== "object" || first === null) return undefined;
  const start: unknown = Reflect.get(first, "start");
  return typeof start === "number" ? start : undefined;
}

// Found because `createEventDispatcher(…)` types the events a
// component sends.
function isDispatcherCall(
  init: Expression | null | undefined,
): init is SimpleCallExpression {
  return (
    init?.type === "CallExpression" &&
    init.callee.type === "Identifier" &&
    init.callee.name === "createEventDispatcher"
  );
}

// spec: an export's name may be a string, as in `export { a as "b c" }`.
function nameOf(name: Identifier | StringLiteral): string {
  return name.type === "Identifier" ? name.name : name.value;
}

// Only some declarations have a name: a function's, a class's, a type's.
function declaredName(declaration: object): string | undefined {
  const id: unknown = Reflect.get(declaration, "id");
  if (typeof id !== "object" || id === null) return undefined;
  const name: unknown = Reflect.get(id, "name");
  return typeof name === "string" ? name : undefined;
}

/** A component as TypeScript, with what the checks after it need. */
export interface Emitted {
  out: Output;
  isTs: boolean;
  lang: string;
  tsInJs: TsInJs[];
  userSyntax: boolean;
  reactive: [number, number][];
  transitions: [number, number][];
  repeatedKeys: [number, number][];
  storeDeclarations: StoreDeclaration[];
  bindingChecks: BindingCheck[];
}

export function emit(
  source: string,
  {
    rewriteImport,
    svelte = 5,
    basename = "",
    checkJs = true,
  }: EmitOptions = {},
): Emitted {
  type Node = AnyNode;
  const { ast, tsInJs } = parseComponent(source);
  const scopes: Scopes = analyzeScopes(ast);
  const out = new Output(source);
  const instance = ast.instance;
  const module = ast.module;
  const lang = [instance, module].some((script) =>
    script?.attributes?.some(
      (a) => a.name === "lang" && TS_LANG.test(textOf(a)),
    ),
  )
    ? "ts"
    : "js";
  // TypeScript in a JS component: TypeScript reports it, which a checker
  // treats as a syntax error that stops it, so it's typed as TS and the
  // errors come from `tsInJs`.
  const isTs = lang === "ts" || tsInJs.length > 0;
  // Typed as TS, it's checked as TS; a JS component is only with `checkJs`.
  if (tsInJs.length > 0 && !checkJs) out.raw("// @ts-nocheck\n");
  let uid = 0;
  // The checks after emit drop some of TypeScript's errors in `$:`
  // statements and transition directives, so they need these ranges.
  const reactive: [number, number][] = [];
  const transitions: [number, number][] = [];
  // An element's repeated `on:`s repeat their keys in its object, so the
  // checks after emit drop TypeScript's duplicate-key error there.
  const repeatedKeys: [number, number][] = [];
  const slots = new Map<string, Node[]>();
  // Each forwarded event's type: an element's DOM event, or `any` when
  // only a component's `on:` names it.
  const forwarded = new Map<string, string>();
  // compat: Svelte 5 compiles runes components to functions, typed
  // by `$props()`.
  const runes = svelte >= 5 && isRunesMode(source);
  const bindingChecks: BindingCheck[] = [];

  function textOf(attribute: AST.Attribute): string {
    const value = Array.isArray(attribute.value)
      ? attribute.value[0]
      : attribute.value;
    return typeof value === "object" && value.type === "Text" ? value.data : "";
  }

  const idsOf = (
    pattern: AST.SvelteNode | null | undefined,
    ids: string[] = [],
  ): string[] => {
    if (!pattern) return ids;
    if (pattern.type === "Identifier") ids.push(pattern.name);
    else if (pattern.type === "ObjectPattern")
      for (const p of pattern.properties)
        idsOf(p.type === "RestElement" ? p.argument : p.value, ids);
    else if (pattern.type === "ArrayPattern")
      for (const e of pattern.elements) idsOf(e, ids);
    else if (pattern.type === "AssignmentPattern") idsOf(pattern.left, ids);
    else if (pattern.type === "RestElement") idsOf(pattern.argument, ids);
    return ids;
  };

  // --- Module script and the instance script's imports, at the top level.

  const copyStatement = (s: Program["body"][number]) => {
    const from = "source" in s ? s.source : null;
    const spec = from?.value;
    const next = typeof spec === "string" ? rewriteImport?.(spec) : undefined;
    if (from == null || next === undefined) return out.copy(s.start, s.end);
    out.copy(s.start, from.start);
    out.from(from.start, () => out.raw(JSON.stringify(next)));
    return out.copy(from.end, s.end);
  };
  if (module) {
    let at = module.content.start;
    for (const s of module.content.body) {
      out.copy(at, s.start);
      copyStatement(s);
      at = s.end;
    }
    out.copy(at, module.content.end).raw("\n");
  }
  const body = instance?.content.body ?? [];
  // compat: Svelte 5's `await` at the instance script's top level makes
  // `$$render` async.
  let topLevelAwait = false;
  if (svelte >= 5)
    for (const s of body)
      walk(s, {
        enter(node) {
          if (node.type === "AwaitExpression") topLevelAwait = true;
          return FUNCTION.test(node.type) ? SKIP : undefined;
        },
      });
  // The comments above each import move with it, as in svelte2tsx, since
  // a `@ts-expect-error` there applies to it. A JSDoc block that moves to
  // the top level on its own (a `@typedef` or `@template`) is left to that.
  const importComments: [number, number][] = [];
  let previousEnd = instance?.content.start ?? 0;
  for (const s of body) {
    if (s.type === "ImportDeclaration") {
      let at = previousEnd;
      for (const m of source.slice(at, s.start).matchAll(JSDOC_BLOCK)) {
        if (!OWNS_TEMPLATE.test(m[0]) && !m[0].includes("@template")) continue;
        const start = previousEnd + (m.index ?? 0);
        out.copy(at, start);
        at = start + m[0].length;
      }
      out.copy(at, s.start);
      importComments.push([previousEnd, s.start]);
      copyStatement(s).raw("\n");
    }
    previousEnd = s.end;
  }

  // --- svelte2tsx's typing interfaces: `$$Props`, `$$Events`, `$$Slots`.

  const typed = new Set<string>();
  // An error in checking `$$Props` points at its declaration, so the
  // check's code maps here.
  let propsDeclaredAt = 0;
  for (const s of body) {
    const d = s.type === "ExportNamedDeclaration" ? s.declaration : s;
    if (
      (d?.type === "TSInterfaceDeclaration" ||
        d?.type === "TSTypeAliasDeclaration") &&
      TYPING_INTERFACES.has(d.id?.name)
    ) {
      typed.add(d.id.name);
      if (d.id.name === "$$Props") propsDeclaredAt = d.id.start;
    }
  }
  const strictEvents =
    typed.has("$$Events") ||
    instance?.attributes?.some((a) => a.name === "strictEvents");

  // --- Generics: `generics="…"` in TS, `@template` blocks in JS. TS 7 reads
  // only the JSDoc block right above a function, so merge the tags into one.

  // Moved out of the instance script, so its copy leaves them out.
  const templateBlocks: [number, number][] = [];
  // True when `generics` don't parse, since then the syntax errors are
  // the user's.
  let userSyntax = false;
  // Only in TS: from `generics="…"` and `$$Generic`.
  const typeParams: string[] = [];
  const typeParamNames: string[] = [];
  // Each type parameter, its source text mapped, so an error in one (a
  // constraint naming a missing type) is reported where it's written.
  // Only `$$render` uses it, so each error is reported once.
  const typeParamWriters: (() => void)[] = [];
  // `type T = $$Generic<C>` statements become type parameters, so the
  // instance script's copy skips them.
  const genericAliases = new Set<Program["body"][number]>();
  if (instance && isTs)
    for (const s of body) {
      if (s.type !== "TSTypeAliasDeclaration") continue;
      const ref = s.typeAnnotation;
      if (
        ref.type !== "TSTypeReference" ||
        ref.typeName.type !== "Identifier" ||
        ref.typeName.name !== "$$Generic"
      )
        continue;
      genericAliases.add(s);
      const arg = ref.typeArguments?.params[0];
      typeParams.push(
        arg
          ? `${s.id.name} extends ${source.slice(arg.start, arg.end)}`
          : s.id.name,
      );
      typeParamNames.push(s.id.name);
      // Unmapped, since svelte-check reports no error in a
      // `$$Generic` constraint.
      const param = typeParams[typeParams.length - 1] ?? "";
      typeParamWriters.push(() => out.raw(param));
    }
  let generics = "";
  // Only in JS, written right above `$$render`, since TS 7 reads only the
  // JSDoc block right above a function.
  let templateDoc = "";
  // In JS, `generics="…"` as type parameters and `@template` tags, for the
  // component's type. `@template` alone doesn't make the component
  // generic, as in svelte-check.
  const jsGenerics: { params: string[]; names: string[]; tags: string[] } = {
    params: [],
    names: [],
    tags: [],
  };
  if (instance) {
    const tags: string[] = [];
    const attr = instance.attributes.find((a) => a.name === "generics");
    const attrText = attr ? textOf(attr) : "";
    const value = Array.isArray(attr?.value) ? attr.value[0] : attr?.value;
    // Mapped only when the value is the source text as written: no
    // entity like `&gt;` decoded.
    const base =
      typeof value === "object" &&
      source.slice(value.start, value.end) === attrText
        ? value.start
        : undefined;
    const parsedGenerics = attr ? parseGenerics(attrText) : undefined;
    const params = parsedGenerics?.params ?? [];
    userSyntax = parsedGenerics?.parsed === false;
    if (attr && isTs) {
      const spans = params.map(({ start, end }) => [start, end] as const);
      typeParams.unshift(
        ...spans.map(([start, end]) => attrText.slice(start, end)),
      );
      typeParamNames.unshift(...params.map(({ name }) => name));
      typeParamWriters.unshift(
        ...spans.map(
          ([start, end]) =>
            () =>
              base === undefined
                ? out.raw(attrText.slice(start, end))
                : out.copy(base + start, base + end),
        ),
      );
    } else if (attr) {
      tags.push(...jsdocTemplates(params));
      if (parsedGenerics?.parsed) {
        jsGenerics.params = params.map(({ start, end }) =>
          attrText.slice(start, end),
        );
        jsGenerics.names = params.map(({ name }) => name);
        jsGenerics.tags = jsdocTemplates(params);
      }
    }
    const text = source.slice(instance.content.start, instance.content.end);
    for (const m of text.matchAll(JSDOC_BLOCK)) {
      const start = instance.content.start + (m.index ?? 0);
      // A `@typedef` or `@callback` (which owns its `@template`) moves to the
      // top level, where TS 7 lets the component's `@template` see it.
      if (OWNS_TEMPLATE.test(m[0])) {
        const { owned, others } = typedefTags(m[0], start);
        // Its other tags, such as a `@type`, stay on the declaration
        // below, as in svelte2tsx, which leaves the block in place.
        if (others) {
          templateBlocks.push(...owned);
          // Each tag starts its own ` * ` line: TS 7 skips a tag on a
          // line with no `*`.
          out.raw("/**");
          for (const [s, e] of owned) out.raw("\n * ").copy(s, e);
          out.raw("\n */\n;\n");
          continue;
        }
        templateBlocks.push([start, start + m[0].length]);
        out.copy(start, start + m[0].length).raw("\n;\n");
        continue;
      }
      if (!m[0].includes("@template")) continue;
      templateBlocks.push([start, start + m[0].length]);
      for (const line of m[0].split("\n"))
        if (line.includes("@template"))
          tags.push(
            ` * ${line.replace(JSDOC_LINE_START, "").replace(JSDOC_END, "")}`,
          );
      // The rest of the block (its description) stays where it was.
    }
    if (tags.length > 0 && !isTs)
      templateDoc = `/**\n${tags.join("\n")}\n */\n`;
  }
  if (typeParams.length > 0) generics = `<${typeParams.join(", ")}>`;

  // --- Stores: `$name` is declared right after `name`, or at the start.

  // compat: in Svelte 5's `<script module>`, a rune's name is the rune even
  // when the instance script has a variable that `$name` could subscribe to.
  const isModuleRune = ({ name, start }: { name: string; start: number }) =>
    svelte >= 5 &&
    RUNES.has(name) &&
    module != null &&
    module.start <= start &&
    start < module.end;
  const storeAfter = new Map<number, string[]>();
  const storeAtStart: string[] = [];
  const seenStores = new Set<string>();
  const storeUses = new Map<string, number[]>();
  for (const scope of [scopes.instance, scopes.module])
    for (const b of scope?.declarations?.values() ?? [])
      for (const r of b.references) {
        if (!r.store || isModuleRune(r.node)) continue;
        storeUses.set(b.name, [...(storeUses.get(b.name) ?? []), r.node.start]);
        if (seenStores.has(b.name)) continue;
        seenStores.add(b.name);
        const decl = b.declaration;
        const top =
          scope === scopes.instance && b.kind !== "import"
            ? body.find(
                (s) =>
                  decl.type !== "Fragment" &&
                  s.start <= decl.start &&
                  decl.end <= s.end,
              )
            : undefined;
        if (top)
          storeAfter.set(top.end, [...(storeAfter.get(top.end) ?? []), b.name]);
        else storeAtStart.push(b.name);
      }
  // A generated `$name` declaration checks that `name` is a store; the
  // checks after emit need it, since svelte-check reports that error at
  // each use.
  const storeDeclarations: StoreDeclaration[] = [];
  const declareStore = (name: string) => {
    const start = out.code.length;
    out.raw(`let $${name} = $$check.store(${name});`);
    storeDeclarations.push({
      start,
      end: out.code.length,
      name,
      uses: storeUses.get(name) ?? [],
    });
  };

  // --- Markup.

  const isStatic = (value: AST.Attribute["value"]) =>
    value === true ||
    (Array.isArray(value) ? value : [value]).every((p) => p.type === "Text");
  const attrValue = (value: AST.Attribute["value"]) => {
    if (value === true) return out.raw("true");
    const parts = Array.isArray(value) ? value : [value];
    const [first] = parts;
    if (parts.length === 1 && first?.type === "ExpressionTag")
      return out
        .raw("(")
        .copy(first.expression.start, first.expression.end)
        .raw(")");
    if (isStatic(value))
      return out.from(first?.start ?? 0, () =>
        out.raw(
          JSON.stringify(
            parts.map((p) => (p.type === "Text" ? p.data : "")).join(""),
          ),
        ),
      );
    out.raw("`");
    for (const p of parts) {
      if (p.type === "Text")
        out.raw(p.data.replace(/[`\\]|\$\{/g, (c: string) => `\\${c}`));
      else out.raw("${").copy(p.expression.start, p.expression.end).raw("}");
    }
    return out.raw("`");
  };
  const key = (attribute: { start: number }, name: string) =>
    out.from(attribute.start, () => out.raw(JSON.stringify(name))).raw(":");
  const nameAt = (attribute: { start: number }) =>
    source.indexOf(":", attribute.start) + 1;
  const expression = (node: { start: number; end: number }) =>
    out.raw("(").copy(node.start, node.end).raw(")");

  // compat: an action's, transition's or animation's call,
  // `name(element, …extra, value)`. An error about the element points at
  // the name, after the colon, as svelte-check reports it.
  const directiveCall = (
    a: AST.UseDirective | AST.TransitionDirective | AST.AnimateDirective,
    tag: string,
    extra = "",
  ) => {
    const at = nameAt(a);
    out.copy(at, at + a.name.length);
    out.from(at, () => out.raw(`(svelteHTML.mapElementTag(${tag})${extra}`));
    if (a.expression) out.raw(",").copy(a.expression.start, a.expression.end);
    out.raw(")");
  };

  // After the element, since they aren't attributes.
  const directives = (
    node: AST.ElementLike,
    elementId: string,
    tag: string,
  ) => {
    for (const a of node.attributes) {
      if (a.type === "BindDirective") {
        if (a.name === "this")
          out
            .copy(a.expression.start, a.expression.end)
            .raw(` = ${elementId};`);
        else if (!isGetSet(a.expression)) widen(a.expression);
      } else if (a.type === "ClassDirective") expression(a.expression).raw(";");
      else if (a.type === "StyleDirective") {
        if (a.value === true) {
          const at = nameAt(a);
          out.copy(at, at + a.name.length).raw(";");
        } else attrValue(a.value).raw(";");
      } else if (a.type === "AnimateDirective") {
        out.raw("$$check.animation(");
        directiveCall(a, tag, ",$$check.move");
        out.raw(");");
      } else if (a.type === "TransitionDirective") {
        transitions.push([a.start, a.end]);
        out.raw("$$check.transition(");
        directiveCall(a, tag);
        out.raw(");");
      }
    }
  };

  // compat: svelte2tsx writes `{name}` as a shorthand property.
  const shorthandOf = (a: AST.Attribute): Identifier | undefined => {
    const value = Array.isArray(a.value) ? a.value[0] : a.value;
    return source[a.start] === "{" &&
      typeof value === "object" &&
      value.type === "ExpressionTag" &&
      value.expression.type === "Identifier"
      ? value.expression
      : undefined;
  };
  // A slot's name writes nothing, nor does a `data-` attribute with no
  // expression, since any value goes.
  const writesNothing = (a: Node, inComponent: boolean) =>
    a.type === "Attribute" &&
    ((inComponent && a.name === "slot") ||
      (a.name.startsWith("data-") && isStatic(a.value)));
  const elementAttribute = (a: Node, inComponent: boolean) => {
    if (writesNothing(a, inComponent)) return;
    if (a.type === "Attribute") {
      const shorthand = shorthandOf(a);
      if (shorthand) {
        out.copy(shorthand.start, shorthand.end).raw(",");
        return;
      }
      if (a.name.startsWith("data-")) {
        out.raw("...$$check.none({");
        key(a, a.name);
        attrValue(a.value).raw("}),");
        return;
      }
      key(a, a.name);
      const only =
        Array.isArray(a.value) && a.value.length === 1 ? a.value[0] : null;
      if (a.value === true && a.name === "popover") out.raw('""');
      else if (
        only?.type === "Text" &&
        NUMBER_ATTRIBUTES.has(a.name.toLowerCase()) &&
        only.data.trim() !== "" &&
        !Number.isNaN(Number(only.data))
      )
        out.copy(only.start, only.end);
      else attrValue(a.value);
      out.raw(",");
    } else if (a.type === "SpreadAttribute")
      out.raw("...").copy(a.expression.start, a.expression.end).raw(",");
    else if (a.type === "OnDirective") {
      // An error on it points at the event's name, after `on:`.
      out
        .from(nameAt(a), () => out.raw(JSON.stringify(`on:${a.name}`)))
        .raw(":");
      if (a.expression) expression(a.expression);
      else {
        out.raw("undefined");
        forwarded.set(a.name, `$$check.domEvent(${JSON.stringify(a.name)})`);
      }
      out.raw(",");
    } else if (a.type === "BindDirective" && a.name !== "this") {
      key(a, `bind:${a.name}`);
      bound(a.expression).raw(",");
    } else if (a.type === "AttachTag") attach(a);
  };
  // `() => x = any`: a `bind:` target can be written, so its type isn't
  // narrowed to its first value. An `as`, `satisfies` or `!` comes off, as
  // an assignment target can't have one.
  const widen = (e: Expression) => {
    let target = e;
    while (
      target.type === "TSAsExpression" ||
      target.type === "TSSatisfiesExpression" ||
      target.type === "TSNonNullExpression"
    )
      target = target.expression;
    out
      .raw("() => ")
      .copy(target.start, target.end)
      .raw(" = $$check.any(null);");
  };
  // compat: svelte2tsx checks `bind:x={get, set}` so that `set` takes what
  // `get` returns.
  const isGetSet = (e: Expression): e is SequenceExpression =>
    e.type === "SequenceExpression" && e.expressions.length === 2;
  const bound = (e: Expression) => {
    if (!isGetSet(e)) return expression(e);
    const [get, set] = e.expressions;
    if (!get || !set) return expression(e);
    out.raw("$$check.getSet(").copy(get.start, get.end).raw(",");
    return out.copy(set.start, set.end).raw(")");
  };
  // compat: the element's typings take `{@attach fn}` under a symbol key.
  const attach = (a: AST.AttachTag) =>
    out
      .raw('[Symbol("@attach")]:')
      .copy(a.expression.start, a.expression.end)
      .raw(",");
  const attributeKey = (
    a: AST.ElementLike["attributes"][number],
  ): string | null => {
    if (a.type === "Attribute") return a.name;
    if (a.type === "OnDirective") return `on:${a.name}`;
    if (a.type === "BindDirective") return `bind:${a.name}`;
    return null;
  };

  const element = (
    node: AST.ElementLike,
    tag: () => void,
    tagText: string,
    inComponent: boolean,
  ) => {
    const id = `$$_el${uid++}`;
    const { attributes } = node;
    const boundary = node.type === "SvelteBoundary";
    // compat: an error about the whole attributes object points at the tag
    // name's last letter, as svelte2tsx maps it, or after
    // `<svelte:element this>`'s value.
    const objectAt =
      node.type === "RegularElement"
        ? node.start + node.name.length
        : node.type === "SvelteElement"
          ? node.tag.end
          : node.start + 1;
    // compat: a repeated `on:` repeats its key, as svelte2tsx writes it: the
    // last handler is the key's type, and TypeScript reports an error in it
    // at each key. That the key repeats (TS1117) is dropped, as svelte-check
    // drops it. Any other repeat, which the compiler rejects, gets its own
    // `createElement` call.
    const seen = new Set<string>();
    const repeats: Node[] = [];
    // Actions go first: what they return can add to the element's attributes.
    out.raw("{");
    const actions: string[] = [];
    for (const a of attributes) {
      if (a.type !== "UseDirective") continue;
      const action = `$$_action${uid++}`;
      actions.push(action);
      out.raw(`const ${action} = $$check.action(`);
      directiveCall(a, tagText);
      out.raw(");");
    }
    // An element whose attributes write nothing checks `{}` against
    // attributes that are all optional, so it can't report anything, while
    // the call has the checker build that tag's attribute types, some 800
    // instantiations. A custom element (`my-el`) keeps it, since its
    // declared attributes can be required.
    const checksNothing =
      node.type === "RegularElement" &&
      !node.name.includes("-") &&
      attributes.every((a) => writesNothing(a, inComponent));
    if (!checksNothing) {
      // Named only for `bind:this`, which assigns it: a name nothing reads is
      // a symbol for nothing.
      if (
        attributes.some((a) => a.type === "BindDirective" && a.name === "this")
      )
        out.raw(`const ${id} = `);
      // svelte2tsx maps the element to its name, but `<svelte:element>` to
      // its `<`.
      out.from(
        node.type === "SvelteElement" ? node.start : node.start + 1,
        () => {
          out.raw("svelteHTML.createElement(");
          tag();
          out.raw(", ");
          if (actions.length > 0)
            out.raw(`$$check.attributes(${actions.join(",")}), `);
          out.from(objectAt, () => out.raw("{"));
          for (const a of attributes) {
            const k = attributeKey(a);
            if (k !== null && seen.has(k)) {
              if (a.type === "OnDirective") {
                repeatedKeys.push([a.start, a.end]);
                elementAttribute(a, inComponent);
              } else repeats.push(a);
            } else {
              if (k !== null) seen.add(k);
              elementAttribute(a, inComponent);
            }
          }
          // `<svelte:boundary>`'s snippets are its props.
          if (boundary)
            for (const c of node.fragment.nodes)
              if (c.type === "SnippetBlock") snippetProp(c);
          out.raw("})");
        },
      );
      out.raw(";");
      for (const a of repeats)
        out.from(objectAt, () => {
          out.raw("svelteHTML.createElement(");
          tag();
          out.raw(", {");
          elementAttribute(a, inComponent);
          out.raw("});");
        });
    }
    directives(node, id, tagText);
    fragment(node.fragment, !boundary);
    out.raw("}\n");
  };

  const attributesOf = (node: AST.SvelteNode): AST.ElementLike["attributes"] =>
    "attributes" in node && "fragment" in node ? node.attributes : [];
  const slotOf = (slotted: AST.SvelteNode) =>
    attributesOf(slotted).find(
      (a): a is AST.Attribute => a.type === "Attribute" && a.name === "slot",
    );
  const slotName = (slotted: AST.SvelteNode) => {
    const slot = slotOf(slotted);
    return slot ? textOf(slot) : "";
  };
  const lets = (node: AST.SvelteNode) =>
    attributesOf(node).filter(
      (a): a is AST.LetDirective => a.type === "LetDirective",
    );
  // compat: `let:` props from a slot. A slot the component doesn't have is
  // reported where svelte-check reports it: after the last `let:` (its
  // last letter at the tag's end), or for a named slot (`slotted`, its
  // element) at the `slot` attribute's end if that's sooner; a named one
  // even without `let:`, at the element's `<`, or the attribute's end once
  // a `bind:` comes before it in the output.
  const destructureLets = (
    letDirectives: AST.LetDirective[],
    from: string,
    slotted?: Node,
  ) => {
    const slotEnd = slotted ? (slotOf(slotted)?.end ?? Infinity) - 1 : Infinity;
    if (letDirectives.length === 0) {
      if (!slotted) return;
      const binds = attributesOf(slotted).some(
        (a) => a.type === "BindDirective",
      );
      out.from(binds ? slotEnd : slotted.start, () => out.raw(from)).raw(";");
      return;
    }
    out.raw("const {");
    for (const d of letDirectives) {
      const at = nameAt(d);
      // The key maps to the name after `let:`, so a prop the slot lacks is
      // reported there; quoted when it isn't an identifier.
      if (d.expression)
        out
          .from(at, () => out.raw(keyOf(d.name)))
          .raw(":")
          .copy(d.expression.start, d.expression.end);
      else out.copy(at, at + d.name.length);
      out.raw(",");
    }
    out.raw("} = ");
    const lastLet = letDirectives.at(-1);
    const last = lastLet?.end ?? 0;
    const after = WHITESPACE.test(source[last] ?? "") ? last : last - 1;
    // svelte-check 4.8 moves an error there, when it falls in a `let:`
    // with no value, to its name after the colon: so for the default slot.
    const at =
      lastLet && !lastLet.expression && !slotted
        ? nameAt(lastLet)
        : Math.min(after, slotEnd);
    out.from(at, () => out.raw(from));
    out.raw(";");
  };

  const component = (
    node: AST.Component | AST.SvelteComponent | AST.SvelteSelf,
    ctor: () => void,
    inComponent = false,
  ) => {
    const id = `$$_c${uid++}`;
    const { attributes } = node;
    const children = node.fragment.nodes;
    const snippets = children.filter((c) => c.type === "SnippetBlock");
    const named = children.filter(
      (c) => c.type !== "SnippetBlock" && slotOf(c),
    );
    const rest = children.filter(
      (c) => c.type !== "SnippetBlock" && !slotOf(c),
    );
    const hasDefault =
      rest.some((c) => c.type !== "Text" || c.data.trim()) &&
      !snippets.some((s) => s.expression.name === "children");
    out.raw(`{ const ${id}C = $$check.component(`);
    ctor();
    out.raw("); ");
    // The instance is named only for what reads it below: `bind:this`, a
    // Svelte 5 `bind:`'s check, an `on:` handler, and slots' `let:`
    // and names.
    const namesInstance =
      named.length > 0 ||
      attributes.some(
        (a) =>
          a.type === "LetDirective" ||
          (a.type === "BindDirective" && (a.name === "this" || svelte >= 5)) ||
          (a.type === "OnDirective" && a.expression),
      );
    out.from(node.start + 1, () => {
      if (namesInstance) out.raw(`const ${id} = `);
      out.raw(`new ${id}C({ target: $$check.target, props: {`);
      // Svelte 5 passes slot content as a `children` snippet.
      if (hasDefault && svelte >= 5) out.raw("children:$$check.children,");
      for (const a of attributes) {
        if (a.type === "Attribute") {
          if (inComponent && a.name === "slot") continue;
          const shorthand = shorthandOf(a);
          if (shorthand) out.copy(shorthand.start, shorthand.end).raw(",");
          else if (a.name.startsWith("--")) {
            // A CSS custom property isn't a prop: only its value is checked.
            out.raw("...$$check.none({");
            key(a, a.name);
            attrValue(a.value).raw("}),");
          } else {
            key(a, a.name);
            attrValue(a.value).raw(",");
          }
        } else if (a.type === "SpreadAttribute")
          out.raw("...").copy(a.expression.start, a.expression.end).raw(",");
        else if (a.type === "BindDirective" && a.name !== "this") {
          // An error on a bound prop points at its name, after `bind:`, and
          // prints it bare, as svelte2tsx writes it.
          out.from(nameAt(a), () => out.raw(keyOf(a.name))).raw(":");
          if (isGetSet(a.expression)) bound(a.expression).raw(",");
          else out.copy(a.expression.start, a.expression.end).raw(",");
        } else if (a.type === "AttachTag") attach(a);
      }
      for (const s of snippets) snippetProp(s);
      out.raw("} });");
    });
    for (const a of attributes) {
      if (a.type === "BindDirective") {
        if (a.name === "this")
          out.copy(a.expression.start, a.expression.end).raw(` = ${id};`);
        else {
          if (!isGetSet(a.expression)) widen(a.expression);
          // Svelte 5 checks that the component's prop is bindable.
          if (svelte >= 5) {
            const start = out.code.length;
            out.raw(`${id}.$$bindings`);
            bindingChecks.push({
              start,
              end: out.code.length,
              from: a.start,
              to: a.end,
            });
            out.raw(` = ${JSON.stringify(a.name)};`);
          }
        }
      } else if (a.type === "OnDirective" && !a.expression) {
        if (!forwarded.has(a.name)) forwarded.set(a.name, "$$check.any(0)");
      } else if (a.type === "OnDirective" && a.expression) {
        out.from(nameAt(a), () =>
          out.raw(`${id}.$on(${JSON.stringify(a.name)}, `),
        );
        out.copy(a.expression.start, a.expression.end).raw(");");
      }
    }
    out.raw("{");
    destructureLets(lets(node), `${id}.$$slot_def.default`);
    consts(rest);
    for (const c of rest) child(c, true);
    out.raw("}");
    for (const c of named) {
      out.raw("{");
      destructureLets(
        lets(c),
        `${id}.$$slot_def[${JSON.stringify(slotName(c))}]`,
        c,
      );
      if (c.type === "SvelteFragment") fragment(c.fragment);
      else child(c, true);
      out.raw("}");
    }
    out.raw("}\n");
  };

  const child = (node: Node, inComponent = false) => {
    // eslint-disable-next-line typescript/switch-exhaustiveness-check -- the default walks any other node's fragment
    switch (node.type) {
      case "Text":
      case "Comment":
      case "DebugTag":
      case "ConstTag":
        return;
      case "DeclarationTag":
        return out.copy(node.declaration.start, node.declaration.end).raw(";");
      case "ExpressionTag":
      case "HtmlTag":
        return expression(node.expression).raw(";");
      case "RenderTag":
        return out
          .raw(";$$check.snippet(")
          .copy(node.expression.start, node.expression.end)
          .raw(");");
      case "RegularElement":
        return element(
          node,
          () => out.raw(JSON.stringify(node.name)),
          JSON.stringify(node.name),
          inComponent,
        );
      case "SvelteElement":
        return element(
          node,
          () => {
            out.raw("$$check.elementTag(");
            expression(node.tag);
            out.raw(")");
          },
          "$$check.any(0)",
          inComponent,
        );
      case "SvelteWindow":
      case "SvelteBody":
      case "SvelteDocument":
        return element(
          node,
          () => out.raw(JSON.stringify(node.name)),
          "$$check.any(0)",
          false,
        );
      case "SvelteBoundary":
        return element(
          node,
          () => out.raw('"svelte:boundary"'),
          "$$check.any(0)",
          false,
        );
      case "SvelteHead":
      case "SvelteFragment":
      case "TitleElement":
        return fragment(node.fragment);
      case "SvelteOptions":
        return;
      case "Component":
        return component(
          node,
          () => {
            const at = node.start + 1;
            out.copy(at, at + node.name.length);
          },
          inComponent,
        );
      case "SvelteComponent":
        return component(node, () => expression(node.expression), inComponent);
      case "SvelteSelf":
        return component(node, () => out.raw("$$check.any(0)"));
      case "SlotElement": {
        const nameAttr = node.attributes.find(
          (a): a is AST.Attribute =>
            a.type === "Attribute" && a.name === "name",
        );
        slots.set(
          nameAttr ? textOf(nameAttr) : "default",
          node.attributes ?? [],
        );
        // With `$$Slots`, the slot's props are checked against it.
        if (typed.has("$$Slots")) {
          // A slot `$$Slots` doesn't declare: an error at its name.
          const name = JSON.stringify(nameAttr ? textOf(nameAttr) : "default");
          out.raw("$$slot(");
          const first = Array.isArray(nameAttr?.value)
            ? nameAttr.value[0]
            : undefined;
          if (first) out.from(first.start, () => out.raw(name));
          else out.raw(name);
          out.raw(", {");
        } else out.raw("({");
        for (const a of node.attributes ?? [])
          if (a.type === "Attribute" && a.name !== "name") {
            key(a, a.name);
            attrValue(a.value).raw(",");
          } else if (a.type === "SpreadAttribute")
            out.raw("...").copy(a.expression.start, a.expression.end).raw(",");
        out.raw("});{");
        fragment(node.fragment);
        return out.raw("}\n");
      }
      case "IfBlock":
        out.raw("if (");
        expression(node.test).raw(") {");
        fragment(node.consequent);
        out.raw("}");
        if (node.alternate) {
          out.raw(" else {");
          fragment(node.alternate);
          out.raw("}");
        }
        return out.raw("\n");
      case "EachBlock":
        out.raw("for (let ");
        if (node.context) out.copy(node.context.start, node.context.end);
        else out.raw("$$_item");
        out.raw(" of $$check.each(");
        out.copy(node.expression.start, node.expression.end).raw(")) {");
        if (node.index) out.raw(`let ${node.index} = 1;`);
        if (node.key) expression(node.key).raw(";");
        fragment(node.body);
        out.raw("}");
        if (node.fallback) {
          out.raw("{");
          fragment(node.fallback);
          out.raw("}");
        }
        return out.raw("\n");
      case "AwaitBlock": {
        const p = `$$_p${uid++}`;
        out.raw(`{ const ${p} = `);
        expression(node.expression).raw(";{");
        fragment(node.pending);
        out.raw("}{ const ");
        if (node.value) out.copy(node.value.start, node.value.end);
        else out.raw("$$_v");
        out.raw(` = await ${p};`);
        fragment(node.then);
        out.raw("}{ const ");
        if (node.error) out.copy(node.error.start, node.error.end);
        else out.raw("$$_e");
        out.raw(" = $$check.any(0);");
        fragment(node.catch);
        return out.raw("}}\n");
      }
      case "KeyBlock":
        expression(node.expression).raw(";");
        return fragment(node.fragment);
      default:
        if ("fragment" in node) fragment(node.fragment);
    }
  };

  // Only a root snippet that reads no instance binding, no root
  // `{let}` or `{const}` tag, nor such a snippet, can go to the top level,
  // since there it can't read the instance's names.
  function hoistable(snippets: AST.SnippetBlock[]): Set<AST.SnippetBlock> {
    const tags = new Set<AST.SvelteNode>(
      ast.fragment.nodes.flatMap((n) =>
        n.type === "DeclarationTag" ? n.declaration.declarations : [],
      ),
    );
    const names = new Set(snippets.map((s) => s.expression.name));
    const reads = new Map<
      AST.SnippetBlock,
      { instance: boolean; snippets: Set<string> }
    >();
    for (const s of snippets) {
      const read = { instance: false, snippets: new Set<string>() };
      walk(s, {
        enter(node, parent) {
          if (node === s.expression) return;
          // `<Foo>` counts as reading `Foo`, since the instance script may
          // import it.
          let name: string | undefined;
          if (node.type === "Component") name = node.name.split(".")[0];
          else if (node.type === "Identifier" && isReference(node, parent))
            name = node.name;
          if (!name) return;
          const b =
            node.type === "Identifier" ? scopes.bindingOf(node) : undefined;
          if (b && tags.has(b.declaration)) {
            read.instance = true;
            return;
          }
          if (b && b.scope !== scopes.instance && b.scope !== scopes.module)
            return;
          if (b?.scope === scopes.instance || scopes.instance?.get(name))
            read.instance = true;
          else if (names.has(name)) read.snippets.add(name);
        },
      });
      reads.set(s, read);
    }
    const kept = new Set(snippets.filter((s) => !reads.get(s)?.instance));
    for (let changed = true; changed;) {
      changed = false;
      const keptNames = new Set([...kept].map((s) => s.expression.name));
      for (const s of kept)
        if (
          [...(reads.get(s)?.snippets ?? [])].some((n) => !keptNames.has(n))
        ) {
          kept.delete(s);
          changed = true;
        }
    }
    return kept;
  }

  function parameters(node: AST.SnippetBlock) {
    for (const [i, p] of node.parameters.entries()) {
      if (i) out.raw(",");
      out.copy(p.start, p.end);
    }
  }
  function snippetProp(node: AST.SnippetBlock) {
    out.from(node.expression.start, () => out.raw(keyOf(node.expression.name)));
    out.raw(":(");
    parameters(node);
    out.raw(") => { async () => {");
    fragment(node.body);
    out.raw("}; return $$check.any(0); },");
  }
  // compat: as svelte2tsx declares a snippet: an arrow that returns a
  // snippet's result.
  function snippet(node: AST.SnippetBlock) {
    out.raw("const ").copy(node.expression.start, node.expression.end);
    if (isTs) {
      out.raw(" = ");
      if (node.typeParams) {
        // compat: an error in them points at their `<`, as svelte2tsx
        // maps them.
        const at = source.indexOf("<", node.expression.end);
        out.from(at, () => out.raw(`<${node.typeParams}>`));
      }
      out.raw("(");
    } else
      out.raw(" = /** @returns {ReturnType<import('svelte').Snippet>} */ (");
    parameters(node);
    out.raw(
      `)${isTs ? ": ReturnType<import('svelte').Snippet>" : ""} => { async () => {`,
    );
    fragment(node.body);
    out.raw("}; return $$check.any(0); };\n");
  }

  // Snippets first, as svelte2tsx hoists them, then `{@const}` tags, since
  // both are visible to the whole fragment. The root's snippets
  // start `$$render`.
  function fragment(
    f: AST.Fragment | null | undefined,
    hoist = f !== ast.fragment,
  ) {
    if (!f) return;
    if (hoist)
      for (const n of f.nodes) if (n.type === "SnippetBlock") snippet(n);
    consts(f.nodes);
    for (const n of f.nodes) if (n.type !== "SnippetBlock") child(n);
  }
  function consts(nodes: AST.Fragment["nodes"]) {
    for (const n of nodes)
      if (n.type === "ConstTag") {
        const d = n.declaration;
        out
          .raw("const ")
          .copy(d.declarations[0].start, d.declarations[0].end)
          .raw(";");
      }
  }

  // With a module script, a root snippet that reads nothing of the
  // instance's goes to the top level, so the module script can export it.
  const rootSnippets = ast.fragment.nodes.filter(
    (n): n is AST.SnippetBlock => n.type === "SnippetBlock",
  );
  const moduleSnippets = module
    ? hoistable(rootSnippets)
    : new Set<AST.SnippetBlock>();
  for (const n of rootSnippets) if (moduleSnippets.has(n)) snippet(n);
  out.raw(templateDoc);
  const async = topLevelAwait ? "async " : "";
  const legacyLets = runes
    ? ""
    : LEGACY_NAMES.flatMap(([used, declaration]) =>
        used.test(source) ? [`${declaration} `] : [],
      ).join("");
  out.raw(`${async}function $$render`);
  if (typeParamWriters.length > 0) {
    out.raw("<");
    for (const [i, write] of typeParamWriters.entries()) {
      if (i > 0) out.raw(", ");
      write();
    }
    out.raw(">");
  }
  out.raw(
    runes
      ? "() { "
      : `() { ${legacyLets}${typed.has("$$Slots") ? "const $$slot = $$check.slots<$$Slots>(); " : ""}`,
  );
  for (const name of storeAtStart) declareStore(name);
  out.raw("\n");
  // The root's snippets, which the instance script can read.
  for (const n of rootSnippets) if (!moduleSnippets.has(n)) snippet(n);

  // --- Instance script, statement by statement.

  const props: {
    name: string;
    local: string;
    optional: boolean;
    /** Its type annotation, for checking `$$Props`. */
    type?: string | undefined;
  }[] = [];
  // `[exported, local]`, since an export can rename: `export { a as b }`.
  const exportsOf: [string, string][] = [];
  // Only in runes mode: the props object, typed as `$props()` is.
  let runesProps: string | undefined;
  // Only in runes mode: the props `$bindable()` marks.
  const bindings: string[] = [];
  const kitRoute = isKitRouteFile(basename);
  const kitLayout = kitRoute && basename.includes("layout");
  const kitError = isKitErrorFile(basename);
  // compat: `let {…} = $props()` as svelte2tsx types it, `gapStart` the
  // start of the text before it.
  const propsRune = (
    s: Program["body"][number],
    d: VariableDeclarator,
    gapStart: number,
  ) => {
    const pattern = d.id;
    const locals: string[] = [];
    const inferred: string[] = [];
    let withUnknown = pattern.type !== "ObjectPattern";
    for (const p of pattern.type === "ObjectPattern"
      ? pattern.properties
      : []) {
      if (p.type === "RestElement") {
        withUnknown = true;
        continue;
      }
      const value =
        p.value.type === "AssignmentPattern" ? p.value.left : p.value;
      if (
        p.computed ||
        p.key.type !== "Identifier" ||
        value.type !== "Identifier"
      ) {
        withUnknown = true;
        continue;
      }
      const name = p.key.name;
      let init =
        p.value.type === "AssignmentPattern" ? p.value.right : undefined;
      const call = init?.type === "TSAsExpression" ? init.expression : init;
      const bindable =
        call?.type === "CallExpression" &&
        call.callee.type === "Identifier" &&
        call.callee.name === "$bindable";
      if (bindable) {
        bindings.push(name);
        locals.push(value.name);
        const [first] = call.arguments;
        init = first?.type === "SpreadElement" ? undefined : first;
      }
      if (kitRoute || kitError) {
        // svelte2tsx types only SvelteKit's props there, and drops the rest.
        const type = kitRuneProp(basename, name);
        if (type) inferred.push(`${name}: ${type}`);
      } else if (bindable && !init) inferred.push(`${name}?: any`);
      else
        inferred.push(
          init ? `${name}?: ${typeOfDefault(init, source)}` : `${name}: any`,
        );
    }
    if (kitLayout) inferred.push("children: import('svelte').Snippet");
    const propsStr =
      inferred.length > 0
        ? `{ ${inferred.join(", ")} }${withUnknown ? " & Record<string, any>" : ""}`
        : "Record<string, any>";
    // An identifier or `{}` names a type it never declares: any props.
    const declared =
      inferred.length > 0 || (withUnknown && pattern.type === "ObjectPattern");
    const annotation =
      "typeAnnotation" in pattern
        ? pattern.typeAnnotation?.typeAnnotation
        : undefined;
    if (isTs && annotation) {
      if (annotation.type === "TSTypeReference") {
        runesProps = `{} as any as ${source.slice(annotation.start, annotation.end)}`;
        out.copy(s.start, s.end);
      } else {
        // A literal type gets a name, as svelte2tsx gives it.
        out
          .raw(";type $$ComponentProps = ")
          .copy(annotation.start, annotation.end);
        out.raw(";").copy(s.start, annotation.start).raw("$$ComponentProps");
        out.copy(annotation.end, s.end);
        runesProps = "{} as any as $$ComponentProps";
      }
    } else if (isTs) {
      if (declared) {
        out.raw(`;type $$ComponentProps = ${propsStr};`);
        out.copy(s.start, pattern.end).raw(": $$ComponentProps");
        out.copy(pattern.end, s.end);
      } else out.copy(s.start, s.end);
      runesProps = declared ? "{} as any as $$ComponentProps" : "{} as any";
    } else {
      // compat: TypeScript reads the last JSDoc `@type` right before it.
      const comment = [
        ...source.slice(gapStart, pattern.start).matchAll(JSDOC_BLOCK),
      ]
        .map((m) => m[0])
        .findLast((c) => JSDOC_TYPE.test(c));
      if (comment || !declared) out.copy(s.start, s.end);
      else {
        out.copy(s.start, pattern.start);
        out.raw(
          `/** @typedef {${propsStr}} $$ComponentProps *//** @type {$$ComponentProps} */`,
        );
        out.copy(pattern.start, s.end);
      }
      runesProps = `${comment ?? `/** @type {${declared ? "$$ComponentProps" : "any"}} */`}({})`;
    }
    // Reads each bindable prop, as svelte2tsx does.
    if (locals.length > 0) out.raw(`;${locals.map((l) => `${l};`).join("")}`);
  };

  // A prop is typed by its annotation, as written, rather than `typeof`,
  // which would narrow it to its initial value.
  const annotationOf = (name: string): string | undefined => {
    for (const s of body) {
      const d = s.type === "ExportNamedDeclaration" ? s.declaration : s;
      if (d?.type !== "VariableDeclaration") continue;
      for (const decl of d.declarations) {
        const annotation =
          decl.id.type === "Identifier" && decl.id.name === name
            ? decl.id.typeAnnotation?.typeAnnotation
            : undefined;
        if (annotation) return source.slice(annotation.start, annotation.end);
      }
    }
    return;
  };

  // Moved, so each copy of [from, to) leaves them out: `@template` blocks
  // and imports' comments.
  const moved = [...templateBlocks, ...importComments].sort(
    (a, b) => a[0] - b[0],
  );
  const copyGap = (from: number, to: number) => {
    let at = from;
    for (const [s, e] of moved) {
      if (e <= at || s >= to) continue;
      out.copy(at, s);
      at = e;
    }
    out.copy(at, to);
  };
  // svelte2tsx widens a prop to `any` where a parent could pass what its
  // default doesn't allow: with no default, a type, or a `true`/`false`
  // default, which TypeScript narrows.
  const widensProp = (decl: VariableDeclarator, gapStart: number) =>
    decl.id.type === "Identifier" &&
    (!decl.init ||
      decl.id.typeAnnotation ||
      [...source.slice(gapStart, decl.id.start).matchAll(JSDOC_BLOCK)].some(
        (m) => JSDOC_TYPE.test(m[0]),
      ) ||
      (decl.init.type === "Literal" && typeof decl.init.value === "boolean"));
  // compat: a `let` exported by name, `export { className as class }`, is
  // a prop too.
  const exportedLets = new Set<string>(
    runes
      ? []
      : body.flatMap((s) =>
          s.type === "ExportNamedDeclaration" && !s.declaration
            ? s.specifiers
                .map((spec) => nameOf(spec.local))
                .filter(
                  (name: string) => scopes.instance.get(name)?.kind === "let",
                )
            : [],
        ),
  );
  if (instance) {
    let cursor = instance.content.start;
    for (const s of body) {
      const gapStart = cursor;
      copyGap(cursor, s.start);
      cursor = s.end;
      if (s.type === "ImportDeclaration" || genericAliases.has(s)) continue;
      if (s.type === "ExportNamedDeclaration") {
        const d = s.declaration;
        if (d) {
          // compat: svelte-check gives a route's `data`, `form` and
          // `snapshot` SvelteKit's types.
          let at = d.start;
          if (d.type === "VariableDeclaration")
            for (const decl of d.declarations) {
              const type =
                decl.id.type === "Identifier" &&
                !decl.id.typeAnnotation &&
                (d.kind === "let" || decl.id.name === "snapshot")
                  ? kitPropType(basename, decl.id.name)
                  : undefined;
              const jsdoc =
                !isTs &&
                [
                  ...source
                    .slice(gapStart, decl.id.start)
                    .matchAll(JSDOC_BLOCK),
                ].some((m) => JSDOC_TYPE.test(m[0]));
              if (!type || jsdoc) continue;
              if (isTs) {
                out.copy(at, decl.id.end).raw(`: ${type}`);
                at = decl.id.end;
              } else {
                out.copy(at, decl.id.start).raw(`/** @type {${type}} */ `);
                at = decl.id.start;
              }
            }
          out.copy(at, d.end);
          if (d.type === "VariableDeclaration" && d.kind === "let")
            for (const decl of d.declarations) {
              const widens = widensProp(decl, gapStart);
              for (const name of idsOf(decl.id)) {
                props.push({
                  name,
                  local: name,
                  optional: decl.init != null,
                  type:
                    decl.id.type === "Identifier" &&
                    decl.id.typeAnnotation?.typeAnnotation
                      ? source.slice(
                          decl.id.typeAnnotation.typeAnnotation.start,
                          decl.id.typeAnnotation.typeAnnotation.end,
                        )
                      : undefined,
                });
                if (widens)
                  out.raw(`;${name} = $$check.any(${decl.init ? name : 0});`);
              }
            }
          else
            for (const name of d.type === "VariableDeclaration"
              ? d.declarations.flatMap((x) => idsOf(x.id))
              : [declaredName(d)])
              if (name) {
                exportsOf.push([name, name]);
                // A parent can pass an exported `const` or function too.
                if (!runes) props.push({ name, local: name, optional: true });
              }
        } else
          for (const spec of s.specifiers) {
            const local = nameOf(spec.local);
            const exported = nameOf(spec.exported);
            const binding = scopes.instance.get(local);
            if (runes) exportsOf.push([exported, local]);
            else if (binding?.kind === "let")
              props.push({
                name: exported,
                local,
                optional: true,
                type: annotationOf(local),
              });
          }
      } else if (s.type === "LabeledStatement" && s.label.name === "$") {
        reactive.push([s.start, s.end]);
        const e =
          s.body.type === "ExpressionStatement" ? s.body.expression : null;
        const declares =
          e?.type === "AssignmentExpression" &&
          e.operator === "=" &&
          // Each one, as svelte-check declares them: a second is redeclared.
          idsOf(e.left).some(
            (n) => scopes.instance.get(n)?.kind === "reactive",
          );
        if (declares) {
          out.raw("let ").copy(e.left.start, e.left.end);
          out
            .raw(" = $$check.reactive(() => (")
            .copy(e.right.start, e.right.end)
            .raw("));");
        } else out.raw(";() => {").copy(s.start, s.end).raw("}");
      } else if (runes && propsDeclaratorOf(s)) {
        const declarator = propsDeclaratorOf(s);
        if (declarator) propsRune(s, declarator, gapStart);
      } else {
        // compat: `createEventDispatcher()` dispatches what
        // `$$Events` declares.
        const call =
          typed.has("$$Events") && s.type === "VariableDeclaration"
            ? s.declarations
                .map((d) => d.init)
                .find((init) => isDispatcherCall(init) && !init.typeArguments)
            : undefined;
        if (isDispatcherCall(call))
          out
            .copy(s.start, call.callee.end)
            .raw("<$$check.Details<$$Events>>")
            .copy(call.callee.end, s.end);
        else out.copy(s.start, s.end);
        // A `let` exported by name is widened as an `export let` is.
        if (s.type === "VariableDeclaration" && s.kind === "let")
          for (const decl of s.declarations)
            if (
              decl.id.type === "Identifier" &&
              exportedLets.has(decl.id.name) &&
              widensProp(decl, gapStart)
            )
              out.raw(
                `;${decl.id.name} = $$check.any(${decl.init ? decl.id.name : 0});`,
              );
      }
      for (const name of storeAfter.get(s.end) ?? []) declareStore(name);
    }
    copyGap(cursor, instance.content.end);
  }

  out.raw("\nasync () => {\n");
  fragment(ast.fragment);
  out.raw("};\n");

  // --- What the component exposes. With `accessors`, props are exports too.

  const accessors = ast.options?.attributes?.some(
    (a) => a.name === "accessors",
  );
  // A slot's props are written outside the markup, so a value that reads
  // a name the markup declares (`{#each}`, `let:`) can't be.
  const markupScoped = (
    value:
      AST.Attribute["value"] | Pick<AST.ExpressionTag, "type" | "expression">,
  ) => {
    let scoped = false;
    for (const part of Array.isArray(value) ? value : [value])
      if (typeof part === "object" && part.type === "ExpressionTag")
        walk(part.expression, {
          enter(node, parent) {
            if (node.type !== "Identifier" || !isReference(node, parent))
              return;
            const b = scopes.bindingOf(node);
            if (b && b.scope !== scopes.instance && b.scope !== scopes.module)
              scoped = true;
          },
        });
    return scoped;
  };
  // compat: svelte2tsx gives a slot prop that is an `{#each}` item the
  // item's type.
  const eachItemOf = (value: AST.Attribute["value"]): string | undefined => {
    const parts = Array.isArray(value) ? value : [value];
    const only = parts.length === 1 ? parts[0] : undefined;
    if (
      typeof only !== "object" ||
      only.type !== "ExpressionTag" ||
      only.expression.type !== "Identifier"
    )
      return;
    const b = scopes.bindingOf(only.expression);
    if (b?.kind === "each-index") return "0";
    const block = b?.declaration;
    if (
      b?.kind !== "each" ||
      block?.type !== "EachBlock" ||
      block.context?.type !== "Identifier" ||
      markupScoped({ type: "ExpressionTag", expression: block.expression })
    )
      return;
    return `$$check.item(${source.slice(block.expression.start, block.expression.end)})`;
  };
  const entries = (pairs: [string, string][]) =>
    pairs.map(([k, v]) => `${keyOf(k)}: ${v}`).join(", ");
  if (runes) {
    runesExport();
    return {
      out,
      isTs,
      lang,
      tsInJs,
      userSyntax,
      reactive,
      transitions,
      repeatedKeys,
      storeDeclarations,
      bindingChecks,
    };
  }
  // `$$Props` is the props' type, once it agrees with the `export let`s,
  // the declared props: in order, a prop with a default optional, since
  // svelte-check's messages print them that way.
  const declaredProps = `{${props.map((p) => `${keyOf(p.name)}${p.optional ? "?" : ""}: ${p.type ?? `typeof ${p.local}`}`).join(", ")}}`;
  out.raw("return { props: ");
  if (typed.has("$$Props")) {
    out.raw(`{ ...$$check.matches<${declaredProps}>(`);
    out.from(propsDeclaredAt, () => out.raw('$$check.any("") as $$Props'));
    out.raw(") } as $$Props");
  } else {
    out.raw(`{${entries(props.map((p) => [p.name, p.local]))}}`);
    if (isTs) out.raw(` as ${declaredProps}`);
  }
  const exposed = [
    ...(accessors
      ? props.map((p): [string, string] => [
          p.name,
          p.type ?? `typeof ${p.local}`,
        ])
      : []),
    // An exported `const` or function is a prop too: once is enough.
    ...exportsOf
      .filter(([k]) => !accessors || !props.some((p) => p.name === k))
      .map(([k, v]): [string, string] => [k, `typeof ${v}`]),
  ];
  const exposedType = `{${exposed.map(([k, type]) => `${keyOf(k)}: ${type}`).join(", ")}}`;
  let exportsValue = "{}";
  if (exposed.length > 0)
    exportsValue = isTs
      ? `{} as any as ${exposedType}`
      : `/** @type {${exposedType}} */ ({})`;
  out.raw(
    `, exports: ${exportsValue}, bindings: "", slots: ${typed.has("$$Slots") ? "{} as unknown as $$Slots, __slots: {" : "{"}`,
  );
  // A slot's props, as `let:` reads them; `any` for a value the
  // markup scopes.
  for (const [name, attributes] of slots) {
    out.raw(`${JSON.stringify(name)}: {`);
    for (const a of attributes)
      if (a.type === "Attribute" && a.name !== "name") {
        out.raw(`${JSON.stringify(a.name)}: `);
        const each = eachItemOf(a.value);
        if (each) out.raw(each);
        else if (markupScoped(a.value)) out.raw("$$check.any(0)");
        else attrValue(a.value);
        out.raw(", ");
      } else if (
        a.type === "SpreadAttribute" &&
        !markupScoped({ type: "ExpressionTag", expression: a.expression })
      )
        out.raw("...").copy(a.expression.start, a.expression.end).raw(", ");
    out.raw("}, ");
  }
  // compat: `createEventDispatcher<Events>()` types the events
  // it dispatches.
  const dispatcher = body
    .flatMap((s) => (s.type === "VariableDeclaration" ? s.declarations : []))
    .map((d) => d.init)
    .find(isDispatcherCall);
  const typings = dispatcher
    ? source
        .slice(dispatcher.callee.end, dispatcher.end)
        .replace(CALL_PARENS, "")
    : "";
  const eventsType = typed.has("$$Events")
    ? "{} as unknown as $$Events"
    : `{${typings.startsWith("<") ? `...$$check.dispatched${typings}(), ` : ""}${entries([...forwarded])}}`;
  out.raw(`}, events: ${eventsType} };\n}\n`);
  const optional = props
    .filter((p) => p.optional)
    .map((p) => JSON.stringify(p.name));
  // compat: `$$restProps` or `$$props` lets a parent pass any prop.
  const anyProp = USES_ALL_PROPS.test(source);
  const hasSlots = slots.size > 0 || typed.has("$$Slots");
  if (topLevelAwait) out.raw("const $$$render = await $$render();\n");
  // compat: a legacy component's props, events and slots, from
  // `$$render`'s return type: the types svelte-check gives them, which
  // messages print.
  const legacyTypes = (rendered: string) => {
    const part = (name: string) => `${rendered}["${name}"]`;
    // compat: `$$Props`, or in TypeScript the props' declared type, says
    // which props are optional; in JS, those with a default are.
    let propsType = part("props");
    let slotTypes = part("slots");
    if (!typed.has("$$Props") && !isTs) {
      const loose = `$$check.Loose<${propsType}>`;
      const withOptional =
        optional.length > 0
          ? `$$check.WithOptional<${loose}, ${optional.join(" | ")}>`
          : loose;
      propsType = `$$check.Expand<${withOptional}${anyProp ? " & { [index: string]: any }" : ""}>`;
      slotTypes = `$$check.Expand<$$check.LooseSlots<${slotTypes}>>`;
    } else if (!typed.has("$$Props") && anyProp)
      propsType = `$$check.Expand<${propsType} & { [index: string]: any }>`;
    // Undeclared events are any `CustomEvent`, unless they're strict.
    const events = strictEvents
      ? part("events")
      : `${part("events")} & { [evt: string]: CustomEvent<any>; }`;
    return { props: propsType, events, slots: slotTypes };
  };
  if (isTs && typeParams.length > 0 && svelte >= 4) {
    // A generic component's type takes the parameters, so a use
    // infers them.
    const names = typeParamNames;
    const args = `<${names.join(", ")}>`;
    const rendered = topLevelAwait
      ? `Awaited<ReturnType<typeof $$render${args}>>`
      : `ReturnType<typeof $$render${args}>`;
    const types = legacyTypes(rendered);
    const part = (name: string) => `ReturnType<$$Render${args}["${name}"]>`;
    const children = hasSlots ? " & { children?: any }" : "";
    out.raw(
      `class $$Render${generics} { props(): ${types.props} { return null as any; } events(): ${types.events} { return null as any; } slots(): ${types.slots} { return null as any; } bindings() { return ""; } exports(): ${rendered}["exports"] { return null as any; } }\n` +
        `interface $$Generic { new ${generics}(options: import("svelte").ComponentConstructorOptions<${part("props")}${children}>): import("svelte").SvelteComponent<${part("props")}, ${part("events")}, ${part("slots")}> & { $$bindings?: ${part("bindings")} } & ${part("exports")}; ${generics}(internal: unknown, props: ${part("props")} & { $$events?: ${part("events")}; $$slots?: ${part("slots")}${hasSlots ? "; children?: any" : ""} }): ${part("exports")}; z_$$bindings?: ReturnType<$$Render<${names.map(() => "any").join(", ")}>["bindings"]>; }\n` +
        `const $$Component: $$Generic = null as any;\ntype $$Component${generics} = InstanceType<typeof $$Component${args}>;\n`,
    );
  } else if (!isTs && jsGenerics.params.length > 0 && svelte >= 4) {
    // The TS form above, as JSDoc, since a JS component has no type
    // syntax; each part is read from `$$render<T>`.
    const { names } = jsGenerics;
    const params = `<${jsGenerics.params.join(", ")}>`;
    const args = `<${names.join(", ")}>`;
    const render = (typeArgs: string) =>
      topLevelAwait
        ? `Awaited<ReturnType<typeof $$render${typeArgs}>>`
        : `ReturnType<typeof $$render${typeArgs}>`;
    // `Loose` and `Expand` are conditional types, which `T` can't be
    // inferred through: only props with a default are made optional.
    const propsOf = `${render(args)}["props"]`;
    const types = {
      ...legacyTypes(render(args)),
      props: typed.has("$$Props")
        ? propsOf
        : `${optional.length > 0 ? `$$check.WithOptional<${propsOf}, ${optional.join(" | ")}>` : propsOf}${anyProp ? " & { [index: string]: any }" : ""}`,
    };
    const exported = `${render(args)}["exports"]`;
    const bindingsOf = (typeArgs: string) => `${render(typeArgs)}["bindings"]`;
    const anyArgs = `<${names.map(() => "any").join(", ")}>`;
    const children = hasSlots ? " & { children?: any }" : "";
    out.raw(
      `/** @typedef {{ new ${params}(options: import("svelte").ComponentConstructorOptions<${types.props}${children}>): import("svelte").SvelteComponent<${types.props}, ${types.events}, ${types.slots}> & { $$bindings?: ${bindingsOf(args)} } & ${exported}; ${params}(internal: unknown, props: ${types.props} & { $$events?: ${types.events}; $$slots?: ${types.slots}${hasSlots ? "; children?: any" : ""} }): ${exported}; z_$$bindings?: ${bindingsOf(anyArgs)}; }} $$Generic */\n` +
        "const $$Component = /** @type {$$Generic} */ (/** @type {unknown} */ (null));\n" +
        `/**\n${jsGenerics.tags.join("\n")}\n * @typedef {InstanceType<typeof $$Component${args}>} $$Component\n */\n`,
    );
  } else {
    const rendered = renderedType();
    const types = legacyTypes(rendered);
    const exported = `${rendered}["exports"]`;
    // Svelte 3 types a component as a `SvelteComponentTyped` class; 4 and
    // 5 as one that's also callable, which takes slot content as
    // `children`, so the type follows the Svelte the project has.
    const type =
      svelte < 4
        ? `new (options: import("svelte").ComponentConstructorOptions<${types.props}>) => import("svelte").SvelteComponentTyped<${types.props}, ${types.events}, ${types.slots}> & ${exported}`
        : `__sveltets_2_IsomorphicComponent<${hasSlots ? `__sveltets_2_PropsWithChildren<${types.props}, ${types.slots}>` : types.props}, ${types.events}, ${types.slots}, ${exported}, ${rendered}["bindings"]>`;
    declareComponent(type);
    if (isTs) out.raw("type $$Component = InstanceType<typeof $$Component>;\n");
    else
      out.raw(
        "/** @typedef {InstanceType<typeof $$Component>} $$Component */\n",
      );
  }
  out.raw("export default $$Component;\n");

  return {
    out,
    isTs,
    lang,
    tsInJs,
    userSyntax,
    reactive,
    transitions,
    repeatedKeys,
    storeDeclarations,
    bindingChecks,
  };

  // Named once, since the default export's type reads it several times.
  function renderedType() {
    const type = topLevelAwait
      ? "typeof $$$render"
      : "ReturnType<typeof $$render>";
    out.raw(
      isTs
        ? `type $$Rendered = ${type};\n`
        : `/** @typedef {${type}} $$Rendered */\n`,
    );
    return "$$Rendered";
  }

  // The default export, typed: nothing to infer, so nothing to call.
  function declareComponent(type: string) {
    out.raw(
      isTs
        ? `declare const $$Component: ${type};\n`
        : `const $$Component = /** @type {${type}} */ (/** @type {unknown} */ (null));\n`,
    );
  }

  // compat: a runes component is a function typed by `$props()`, as
  // svelte2tsx types it.
  function runesExport() {
    const exported = `{${entries(exportsOf)}}`;
    const bindable = `$$check.bindings(${bindings.length > 0 ? bindings.map((b) => JSON.stringify(b)).join(", ") : '""'})`;
    const none = isTs
      ? "{} as Record<string, never>"
      : "/** @type {Record<string, never>} */({})";
    out.raw(
      `return { props: ${runesProps ?? none}, exports: ${exported}, bindings: ${bindable}, slots: {}, events: {} };\n}\n`,
    );
    if (isTs && typeParams.length > 0) {
      const names = typeParamNames;
      const args = `<${names.join(", ")}>`;
      const part = (name: string) => `ReturnType<$$Render${args}["${name}"]>`;
      const renderType = topLevelAwait
        ? `Awaited<ReturnType<typeof $$render${args}>>`
        : `ReturnType<typeof $$render${args}>`;
      const method = (name: string) =>
        `${name}(): ${renderType}["${name}"] { return null as any; }`;
      out.raw(
        `class $$Render${generics} { ${method("props")} ${method("events")} ${method("slots")} bindings() { return ${bindable}; } ${method("exports")} }\n` +
          `interface $$Generic { new ${generics}(options: import("svelte").ComponentConstructorOptions<${part("props")}>): import("svelte").SvelteComponent<${part("props")}, ${part("events")}, ${part("slots")}> & { $$bindings?: ${part("bindings")} } & ${part("exports")}; ${generics}(internal: unknown, props: ${part("props")} & {}): ${part("exports")}; z_$$bindings?: ReturnType<$$Render<${names.map(() => "any").join(", ")}>["bindings"]>; }\n` +
          `const $$Component: $$Generic = null as any;\ntype $$Component${generics} = InstanceType<typeof $$Component${args}>;\n`,
      );
    } else if (!isTs && jsGenerics.params.length > 0) {
      // The TS form above, as JSDoc. `$$render<T>` names the props a use
      // infers, so the default export stays generic.
      const { names } = jsGenerics;
      const params = `<${jsGenerics.params.join(", ")}>`;
      const args = `<${names.join(", ")}>`;
      const render = (typeArgs: string) =>
        topLevelAwait
          ? `Awaited<ReturnType<typeof $$render${typeArgs}>>`
          : `ReturnType<typeof $$render${typeArgs}>`;
      const part = (name: string) => `${render(args)}["${name}"]`;
      const anyArgs = `<${names.map(() => "any").join(", ")}>`;
      out.raw(
        `/** @typedef {{ new ${params}(options: import("svelte").ComponentConstructorOptions<${part("props")}>): import("svelte").SvelteComponent<${part("props")}, ${part("events")}, ${part("slots")}> & { $$bindings?: ${part("bindings")} } & ${part("exports")}; ${params}(internal: unknown, props: ${part("props")} & {}): ${part("exports")}; z_$$bindings?: ${render(anyArgs)}["bindings"]; }} $$Generic */\n` +
          "const $$Component = /** @type {$$Generic} */ (/** @type {unknown} */ (null));\n" +
          `/**\n${jsGenerics.tags.join("\n")}\n * @typedef {InstanceType<typeof $$Component${args}>} $$Component\n */\n`,
      );
    } else {
      if (topLevelAwait) out.raw("const $$$render = await $$render();\n");
      const rendered = renderedType();
      declareComponent(
        `import("svelte").Component<${rendered}["props"], ${rendered}["exports"], ${rendered}["bindings"]>`,
      );
      out.raw(
        isTs
          ? "type $$Component = ReturnType<typeof $$Component>;\n"
          : "/** @typedef {ReturnType<typeof $$Component>} $$Component */\n",
      );
    }
    out.raw("export default $$Component;\n");
  }
}
