import { bySize, deepEqual, isObject, own, typeName, withProperty, withoutProperty, type Json, type JsonObject } from "./json.js";
import type { Prover } from "./prove.js";
import { Random } from "./random.js";
import type { Node } from "./side.js";
import { fromFormat, fromPattern } from "./strings.js";
import {
  branches, commonKinds, dependentNames, dependentNodes, itemNodes, itemsOf, keyword, limits, listOf, mapOf, numberOf,
  propertyNodes, required, type Kind,
} from "./views.js";

/** A schema that a value must satisfy, or must not. */
interface Rule {
  node: Node;
  not?: boolean;
}

/** One way through all anyOf, oneOf and if. `not` holds what must be refused on that way. */
interface Way {
  nodes: Node[];
  not: Node[];
}

const MAX_WAYS = 400;
const MAX_FOUND = 300;
const MAX_LENGTH = 5000;
const MAX_ITEMS = 300;
const PLAIN_VALUES: Json[] = [null, false, 0, "", [], {}, true, 1, "a", 0.5, [null], [0], [""], { a: null }];

export class OutOfBudget extends Error {}

/**
 * Looks for values that the old schema accepts and the new one refuses. It
 * walks both schemas together and builds values around each difference. All of
 * this is guesswork: Ajv decides about every value.
 */
export class Search {
  /** How many values were tried, whole documents and parts of them. */
  tried = 0;
  /** The different whole documents that the old schema accepted. */
  readonly accepted = new Set<string>();
  private readonly found = new Map<string, Json[]>();
  private readonly samples = new Map<string, Json[]>();
  private readonly sampling = new Set<string>();
  private cut = false;

  constructor(private readonly prover: Prover, private readonly old: Node, private readonly next: Node, private readonly budget: number) {}

  /** Whole documents that the old schema accepts and the new one refuses. */
  documents(): Json[] {
    const old = [{ node: this.old }];
    const next = [[{ node: this.next }]];
    try {
      for (const value of this.sample(old)) this.accepted.add(JSON.stringify(value));
      return this.breaking(old, next);
    } catch (error) {
      if (!(error instanceof OutOfBudget)) throw error;
      return this.found.get(searchKey(old, next)) ?? [];
    }
  }

  /** Random documents, for what the walk through both schemas did not think of. */
  *randomDocuments(count: number): Generator<Json> {
    const random = new Random(1);
    const seen = new Set<string>();
    const hints = ways([{ node: this.next }]).flatMap((way) => way.nodes);
    try {
      for (let i = 0; i < count; i++) {
        const value = this.random([{ node: this.old }], hints, random);
        if (value === undefined) continue;
        const text = JSON.stringify(value);
        if (seen.has(text)) continue;
        seen.add(text);
        this.spend();
        if (!this.old.side.accepts(this.old, value)) continue;
        this.accepted.add(text);
        if (!this.next.side.accepts(this.next, value)) yield value;
      }
    } catch (error) {
      if (!(error instanceof OutOfBudget)) throw error;
    }
  }

  get exhausted(): boolean {
    return this.tried > this.budget;
  }

  private spend(): void {
    if (++this.tried > this.budget) throw new OutOfBudget();
  }

  private accepts(rules: Rule[], value: Json): boolean {
    return rules.every(({ node, not }) => node.side.accepts(node, value) !== Boolean(not));
  }

  /**
   * Values that satisfy `old` and none of the alternatives in `next`.
   */
  breaking(old: Rule[], next: Rule[][]): Json[] {
    if (next.length === 0 || next.some((rules) => rules.length === 0)) return [];
    const positive = old.filter((rule) => !rule.not).map((rule) => rule.node);
    if (next.some((rules) => rules.every((rule) => !rule.not) && this.prover.implies(positive, rules.map((rule) => rule.node)))) return [];
    const key = searchKey(old, next);
    const known = this.found.get(key);
    // A place that contains itself has nothing smaller to add.
    if (known) return known;
    const result: Json[] = [];
    this.found.set(key, result);

    const reasons = new Set<string>();
    const seen = new Set<string>();
    const tryValue = (value: Json | undefined): boolean => {
      if (value === undefined || result.length >= MAX_FOUND) return false;
      const text = JSON.stringify(value);
      if (seen.has(text)) return false;
      seen.add(text);
      this.spend();
      if (!this.accepts(old, value)) return false;
      if (old.length === 1 && old[0]!.node === this.old) this.accepted.add(text);
      if (next.some((rules) => this.accepts(rules, value))) return false;
      const reason = next.map((rules) => this.reason(rules, value)).join(" | ");
      if (reasons.has(reason)) return true;
      reasons.add(reason);
      result.push(value);
      return true;
    };

    const nextWays = next.flatMap((rules) => ways(rules));
    const nextNodes = [...new Set(nextWays.flatMap((way) => way.nodes))];
    const oldWays = ways(old);
    this.across(oldWays, old, nextNodes, nextWays, tryValue);
    for (const way of oldWays) {
      const possible = commonKinds(way.nodes);
      for (const value of this.simple(way, nextNodes, possible)) tryValue(value);
      if (possible.has("array")) this.arrays(way, nextWays, tryValue);
      if (possible.has("object")) this.objects(way, nextWays, tryValue);
    }
    result.sort(bySize);
    return result;
  }

