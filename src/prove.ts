import { deepEqual, isObject, own, sameMembers, type Json } from "./json.js";
import type { Node } from "./side.js";
import {
  branches, commonKinds, dependentNames, dependentNodes, itemNodes, itemsOf, keyword, kinds, limits, listOf, mapOf,
  numberOf, propertyNodes, required, type Kind,
} from "./views.js";

const ANYTHING: Node[] = [];

/** Keywords compared as plain values, and where the order of a list means nothing. */
const PLAIN = [
  "const", "exclusiveMaximum", "exclusiveMinimum", "format", "maxContains", "maximum", "maxItems", "maxLength",
  "maxProperties", "minContains", "minimum", "minItems", "minLength", "minProperties", "multipleOf", "nullable",
  "pattern", "uniqueItems",
];
const SETS = ["enum", "required"];
const SCHEMAS = [
  "additionalItems", "additionalProperties", "contains", "else", "if", "items", "not", "propertyNames", "then",
  "unevaluatedItems", "unevaluatedProperties",
];
const SCHEMA_LISTS = ["allOf", "anyOf", "items", "oneOf", "prefixItems"];
const SCHEMA_MAPS = ["dependencies", "dependentRequired", "dependentSchemas", "patternProperties", "properties"];

interface Given {
  node: Node;
  /** This anyOf, oneOf or if was already split into cases. */
  split?: boolean;
}

/**
 * Tries to show that every value the old schema accepts is accepted by the new
 * one. `true` is a proof. `false` only means that these rules were not enough.
 *
 * The rules are simple on purpose: each one compares keywords in a way that
 * holds for every value. The search skips parts that are proved, so this also
 * keeps it away from everything that did not change.
 */
export class Prover {
  private readonly proved: string[] = [];
  private readonly provedSet = new Set<string>();
  private readonly failed = new Set<string>();
  private readonly pending = new Map<string, number>();
  private readonly sameKnown = new Map<string, boolean>();
  private steps = 0;
  /** How often an answer was "no" only because of a circle or the budget. */
  private guesses = 0;

  constructor(private readonly budget = 400_000) {}

  implies(old: Node[], next: Node[]): boolean {
    return this.all(old.map((node) => ({ node })), next, 0);
  }

  private all(old: Given[], next: Node[], level: number): boolean {
    return next.every((node) => this.one(old, node, level));
  }

  private one(old: Given[], next: Node, level: number): boolean {
    if (next.schema === true) return true;
    const given = flatten(old);
    if (given.some(({ node }) => node.schema === false)) return true;
    if (next.schema === false) return commonKinds(given.map((g) => g.node)).size === 0;

    const key = `${given.map((g) => `${g.node.id}${g.split ? "*" : ""}`).sort().join(" & ")} => ${next.id}`;
    if (this.provedSet.has(key)) return true;
    if (this.failed.has(key)) return false;
    const started = this.pending.get(key);
    // Back at the same question about a smaller part of the value: induction. About the same value: a circle.
    if (started !== undefined) return started < level || this.guess();
    if (++this.steps > this.budget) return this.guess();

    const mark = this.proved.length;
    const guesses = this.guesses;
    this.pending.set(key, level);
    const result = this.decide(given, next, level);
    this.pending.delete(key);
    if (result) {
      this.proved.push(key);
      this.provedSet.add(key);
    } else {
      // Whatever was proved since then may have assumed this.
      for (const assumed of this.proved.splice(mark)) this.provedSet.delete(assumed);
      if (guesses === this.guesses) this.failed.add(key);
    }
    return result;
  }

  private guess(): false {
    this.guesses++;
    return false;
  }

  private decide(given: Given[], next: Node, level: number): boolean {
    const nodes = given.map((g) => g.node);
    if (nodes.some((node) => this.same(node, next))) return true;
    const values = finiteValues(nodes);
    if (values) {
      return values.every((value) => !nodes.every((node) => node.side.accepts(node, value)) || next.side.accepts(next, value, false));
    }
    if (this.keywords(given, nodes, next, level)) return true;

    // Every value is in one of the old schema's cases, so it is enough to prove each case.
    for (const [i, { node, split }] of given.entries()) {
      if (split) continue;
      const rest = given.map((g, j) => (i === j ? { node, split: true } : g));
      const cases = [branches(node, "anyOf"), branches(node, "oneOf")].filter((list) => list.length > 0);
      if (cases.length > 0) return cases.some((list) => list.every((branch) => this.one([...rest, { node: branch }], next, level)));
      if (keyword(node, "if") !== undefined && (keyword(node, "then") !== undefined || keyword(node, "else") !== undefined)) {
        const when = (name: string): Given[] => (keyword(node, name) === undefined ? [] : [{ node: node.side.child(node, name) }]);
        const met = [...rest, { node: node.side.child(node, "if") }, ...when("then")];
        return this.one(met, next, level) && this.one([...rest, ...when("else")], next, level);
      }
    }
    return false;
  }

