import { bySize, isObject, withProperty, withoutProperty, type Json } from "./json.js";

export const SIMPLE: Json[] = [0, "", [], {}, 1, null, "a", true, false];

/** Values one step simpler than this one, big steps first. */
function* simpler(value: Json): Generator<Json> {
  yield* SIMPLE;
  if (typeof value === "number") {
    yield Math.trunc(value);
    yield Math.round(value / 10);
    yield Math.round(value / 2);
    yield value > 0 ? value - 1 : value + 1;
  } else if (typeof value === "string") {
    const letters = [...value];
    yield "a".repeat(letters.length);
    for (let size = Math.ceil(letters.length / 2); size >= 1; size = Math.floor(size / 2)) {
      for (let at = 0; at < letters.length; at += size) yield [...letters.slice(0, at), ...letters.slice(at + size)].join("");
    }
  } else if (Array.isArray(value)) {
    yield* value;
    for (let size = Math.ceil(value.length / 2); size >= 1; size = Math.floor(size / 2)) {
      for (let at = 0; at < value.length; at += size) yield [...value.slice(0, at), ...value.slice(at + size)];
    }
    for (const [i, item] of value.entries()) for (const next of simpler(item)) yield value.map((old, j) => (i === j ? next : old));
  } else if (isObject(value)) {
    yield* Object.values(value);
    for (const key of Object.keys(value)) yield withoutProperty(value, key);
    for (const [key, item] of Object.entries(value)) for (const next of simpler(item)) yield withProperty(value, key, next);
  }
}

/**
 * Makes a value smaller for as long as `keep` agrees. When it returns before
 * running out of `limit`, no single step in `simpler` gives a smaller value.
 */
export function shrink(value: Json, keep: (value: Json) => boolean, limit = 20_000): Json {
  let current = value;
  const refused = new Set<string>();
  let left = limit;
  for (let changed = true; changed; ) {
    changed = false;
    for (const candidate of simpler(current)) {
      // Every step has to go down in one fixed order, so this always ends.
      if (bySize(candidate, current) >= 0) continue;
      const text = JSON.stringify(candidate);
      if (refused.has(text)) continue;
      if (left-- <= 0) return current;
      if (keep(candidate)) {
        current = candidate;
        changed = true;
        break;
      }
      refused.add(text);
    }
  }
  return current;
}