  private reason(rules: Rule[], value: Json): string {
    for (const { node, not } of rules) {
      if (node.side.accepts(node, value) !== Boolean(not)) continue;
      const error = not ? undefined : node.side.firstError(node);
      return error ? `${node.id} ${error.schemaPath} ${error.keyword === "enum" ? JSON.stringify(value) : JSON.stringify(error.params)}` : node.id;
    }
    return "";
  }

  /** Values that satisfy the rules, smallest first. */
  sample(rules: Rule[], count = 3): Json[] {
    const key = keyOf(rules);
    const known = this.samples.get(key);
    if (known) return known;
    if (this.sampling.has(key) || this.sampling.size > 40) {
      this.cut = true;
      return [];
    }
    this.sampling.add(key);
    const outer = this.cut;
    this.cut = false;
    const accepted: Json[] = [];
    const seen = new Set<string>();
    const offer = (value: Json | undefined) => {
      if (value === undefined) return;
      const text = JSON.stringify(value);
      if (seen.has(text)) return;
      seen.add(text);
      this.spend();
      if (this.accepts(rules, value)) accepted.push(value);
    };
    try {
      for (const value of PLAIN_VALUES) offer(value);
      if (accepted.length < count) {
        for (const way of ways(rules)) {
          const possible = commonKinds(way.nodes);
          for (const value of this.simple(way, [], possible)) {
            offer(value);
            if (accepted.length >= 4 * count) break;
          }
          if (possible.has("array")) offer(this.array(way));
          if (possible.has("object")) {
            offer(this.object(way, {}));
            if (accepted.length === 0) for (const name of namesOf([way]).slice(0, 30)) offer(this.object(way, { [name]: undefined }));
          }
          if (accepted.length >= 4 * count) break;
        }
      }
    } finally {
      this.sampling.delete(key);
    }
    const result = accepted.sort(bySize).slice(0, count);
    // An empty answer may only mean that an outer call is still working on this.
    if (result.length > 0 || !this.cut) this.samples.set(key, result);
    this.cut ||= outer;
    return result;
  }

  /** Values written in the schemas, and numbers and strings at every limit. */
  private *simple(way: Way, hints: Node[], possible: Set<Kind>): Generator<Json> {
    const all = [...way.nodes, ...hints, ...way.not];
    for (const node of all) {
      const constant = keyword(node, "const");
      if (constant !== undefined) yield constant;
      yield* listOf(node, "enum");
      if (isObject(node.schema)) {
        const fallback = own(node.schema, "default");
        if (fallback !== undefined) yield fallback;
        const examples = own(node.schema, "examples");
        if (Array.isArray(examples)) yield* examples;
      }
    }
    for (const value of PLAIN_VALUES) if (possible.has(typeName(value))) yield value;
    if (possible.has("integer") || possible.has("fraction")) yield* numbers(all);
    if (possible.has("string")) yield* strings(all);
  }

