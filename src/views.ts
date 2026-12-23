import { isObject, own, typeName, type Json, type JsonObject } from "./json.js";
import type { Node } from "./side.js";

/** What a schema node says, without the differences between drafts. */

export type Kind = ReturnType<typeof typeName>;
export const KINDS: readonly Kind[] = ["null", "boolean", "integer", "fraction", "string", "array", "object"];

export const keyword = (node: Node, name: string): Json | undefined => node.side.keyword(node, name);

export function numberOf(node: Node, name: string): number | undefined {
  const value = keyword(node, name);
  return typeof value === "number" ? value : undefined;
}

export function listOf(node: Node, name: string): Json[] {
  const value = keyword(node, name);
  return Array.isArray(value) ? value : [];
}

export function mapOf(node: Node, name: string): JsonObject {
  const value = keyword(node, name);
  return isObject(value) ? value : {};
}

export const required = (node: Node): string[] => listOf(node, "required") as string[];

const knownKinds = new WeakMap<Node, Set<Kind>>();

/** The types a node allows. */
export function kinds(node: Node): ReadonlySet<Kind> {
  let known = knownKinds.get(node);
  if (!known) knownKinds.set(node, (known = readKinds(node)));
  return known;
}

function readKinds(node: Node): Set<Kind> {
  if (node.schema === false) return new Set();
  const type = keyword(node, "type");
  if (type === undefined) return new Set(KINDS);
  const result = new Set<Kind>();
  for (const name of Array.isArray(type) ? type : [type]) {
    if (name === "number") result.add("integer").add("fraction");
    else result.add(name as Kind);
  }
  if (keyword(node, "nullable") === true) result.add("null");
  return result;
}

export function commonKinds(nodes: Node[]): Set<Kind> {
  let result = new Set<Kind>(KINDS);
  for (const node of nodes) {
    const allowed = kinds(node);
    if (allowed.size < KINDS.length) result = new Set([...result].filter((kind) => allowed.has(kind)));
  }
  return result;
}

export interface Limit {
  value: number;
  exclusive: boolean;
}

/** All limits on one end. Draft-04 has a flag where later drafts have a second number. */
export function limits(node: Node, end: "minimum" | "maximum"): Limit[] {
  const exclusive = keyword(node, end === "minimum" ? "exclusiveMinimum" : "exclusiveMaximum");
  const inclusive = numberOf(node, end);
  const result: Limit[] = [];
  if (inclusive !== undefined) result.push({ value: inclusive, exclusive: exclusive === true });
  if (typeof exclusive === "number") result.push({ value: exclusive, exclusive: true });
  return result;
}

/** The schemas one property has to satisfy. An empty list means anything goes. */
export function propertyNodes(node: Node, name: string): Node[] {
  const { side } = node;
  const result: Node[] = [];
  if (own(mapOf(node, "properties"), name) !== undefined) result.push(side.child(node, "properties", name));
  for (const pattern of Object.keys(mapOf(node, "patternProperties"))) {
    if (side.matches(pattern, name)) result.push(side.child(node, "patternProperties", pattern));
  }
  if (result.length === 0 && keyword(node, "additionalProperties") !== undefined) result.push(side.child(node, "additionalProperties"));
  return result;
}

/** The schemas for the first items, and the one for the rest. */
export function itemsOf(node: Node): { first: Node[]; rest: Node | undefined } {
  const { side } = node;
  const items = keyword(node, "items");
  if (Array.isArray(items) && side.draft !== "2020-12") {
    return {
      first: items.map((_, i) => side.child(node, "items", String(i))),
      rest: keyword(node, "additionalItems") === undefined ? undefined : side.child(node, "additionalItems"),
    };
  }
  return {
    first: side.draft === "2020-12" ? listOf(node, "prefixItems").map((_, i) => side.child(node, "prefixItems", String(i))) : [],
    rest: items === undefined ? undefined : side.child(node, "items"),
  };
}

export function itemNodes(node: Node, index: number): Node[] {
  const { first, rest } = itemsOf(node);
  const found = first[index] ?? rest;
  return found ? [found] : [];
}

/** Properties that must be present when another one is. */
export function dependentNames(node: Node): [string, string[]][] {
  const result: [string, string[]][] = [];
  for (const name of ["dependencies", "dependentRequired"]) {
    for (const [key, value] of Object.entries(mapOf(node, name))) if (Array.isArray(value)) result.push([key, value as string[]]);
  }
  return result;
}

/** Schemas the whole object must satisfy when a property is present. */
export function dependentNodes(node: Node): [string, Node][] {
  const result: [string, Node][] = [];
  for (const name of ["dependencies", "dependentSchemas"]) {
    for (const [key, value] of Object.entries(mapOf(node, name))) {
      if (!Array.isArray(value)) result.push([key, node.side.child(node, name, key)]);
    }
  }
  return result;
}

export const branches = (node: Node, name: "allOf" | "anyOf" | "oneOf"): Node[] =>
  listOf(node, name).map((_, i) => node.side.child(node, name, String(i)));