  /** Every keyword of the new schema must follow from the old one. */
  private keywords(given: Given[], old: Node[], next: Node, level: number): boolean {
    const possible = commonKinds(old);
    const may = (...list: Kind[]) => list.some((kind) => possible.has(kind));
    const { side } = next;
    const has = (name: string) => keyword(next, name) !== undefined;
    const child = (name: string) => side.child(next, name);
    const equalIn = (name: string) => old.some((node) => deepEqual(keyword(node, name), keyword(next, name)));

    if (["$dynamicRef", "$recursiveRef", "unevaluatedItems", "unevaluatedProperties", "discriminator"].some(has)) return false;
    if (has("const") || has("enum")) return false;
    for (const name of ["not", "contains"]) {
      const unchanged = (node: Node) =>
        keyword(node, name) !== undefined &&
        this.same(node.side.child(node, name), child(name)) &&
        ["minContains", "maxContains"].every((count) => name === "not" || deepEqual(keyword(node, count), keyword(next, count)));
      if (has(name) && !old.some(unchanged)) return false;
    }
    const allowed = kinds(next);
    if ([...possible].some((kind) => !allowed.has(kind))) return false;

    if (has("$ref")) {
      const target = side.target(next);
      if (!target || !this.one(given, target, level)) return false;
    }
    if (!branches(next, "allOf").every((branch) => this.one(given, branch, level))) return false;
    const any = branches(next, "anyOf");
    if (any.length > 0 && !any.some((branch) => this.one(given, branch, level))) return false;
    const exactly = branches(next, "oneOf");
    if (exactly.length > 0 && !this.exactlyOne(given, old, exactly, level)) return false;
    if (has("if")) {
      const condition = child("if");
      const met = old.filter((node) => keyword(node, "if") !== undefined && this.same(node.side.child(node, "if"), condition));
      const when = (name: string): Given[] =>
        met.filter((node) => keyword(node, name) !== undefined).map((node) => ({ node: node.side.child(node, name) }));
      if (has("then") && !this.one([...given, ...when("then")], child("then"), level)) return false;
      if (has("else") && !this.one([...given, ...when("else")], child("else"), level)) return false;
    }

    if (may("integer", "fraction")) {
      for (const end of ["minimum", "maximum"] as const) {
        const sign = end === "minimum" ? 1 : -1;
        const holds = limits(next, end).every((limit) =>
          old.some((node) =>
            limits(node, end).some((o) => sign * (o.value - limit.value) > 0 || (o.value === limit.value && (o.exclusive || !limit.exclusive))),
          ),
        );
        if (!holds) return false;
      }
      const step = numberOf(next, "multipleOf");
      if (step !== undefined && !(step === 1 && !may("fraction"))) {
        const steps = old.map((node) => numberOf(node, "multipleOf"));
        if (!steps.some((o) => o === step || (o !== undefined && Number.isSafeInteger(o) && Number.isSafeInteger(step) && o % step === 0))) return false;
      }
    }
    // ajv-formats has formats for numbers too.
    if (may("integer", "fraction", "string") && side.formats && has("format") && !equalIn("format")) return false;
    if (may("string")) {
      if (has("pattern") && !equalIn("pattern")) return false;
      if (!atLeast(old, next, "minLength", 0) || !atMost(old, next, "maxLength")) return false;
    }
    if (may("array") && !this.array(old, next, level)) return false;
    if (may("object") && !this.object(given, old, next, level)) return false;
    return true;
  }

  private exactlyOne(given: Given[], old: Node[], list: Node[], level: number): boolean {
    const unchanged = old.some((node) => {
      const before = branches(node, "oneOf");
      return before.length === list.length && before.every((branch, i) => this.same(branch, list[i]!));
    });
    if (unchanged) return true;
    return list.some((branch) => {
      if (!this.one(given, branch, level)) return false;
      const possible = commonKinds([...old, ...flatten([{ node: branch }]).map((g) => g.node)]);
      return list.every((other) => {
        if (other === branch) return true;
        const others = commonKinds(flatten([{ node: other }]).map((g) => g.node));
        return ![...possible].some((kind) => others.has(kind));
      });
    });
  }