  /** Rules that only show when several parts of the new schema are looked at together. */
  private across(oldWays: Way[], old: Rule[], nextNodes: Node[], nextWays: Way[], tryValue: (value: Json | undefined) => boolean): void {
    for (const node of nextNodes) {
      const exactly = branches(node, "oneOf").slice(0, 24);
      for (const [i, one] of exactly.entries()) {
        for (const other of exactly.slice(i + 1)) for (const value of this.sample([...old, { node: one }, { node: other }])) tryValue(value);
      }
      if (keyword(node, "if") !== undefined) {
        const condition = node.side.child(node, "if");
        for (const value of this.sample([...old, { node: condition }])) tryValue(value);
        if (keyword(node, "then") !== undefined) {
          for (const value of this.breaking([...old, { node: condition }], [[{ node: node.side.child(node, "then") }]])) tryValue(value);
        }
        if (keyword(node, "else") !== undefined) {
          for (const value of this.breaking([...old, { node: condition, not: true }], [[{ node: node.side.child(node, "else") }]])) tryValue(value);
        }
      }
      for (const [name, schema] of dependentNodes(node)) {
        for (const value of this.breaking(old, [[{ node: schema }]])) {
          if (tryValue(value) || !isObject(value) || Object.hasOwn(value, name)) continue;
          for (const way of oldWays.slice(0, 20)) for (const extra of this.property(way, name)) tryValue(withProperty(value, name, extra));
        }
      }
    }
    for (const node of new Set(nextWays.flatMap((next) => next.not))) {
      for (const value of this.sample([...old, { node }])) tryValue(value);
      // Two different "not" swap sides: look for what the new one covers and the old one does not.
      for (const before of new Set(oldWays.flatMap((way) => way.not))) for (const value of this.breaking([{ node }], [[{ node: before }]])) tryValue(value);
    }
  }

  private arrays(way: Way, nextWays: Way[], tryValue: (value: Json | undefined) => boolean): void {
    const nodes = [...way.nodes, ...nextWays.flatMap((next) => next.nodes)];
    tryValue([]);
    const lengths = new Set([0, 1, 2]);
    for (const node of nodes) {
      for (const name of ["minItems", "maxItems", "minContains", "maxContains"]) {
        const limit = numberOf(node, name);
        if (limit !== undefined && limit < MAX_ITEMS) for (const length of [limit - 1, limit, limit + 1]) lengths.add(length);
      }
    }
    const count = Math.max(...nodes.map((node) => itemsOf(node).first.length));
    for (let i = 0; i <= Math.min(count, 30); i++) lengths.add(i + 1);
    const containers = nodes.filter((node) => keyword(node, "contains") !== undefined).map((node) => node.side.child(node, "contains"));
    for (const length of [...lengths].sort((a, b) => a - b)) {
      if (length < 0) continue;
      const plain = this.array(way, length);
      if (!plain) continue;
      tryValue(plain);
      if (length === 2 && plain.length === 2) tryValue([plain[0]!, plain[0]!]);
      for (const inside of containers) {
        for (const not of [true, false]) {
          const items = plain.map((item, i) => this.sample([...this.itemRules(way, i), { node: inside, not }])[0] ?? item);
          tryValue(items);
        }
      }
    }

    const alive = nextWays.filter((next) => commonKinds(next.nodes).has("array"));
    for (let i = 0; i <= Math.min(count, 30); i++) {
      const prefix = this.array(way, i + 1);
      if (!prefix || prefix.length <= i) break;
      const rules = alive.map((next) => next.nodes.flatMap((node) => itemNodes(node, i)).map((node) => ({ node })));
      for (const item of this.breaking(this.itemRules(way, i), distinct(rules))) tryValue(prefix.map((value, j) => (j === i ? item : value)));
    }
  }

