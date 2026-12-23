export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Read an own property. A schema may name a property "constructor" or "toString". */
export const own = (object: JsonObject, key: string): Json | undefined =>
  Object.hasOwn(object, key) ? object[key] : undefined;

/** Copy with one property set. Works for "__proto__" too. */
export function withProperty(object: JsonObject, key: string, value: Json): JsonObject {
  const copy = { ...object };
  Object.defineProperty(copy, key, { value, enumerable: true, configurable: true, writable: true });
  return copy;
}

export function withoutProperty(object: JsonObject, key: string): JsonObject {
  const copy = { ...object };
  delete copy[key];
  return copy;
}

export function deepEqual(a: Json | undefined, b: Json | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
}

/** Same members, in any order. */
export const sameMembers = (a: Json[], b: Json[]): boolean =>
  a.every((x) => b.some((y) => deepEqual(x, y))) && b.every((y) => a.some((x) => deepEqual(x, y)));

export function typeName(value: Json): "null" | "boolean" | "integer" | "fraction" | "string" | "array" | "object" {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "fraction";
  return typeof value as "boolean" | "string" | "object";
}

const odd = (text: string): number => text.replace(/[\w{}[\]":,.]/g, "").length;

/** Shorter text first, then fewer unusual characters, then a fixed order. */
export function bySize(a: Json, b: Json): number {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  return x.length - y.length || odd(x) - odd(y) || (x < y ? -1 : x > y ? 1 : 0);
}

/** Copy with the value at a path replaced, or removed when `next` is undefined. */
export function replaceAt(value: Json, path: string[], next: Json | undefined): Json {
  const [key, ...rest] = path;
  if (key === undefined) return next ?? null;
  if (Array.isArray(value)) {
    if (rest.length === 0 && next === undefined) return value.filter((_, i) => i !== Number(key));
    return value.map((item, i) => (i === Number(key) ? replaceAt(item, rest, next) : item));
  }
  if (!isObject(value) || !Object.hasOwn(value, key)) return value;
  if (rest.length === 0 && next === undefined) return withoutProperty(value, key);
  return withProperty(value, key, replaceAt(value[key]!, rest, next));
}

const escape = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");
export const pointer = (path: string[]): string => path.map((key) => `/${escape(key)}`).join("");
export const parsePointer = (text: string): string[] =>
  text === "" ? [] : text.slice(1).split("/").map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