  private array(old: Node[], next: Node, level: number): boolean {
    const most = Math.min(...old.map((node) => numberOf(node, "maxItems") ?? Infinity));
    if (!atLeast(old, next, "minItems", 0) || !atMost(old, next, "maxItems")) return false;
    if (keyword(next, "uniqueItems") === true && most > 1 && !old.some((node) => keyword(node, "uniqueItems") === true)) return false;
    const count = Math.max(...[...old, next].map((node) => itemsOf(node).first.length));
    // The last round stands for all later items.
    for (let i = 0; i <= count && i < most; i++) {
      if (!this.inside(old.flatMap((node) => itemNodes(node, i)), itemNodes(next, i), level)) return false;
    }
    return true;
  }

  private object(given: Given[], old: Node[], next: Node, level: number): boolean {
    const present = new Set(old.flatMap(required));
    if (!required(next).every((name) => present.has(name))) return false;
    if (!atLeast(old, next, "minProperties", present.size) || !atMost(old, next, "maxProperties")) return false;

    const propertiesOf = (name: string) => old.flatMap((node) => propertyNodes(node, name));
    const forbidden = (name: string) => propertiesOf(name).some((node) => node.schema === false);
    for (const [name, needed] of dependentNames(next)) {
      const holds =
        forbidden(name) ||
        needed.every((other) => present.has(other) || old.some((node) => dependentNames(node).some(([n, list]) => n === name && list.includes(other))));
      if (!holds) return false;
    }
    for (const [name, schema] of dependentNodes(next)) {
      const known = old.flatMap(dependentNodes).filter(([n]) => n === name).map(([, node]) => ({ node }));
      if (!forbidden(name) && !this.one([...given, ...known], schema, level)) return false;
    }

    const names = new Set([...old, next].flatMap((node) => Object.keys(mapOf(node, "properties"))));
    for (const name of present) names.add(name);
    for (const name of names) if (!this.inside(propertiesOf(name), propertyNodes(next, name), level)) return false;

    // Names that neither schema spells out.
    const patterns = Object.keys(mapOf(next, "patternProperties"));
    for (const pattern of patterns) {
      const known = old.flatMap((node) => {
        const own = Object.keys(mapOf(node, "patternProperties"));
        if (own.includes(pattern)) return [node.side.child(node, "patternProperties", pattern)];
        return own.length === 0 ? additional(node) : [];
      });
      if (!this.inside(known, [next.side.child(next, "patternProperties", pattern)], level)) return false;
    }
    if (keyword(next, "additionalProperties") !== undefined) {
      const rest = [next.side.child(next, "additionalProperties")];
      const plain = old.filter((node) => Object.keys(mapOf(node, "patternProperties")).length === 0).flatMap(additional);
      const holds =
        this.inside(plain, rest, level) ||
        old.some((node) => {
          const others = Object.keys(mapOf(node, "patternProperties")).filter((pattern) => !patterns.includes(pattern));
          const options = [additional(node), ...others.map((pattern) => [node.side.child(node, "patternProperties", pattern)])];
          return options.every((option) => this.inside([...plain, ...option], rest, level));
        });
      if (!holds) return false;
    }
    if (keyword(next, "propertyNames") !== undefined) {
      const rule = next.side.child(next, "propertyNames");
      const unchanged = old.some((node) => keyword(node, "propertyNames") !== undefined && this.same(node.side.child(node, "propertyNames"), rule));
      const closed = old.some((node) => keyword(node, "additionalProperties") === false && Object.keys(mapOf(node, "patternProperties")).length === 0);
      if (!unchanged && !(closed && [...names].every((name) => forbidden(name) || rule.side.accepts(rule, name, false)))) return false;
    }
    return true;
  }

  private inside(old: Node[], next: Node[], level: number): boolean {
    return this.all(old.map((node) => ({ node })), next, level + 1);
  }

  /** The same rules, wherever they are written. Titles, descriptions and defaults do not count. */
  same(a: Node, b: Node): boolean {
    const key = `${a.id} = ${b.id}`;
    const known = this.sameKnown.get(key);
    if (known !== undefined) return known;
    if (!a.side.provable || !b.side.provable) return false;
    const assumed = new Set<string>();
    const result = this.compare(a, b, assumed);
    if (result) for (const pair of assumed) this.sameKnown.set(pair, true);
    return result;
  }

  private compare(a: Node, b: Node, assumed: Set<string>): boolean {
    const result = this.compareRules(a, b, assumed);
    // A difference stays a difference, whatever was assumed on the way to it.
    if (!result) this.sameKnown.set(`${a.id} = ${b.id}`, false);
    return result;
  }