  private objects(way: Way, nextWays: Way[], tryValue: (value: Json | undefined) => boolean): void {
    const alive = nextWays.filter((next) => commonKinds(next.nodes).has("object"));
    const needed = [...new Set(alive.flatMap((next) => next.nodes.flatMap(required)))];
    const names = namesOf([way, ...alive]);
    const wish = (list: string[]) => Object.fromEntries(list.map((name) => [name, undefined]));

    const small = this.object(way, {});
    tryValue(small);
    // Everything the new schema asks for, then the same with one of them missing.
    const full = this.object(way, wish(needed)) ?? small;
    tryValue(full);
    if (full) for (const name of needed) tryValue(withoutProperty(full, name));

    for (const node of alive.flatMap((next) => next.nodes)) {
      for (const name of ["minProperties", "maxProperties"]) {
        const limit = numberOf(node, name);
        if (limit === undefined || limit > MAX_ITEMS) continue;
        for (const size of [limit - 1, limit + 1]) {
          if (size < 0) continue;
          let value = this.object(way, {});
          for (const extra of [...names, ...Array.from({ length: size }, (_, i) => `x${i}`)]) {
            if (!value || Object.keys(value).length >= size) break;
            value = this.object(way, { ...value, [extra]: undefined }) ?? value;
          }
          tryValue(value);
        }
      }
      if (keyword(node, "propertyNames") !== undefined) {
        const rule = { node: node.side.child(node, "propertyNames") };
        const before = way.nodes.filter((old) => keyword(old, "propertyNames") !== undefined).map((old) => ({ node: old.side.child(old, "propertyNames") }));
        for (const name of [...this.breaking(before, [[rule]]), ...names]) if (typeof name === "string") tryValue(this.object(way, { [name]: undefined }));
      }
    }

    if (names.length <= 14) {
      for (const [i, a] of names.entries()) for (const b of names.slice(i + 1)) tryValue(this.object(way, wish([a, b])));
    }

    for (const name of names) {
      const own = way.nodes.flatMap((node) => propertyNodes(node, name));
      if (own.some((node) => node.schema === false)) continue;
      tryValue(this.object(way, { [name]: undefined }));
      const base = this.object(way, { ...wish(needed), [name]: undefined }) ?? this.object(way, { [name]: undefined });
      if (!base) continue;
      tryValue(base);
      // Alternatives that already refuse another property need no help from this one.
      const open = alive.filter((next) => {
        const others = Object.keys(base).filter((other) => other !== name);
        return (
          next.nodes.every((node) => required(node).every((other) => Object.hasOwn(base, other))) &&
          others.every((other) => next.nodes.flatMap((node) => propertyNodes(node, other)).every((node) => node.side.accepts(node, base[other]!)))
        );
      });
      const rules = open.map((next) => next.nodes.flatMap((node) => propertyNodes(node, name)).map((node) => ({ node })));
      const values = this.breaking(own.map((node) => ({ node })), distinct(rules));
      for (const value of values) if (!tryValue(withProperty(base, name, value)) && small) tryValue(withProperty(small, name, value));
    }
  }

  private itemRules(way: Way, index: number): Rule[] {
    return way.nodes.flatMap((node) => itemNodes(node, index)).map((node) => ({ node }));
  }

  private property(way: Way, name: string): Json[] {
    return this.sample(way.nodes.flatMap((node) => propertyNodes(node, name)).map((node) => ({ node })));
  }

  /** A small array for this way, of the given length if possible. */
  private array(way: Way, length?: number): Json[] | undefined {
    const least = Math.max(0, ...way.nodes.map((node) => numberOf(node, "minItems") ?? 0));
    const contains = way.nodes.filter((node) => keyword(node, "contains") !== undefined).map((node) => node.side.child(node, "contains"));
    const size = Math.max(length ?? 0, least, length === undefined ? contains.length : 0);
    if (size > MAX_ITEMS) return undefined;
    const unique = way.nodes.some((node) => keyword(node, "uniqueItems") === true);
    const items: Json[] = [];
    for (let i = 0; i < size; i++) {
      const rules = this.itemRules(way, i);
      const wanted = contains[i];
      let options = this.sample(wanted ? [...rules, { node: wanted }] : rules);
      if (unique) {
        options = options.filter((value) => !items.some((item) => deepEqual(item, value)));
        if (options.length === 0) {
          const more = ways(rules).flatMap((next) => [...this.simple(next, [], commonKinds(next.nodes))]);
          options = [...more, i + 2, `a${i}`].filter((value) => this.accepts(rules, value) && !items.some((item) => deepEqual(item, value)));
        }
      }
      if (options.length === 0) return length === undefined || i < least ? undefined : items;
      items.push(options[0]!);
    }
    return items;
  }

  /** A small object for this way that has the wished properties. Undefined values are filled in. */
  private object(way: Way, wish: Record<string, Json | undefined>, tries = { left: 24 }): JsonObject | undefined {
    const names = new Set([...way.nodes.flatMap(required), ...Object.keys(wish)]);
    for (const name of names) {
      for (const node of way.nodes) {
        for (const [key, others] of dependentNames(node)) if (key === name) for (const other of others) names.add(other);
        for (const [key, schema] of dependentNodes(node)) {
          if (key !== name || way.nodes.includes(schema)) continue;
          for (const more of ways([...way.nodes, schema].map((n) => ({ node: n }))).slice(0, 20)) {
            if (tries.left-- <= 0) return undefined;
            const value = this.object({ nodes: more.nodes, not: way.not }, wish, tries);
            if (value) return value;
          }
          return undefined;
        }
      }
    }
    let result: JsonObject = {};
    const add = (name: string): boolean => {
      const value = Object.hasOwn(wish, name) && wish[name] !== undefined ? wish[name] : this.property(way, name)[0];
      if (value === undefined) return false;
      result = withProperty(result, name, value);
      return true;
    };
    for (const name of names) if (!add(name)) return undefined;
    const least = Math.max(0, ...way.nodes.map((node) => numberOf(node, "minProperties") ?? 0));
    if (names.size < least && least <= MAX_ITEMS) {
      const rules = way.nodes.filter((node) => keyword(node, "propertyNames") !== undefined).map((node) => ({ node: node.side.child(node, "propertyNames") }));
      const extra = [...namesOf([way]), ..."abcdefgh", ...Array.from({ length: least }, (_, i) => `x${i}`)].filter((name) => this.accepts(rules, name));
      for (const name of extra) {
        if (Object.keys(result).length >= least) break;
        if (!Object.hasOwn(result, name)) add(name);
      }
    }
    return result;
  }

