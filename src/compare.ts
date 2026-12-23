import { bySize, isObject, parsePointer, replaceAt, type Json } from "./json.js";
import { isDeclared, mainReason, type Reason } from "./explain.js";
import { Prover } from "./prove.js";
import { Search } from "./search.js";
import { shrink, SIMPLE } from "./shrink.js";
import { CannotCompare, detectDraft, Side, type Draft, type SideInput } from "./side.js";

export interface CompareOptions {
  /** Draft for schemas without `$schema`. Overrides `$schema` when set. Default: 07, as in Ajv. */
  draft?: Draft;
  /** Check `format` with ajv-formats. Default: true. */
  formats?: boolean;
  /** Stop after trying this many values. Default: 1000000. */
  budget?: number;
}

export interface Break extends Reason {
  /** Accepted by the old schema and refused by the new one. Checked with Ajv after a trip through JSON text. */
  document: Json;
  /** The refused property is one that the old schema accepted only because it never mentioned it. */
  undeclared: boolean;
  /** Other documents refused by the same rule for another name or value. */
  similar: { document: Json; detail: string | undefined }[];
}

export interface Comparison {
  /**
   * - `broken`: there is at least one verified document in `breaks`.
   * - `none-found`: the search found nothing. This is not a promise.
   * - `proven`: every document the old schema accepts is accepted by the new one.
   */
  verdict: "broken" | "none-found" | "proven";
  breaks: Break[];
  /** Values given to Ajv during the search, parts of documents included. */
  tried: number;
  /** Different whole documents among them that the old schema accepted. */
  accepted: number;
  /** The search stopped at its budget, so there may be more. */
  exhausted: boolean;
  oldDraft: Draft;
  newDraft: Draft;
}

function open(old: SideInput, next: SideInput, options: CompareOptions): [Side, Side] {
  const formats = options.formats ?? true;
  const make = (unicode: boolean): [Side, Side] => [
    new Side(old, options.draft ?? detectDraft(old.root.schema) ?? "07", formats, unicode),
    new Side(next, options.draft ?? detectDraft(next.root.schema) ?? "07", formats, unicode),
  ];
  try {
    return make(true);
  } catch (error) {
    // Many public schemas have patterns like [\w\-] that are invalid with the "u" flag Ajv adds. Both sides change together.
    if (!/invalid regular expression/i.test((error as Error).message)) throw error;
    return make(false);
  }
}

/** Every string that appears anywhere in a schema, as a name or a value. */
function words(value: Json, found = new Set<string>()): Set<string> {
  if (typeof value === "string") found.add(value);
  else if (Array.isArray(value)) for (const item of value) words(item, found);
  else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      found.add(key);
      words(item, found);
    }
  }
  return found;
}

export function compareInputs(oldInput: SideInput, newInput: SideInput, options: CompareOptions = {}): Comparison {
  const budget = options.budget ?? 1_000_000;
  if (!Number.isInteger(budget) || budget < 1) throw new CannotCompare("the budget must be a whole number above 0");
  const [old, next] = open(oldInput, newInput, options);
  const drafts = { oldDraft: old.draft, newDraft: next.draft };
  const prover = new Prover();
  if (prover.implies([old.root], [next.root])) return { verdict: "proven", breaks: [], tried: 0, accepted: 0, exhausted: false, ...drafts };

  const search = new Search(prover, old.root, next.root, budget);
  const known = words([oldInput.root, ...oldInput.others].map(({ schema }) => schema));
  const breaking = (value: Json): boolean => (old.validate(value) as boolean) && !(next.validate(value) as boolean);
  /** Two documents with the same key are the same news. */
  const keyFor = (value: Json): string => {
    const { path, schemaPath, keyword, detail } = mainReason(next.explain(value), old);
    const place = `${isDeclared(old.root, value, path) ? "" : "undeclared "}${schemaPath}`;
    if (detail === undefined) return place;
    if (keyword === "required") return `${place} ${detail}`;
    const name = keyword === "enum" && detail.startsWith('"') ? (JSON.parse(detail) as string) : detail;
    return known.has(name) ? `${place} ${detail}` : place;
  };

  /** Places that are refused for something else. A good document shows one problem. */
  const distractions = (value: Json): string[] => {
    const errors = next.explain(value);
    const { path } = mainReason(errors, old);
    const inside = (a: string, b: string) => a === b || a.startsWith(`${b}/`);
    return [...new Set(errors.map((error) => error.instancePath))].filter((other) => !inside(other, path) && !inside(path, other));
  };
  const focus = (value: Json, key: string): Json => {
    let current = value;
    for (const path of distractions(value).slice(0, 20)) {
      const count = distractions(current).length;
      for (const other of [undefined, ...SIMPLE]) {
        const candidate = replaceAt(current, parsePointer(path), other);
        if (!breaking(candidate) || keyFor(candidate) !== key || distractions(candidate).length >= count) continue;
        current = candidate;
        break;
      }
    }
    return current;
  };

  const smallest = new Map<string, Json>();
  const collect = (candidate: Json) => {
    // What is reported is text, so text is what gets checked.
    const value = JSON.parse(JSON.stringify(candidate)) as Json;
    if (!breaking(value)) return;
    const key = keyFor(value);
    const before = smallest.get(key);
    if (before === undefined || bySize(value, before) < 0) smallest.set(key, value);
  };
  search.documents().forEach(collect);
  for (const value of search.randomDocuments(smallest.size > 0 ? 500 : 4000)) collect(value);
  if (search.accepted.size === 0) {
    throw new CannotCompare(`${oldInput.name}: could not build a single document that the old schema accepts, so nothing was compared`);
  }

  const groups = new Map<string, { document: Json; reason: Reason; undeclared: boolean }[]>();
  for (const [key, value] of smallest) {
    const start = focus(value, key);
    let most = distractions(start).length;
    const document = shrink(start, (smaller) => {
      const copy = JSON.parse(JSON.stringify(smaller)) as Json;
      if (!breaking(copy) || keyFor(copy) !== key) return false;
      const count = distractions(copy).length;
      if (count > most) return false;
      most = count;
      return true;
    });
    const reason = mainReason(next.explain(document), old);
    const undeclared = !isDeclared(old.root, document, reason.path);
    const group = reason.keyword === "required" ? key : `${undeclared} ${reason.schemaPath}`;
    const list = groups.get(group) ?? [];
    list.push({ document, reason, undeclared });
    groups.set(group, list);
  }
  const breaks = [...groups.values()].map((list): Break => {
    const [first, ...rest] = list.sort((a, b) => bySize(a.document, b.document)) as [(typeof list)[0], ...typeof list];
    return { document: first.document, ...first.reason, undeclared: first.undeclared, similar: rest.map(({ document, reason }) => ({ document, detail: reason.detail })) };
  });
  breaks.sort((a, b) => Number(a.undeclared) - Number(b.undeclared) || bySize(a.document, b.document));
  return {
    verdict: breaks.length > 0 ? "broken" : "none-found",
    breaks,
    tried: Math.min(search.tried, budget),
    accepted: search.accepted.size,
    exhausted: search.exhausted,
    ...drafts,
  };
}

/** Compares two schemas that need no other files. */
export function compare(oldSchema: Json, newSchema: Json, options: CompareOptions = {}): Comparison {
  const input = (name: string, schema: Json): SideInput => ({ name, root: { uri: "vira-casaca://schema/schema.json", schema }, others: [] });
  return compareInputs(input("old schema", oldSchema), input("new schema", newSchema), options);
}