  private compareRules(a: Node, b: Node, assumed: Set<string>): boolean {
    const from = skipReferences(a);
    const to = skipReferences(b);
    if (!from || !to) return false;
    const key = `${from.id} = ${to.id}`;
    const known = this.sameKnown.get(key);
    if (known !== undefined) return known;
    if (assumed.has(key)) return true;
    assumed.add(key);
    assumed.add(`${a.id} = ${b.id}`);
    if (typeof from.schema === "boolean" || typeof to.schema === "boolean") return from.schema === to.schema;
    const pair = (name: string): [Json | undefined, Json | undefined] => [keyword(from, name), keyword(to, name)];
    const inner = (...path: string[]) => this.compare(from.side.child(from, ...path), to.side.child(to, ...path), assumed);

    if (!sameMembers([...kinds(from)], [...kinds(to)])) return false;
    if (!PLAIN.every((name) => (name === "format" && !from.side.formats) || deepEqual(...pair(name)))) return false;
    for (const name of SETS) {
      const [x, y] = pair(name);
      if ((x === undefined) !== (y === undefined)) return false;
      if (x !== undefined && !sameMembers(x as Json[], y as Json[])) return false;
    }
    if (keyword(from, "$ref") !== undefined || keyword(to, "$ref") !== undefined) {
      const [x, y] = [from.side.target(from), to.side.target(to)];
      if (!x || !y || !this.compare(x, y, assumed)) return false;
    }
    for (const name of new Set([...SCHEMAS, ...SCHEMA_LISTS])) {
      const [x, y] = pair(name);
      if (x === undefined && y === undefined) continue;
      if (x === undefined || y === undefined || Array.isArray(x) !== Array.isArray(y)) return false;
      if (Array.isArray(x)) {
        if (x.length !== (y as Json[]).length || !x.every((_, i) => inner(name, String(i)))) return false;
      } else if (!inner(name)) return false;
    }
    for (const name of SCHEMA_MAPS) {
      const [x, y] = pair(name).map((value) => (isObject(value) ? value : {})) as [Record<string, Json>, Record<string, Json>];
      const keys = Object.keys(x);
      if (keys.length !== Object.keys(y).length) return false;
      for (const entry of keys) {
        const [v, w] = [own(x, entry), own(y, entry)];
        if (w === undefined || Array.isArray(v) !== Array.isArray(w)) return false;
        if (Array.isArray(v) ? !sameMembers(v, w as Json[]) : !inner(name, entry)) return false;
      }
    }
    return true;
  }
}

function skipReferences(node: Node): Node | undefined {
  const seen = new Set<Node>();
  let current = node;
  while (isObject(current.schema) && keyword(current, "$ref") !== undefined) {
    const rules = Object.keys(current.schema).filter((name) => name !== "$ref" && RULES.has(name) && keyword(current, name) !== undefined);
    if (rules.length > 0) return current;
    if (seen.has(current)) return undefined;
    seen.add(current);
    const target = current.side.target(current);
    if (!target) return undefined;
    current = target;
  }
  return current;
}
const RULES = new Set(["type", ...PLAIN, ...SETS, ...SCHEMAS, ...SCHEMA_LISTS, ...SCHEMA_MAPS]);

/** Adds everything a node pulls in without a choice: `$ref` and `allOf`. */
function flatten(given: Given[]): Given[] {
  const found = new Map<Node, Given>();
  const queue = [...given];
  for (let entry = queue.shift(); entry; entry = queue.shift()) {
    const known = found.get(entry.node);
    if (known) {
      if (entry.split) known.split = true;
      continue;
    }
    found.set(entry.node, { ...entry });
    const target = keyword(entry.node, "$ref") === undefined ? undefined : entry.node.side.target(entry.node);
    if (target) queue.push({ node: target });
    for (const branch of branches(entry.node, "allOf")) queue.push({ node: branch });
  }
  return [...found.values()].filter(({ node }) => node.schema !== true);
}

/** All values, when the schemas leave only a few. Some of them may still be refused. */
function finiteValues(nodes: Node[]): Json[] | undefined {
  for (const node of nodes) {
    if (keyword(node, "const") !== undefined) return [keyword(node, "const")!];
    if (keyword(node, "enum") !== undefined) return listOf(node, "enum");
  }
  const possible = [...commonKinds(nodes)];
  if (!possible.every((kind) => kind === "null" || kind === "boolean")) return undefined;
  return possible.flatMap((kind): Json[] => (kind === "null" ? [null] : [false, true]));
}

const additional = (node: Node): Node[] =>
  keyword(node, "additionalProperties") === undefined ? ANYTHING : [node.side.child(node, "additionalProperties")];

const atLeast = (old: Node[], next: Node, name: string, known: number): boolean =>
  Math.max(known, ...old.map((node) => numberOf(node, name) ?? 0)) >= (numberOf(next, name) ?? 0);
const atMost = (old: Node[], next: Node, name: string): boolean =>
  Math.min(...old.map((node) => numberOf(node, name) ?? Infinity)) <= (numberOf(next, name) ?? Infinity);