  /** A random value that should satisfy the rules, for what the walk did not think of. */
  private random(rules: Rule[], hints: Node[], random: Random, depth = 0): Json | undefined {
    const options = this.randomWays(rules);
    if (options.length === 0) return undefined;
    const way = random.pick(options);
    const possible = [...commonKinds(way.nodes)];
    if (possible.length === 0) return undefined;
    const kind = random.pick(possible);
    const inner = (nodes: Node[]) => this.random(nodes.map((node) => ({ node })), [], random, depth + 1);
    if (kind === "object" && depth < 6 && !way.nodes.some((node) => keyword(node, "const") !== undefined || keyword(node, "enum") !== undefined)) {
      const names = namesOf([way, { nodes: hints, not: [] }]);
      const chosen = names.filter(() => random.next() < Math.min(0.5, 6 / names.length));
      const wish: Record<string, Json | undefined> = {};
      for (const name of chosen) {
        const nodes = way.nodes.flatMap((node) => propertyNodes(node, name));
        const value = inner(nodes);
        if (value !== undefined && this.accepts(nodes.map((node) => ({ node })), value)) wish[name] = value;
      }
      return this.object(way, wish);
    }
    if (kind === "array" && depth < 6) {
      const items: Json[] = [];
      for (let i = random.below(4); i > 0; i--) {
        const item = inner(way.nodes.flatMap((node) => itemNodes(node, items.length)));
        if (item !== undefined) items.push(item);
      }
      return items;
    }
    const candidates: Json[] = [];
    for (const value of this.simple(way, hints, new Set([kind]))) {
      candidates.push(value);
      if (candidates.length > 400) break;
    }
    return candidates.length > 0 ? random.pick(candidates) : undefined;
  }

  private readonly wayCache = new Map<string, Way[]>();
  private randomWays(rules: Rule[]): Way[] {
    const key = keyOf(rules);
    let known = this.wayCache.get(key);
    if (!known) this.wayCache.set(key, (known = ways(rules)));
    return known;
  }
}

const keyOf = (rules: Rule[]): string => [...new Set(rules.map(({ node, not }) => (not ? `!${node.id}` : node.id)))].sort().join(" & ");
const searchKey = (old: Rule[], next: Rule[][]): string => `${keyOf(old)} => ${next.map(keyOf).sort().join(" | ")}`;
const distinct = (list: Rule[][]): Rule[][] => [...new Map(list.map((rules) => [keyOf(rules), rules])).values()];

/** Splits rules into the ways a value can satisfy them. */
export function ways(rules: Rule[]): Way[] {
  const result: Way[] = [];
  const visit = (queue: Rule[], nodes: Set<Node>, not: Set<Node>): void => {
    while (queue.length > 0) {
      if (result.length >= MAX_WAYS) return;
      const rule = queue[0]!;
      queue = queue.slice(1);
      const { node } = rule;
      if (rule.not) {
        if (node.schema === true) return;
        if (node.schema !== false) not = new Set(not).add(node);
        continue;
      }
      if (node.schema === false) return;
      if (node.schema === true || nodes.has(node)) continue;
      nodes = new Set(nodes).add(node);
      if (commonKinds([...nodes]).size === 0) return;
      const more: Rule[] = branches(node, "allOf").map((branch) => ({ node: branch }));
      const target = keyword(node, "$ref") === undefined ? undefined : node.side.target(node);
      if (target) more.push({ node: target });
      if (keyword(node, "not") !== undefined) more.push({ node: node.side.child(node, "not"), not: true });
      queue = [...more, ...queue];

      let choices: Rule[][] = [[]];
      for (const name of ["anyOf", "oneOf"] as const) {
        const list = branches(node, name);
        if (list.length > 0) choices = choices.flatMap((choice) => list.map((branch) => [...choice, { node: branch }]));
      }
      if (keyword(node, "if") !== undefined) {
        const part = (name: string): Rule[] => (keyword(node, name) === undefined ? [] : [{ node: node.side.child(node, name) }]);
        const condition = node.side.child(node, "if");
        choices = choices.flatMap((choice) => [
          [...choice, { node: condition, not: true }, ...part("else")],
          [...choice, { node: condition }, ...part("then")],
        ]);
      }
      if (choices.length > 1 || choices[0]!.length > 0) {
        for (const choice of choices.slice(0, MAX_WAYS)) visit([...choice, ...queue], nodes, not);
        return;
      }
    }
    result.push({ nodes: [...nodes], not: [...not] });
  };
  visit(rules, new Set(), new Set());
  return result;
}

/** Property names the schemas know, some that fit their patterns, and one nobody mentions. */
function namesOf(list: Way[]): string[] {
  const names = new Set<string>();
  const nodes = new Set(list.flatMap((way) => [...way.nodes, ...way.not]));
  for (const node of nodes) {
    for (const name of Object.keys(mapOf(node, "properties"))) names.add(name);
    for (const name of required(node)) names.add(name);
    for (const [name, others] of dependentNames(node)) for (const each of [name, ...others]) names.add(each);
    for (const [name] of dependentNodes(node)) names.add(name);
    for (const pattern of Object.keys(mapOf(node, "patternProperties"))) for (const name of fromPattern(pattern).slice(0, 4)) names.add(name);
    if (keyword(node, "propertyNames") !== undefined) {
      const rule = node.side.child(node, "propertyNames");
      for (const { nodes: inner } of ways([{ node: rule }]).slice(0, 10)) {
        for (const each of inner) {
          for (const name of listOf(each, "enum").slice(0, 50)) if (typeof name === "string") names.add(name);
          const pattern = keyword(each, "pattern");
          if (typeof pattern === "string") for (const name of fromPattern(pattern).slice(0, 4)) names.add(name);
        }
      }
    }
  }
  for (const name of ["x", "extra", "x-extra", "_", "0"]) {
    if (!names.has(name)) {
      names.add(name);
      if (name !== "x") break;
    }
  }
  return [...names];
}

function* numbers(nodes: Node[]): Generator<number> {
  const points = new Set([0, 1, -1, 2, 0.5, 1.5, -0.5, 1000, 1e6]);
  const steps = new Set<number>();
  for (const node of nodes) {
    for (const end of ["minimum", "maximum"] as const) {
      for (const { value } of limits(node, end)) for (const near of [0, 1, -1, 0.5, -0.5]) points.add(value + near);
    }
    const step = numberOf(node, "multipleOf");
    if (step !== undefined && step > 0) steps.add(step);
  }
  yield* points;
  for (const step of steps) {
    for (const point of points) {
      yield Math.floor(point / step) * step;
      yield Math.ceil(point / step) * step;
    }
    for (const other of steps) yield step * other;
    yield step / 2;
    for (const point of points) yield Math.ceil(point / step) * step + 1;
  }
}

function* strings(nodes: Node[]): Generator<string> {
  const texts = new Set(["", "a", " ", "A", "0", "-", "a b", "é", "😀", "\n", "true", "https://example.com"]);
  const lengths = new Set<number>();
  for (const node of nodes) {
    const pattern = keyword(node, "pattern");
    if (typeof pattern === "string") for (const text of fromPattern(pattern)) texts.add(text);
    const format = keyword(node, "format");
    if (typeof format === "string") for (const text of fromFormat(format)) texts.add(text);
    for (const name of ["minLength", "maxLength"]) {
      const limit = numberOf(node, name);
      if (limit !== undefined && limit < MAX_LENGTH) for (const length of [limit - 1, limit, limit + 1]) if (length > 0) lengths.add(length);
    }
    // Close to an allowed value, but not it.
    for (const value of listOf(node, "enum").slice(0, 5)) if (typeof value === "string") texts.add(value.toUpperCase()).add(`${value}a`);
  }
  yield* texts;
  for (const text of [...texts].slice(12)) {
    yield `${text}a`;
    yield `a${text}`;
    yield ` ${text}`;
  }
  for (const length of lengths) {
    for (const text of [...texts].slice(0, 60)) {
      const letters = [...text];
      if (letters.length > length) yield letters.slice(0, length).join("");
      // Repeat the last character: "https://example.com" becomes a longer address, not a broken one.
      else if (letters.length > 0) yield text + letters.at(-1)!.repeat(length - letters.length);
    }
  }
}

