import type { ErrorObject } from "ajv";
import { isObject, own, parsePointer, type Json } from "./json.js";
import type { Node } from "./side.js";
import { branches, dependentNodes, itemNodes, keyword, mapOf } from "./views.js";

export interface Reason {
  /** JSON Pointer to the refused part of the document. Empty means the whole document. */
  path: string;
  message: string;
  keyword: string;
  /** Where the rule is in the new schema. */
  schemaPath: string;
  /** The name or value that is refused, when the rule is about one. */
  detail: string | undefined;
}

const WRAPPERS = new Set(["anyOf", "if", "propertyNames"]);
/** At the same depth, a wrong type or constant often comes from an alternative that was never meant. */
const WEAK = ["type", "const", "enum"];

function rank(error: ErrorObject): number {
  const depth = error.instancePath === "" ? 0 : error.instancePath.split("/").length - 1;
  const weak = WEAK.indexOf(error.keyword);
  return depth * 10 + (weak < 0 ? 5 : weak);
}

export function valueAt(value: Json, path: string): Json | undefined {
  let current: Json | undefined = value;
  for (const key of parsePointer(path)) {
    current = Array.isArray(current) ? current[Number(key)] : isObject(current) ? own(current, key) : undefined;
  }
  return current;
}

const ENUM = "one of the allowed values";

/** What the value could have been, when several alternatives refuse it for its type or value alone. */
function alternatives(errors: ErrorObject[], best: ErrorObject): string {
  const names = new Set<string>();
  for (const { keyword, instancePath, propertyName, params } of errors) {
    if (instancePath !== best.instancePath || propertyName !== best.propertyName) continue;
    if (keyword === "type") for (const name of [params["type"] as string | string[]].flat()) names.add(name);
    if (keyword === "const") names.add(JSON.stringify(params["allowedValue"]));
    if (keyword === "enum") names.add(ENUM);
  }
  const list = [...names];
  return list.length > 6 ? `${list.slice(0, 5).join(" or ")} or ${list.length - 5} other things` : list.join(" or ");
}

/**
 * Did the old schema say anything about the property at this path? An open
 * object accepts any value for a property it never mentions, so describing a
 * new optional property refuses documents too. That is rarely what people look for.
 */
export function isDeclared(root: Node, value: Json, path: string): boolean {
  let nodes = [root];
  let current: Json | undefined = value;
  for (const key of parsePointer(path)) {
    const here = inPlace(nodes);
    if (Array.isArray(current)) {
      nodes = here.flatMap((node) => itemNodes(node, Number(key)));
      current = current[Number(key)];
      if (nodes.length === 0) return true;
      continue;
    }
    nodes = here.flatMap((node) => {
      const { side } = node;
      const found = Object.keys(mapOf(node, "patternProperties")).filter((pattern) => side.matches(pattern, key)).map((pattern) => side.child(node, "patternProperties", pattern));
      if (own(mapOf(node, "properties"), key) !== undefined) found.push(side.child(node, "properties", key));
      const rest = keyword(node, "additionalProperties");
      if (found.length === 0 && isObject(rest) && Object.keys(rest).length > 0) found.push(side.child(node, "additionalProperties"));
      return found;
    });
    if (nodes.length === 0) return false;
    current = isObject(current) ? own(current, key) : undefined;
  }
  return true;
}

/** The nodes, and everything they apply to the same value. */
function inPlace(start: Node[]): Node[] {
  const found = new Set<Node>();
  const queue = [...start];
  for (let node = queue.pop(); node; node = queue.pop()) {
    if (found.has(node)) continue;
    found.add(node);
    const target = keyword(node, "$ref") === undefined ? undefined : node.side.target(node);
    if (target) queue.push(target);
    for (const name of ["allOf", "anyOf", "oneOf"] as const) queue.push(...branches(node, name));
    for (const name of ["if", "then", "else"]) if (keyword(node, name) !== undefined) queue.push(node.side.child(node, name));
    queue.push(...dependentNodes(node).map(([, schema]) => schema));
  }
  return [...found];
}

/** Ajv reports every alternative of an anyOf. This picks the error that says most. */
export function mainReason(errors: ErrorObject[], value: Json): Reason {
  // An item that fails "contains" is no problem in itself. That no item passes is.
  const contains = errors.filter((error) => error.keyword === "contains").map((error) => `${error.schemaPath}/`);
  const leaves = errors.filter((error) => !contains.some((path) => error.schemaPath.startsWith(path)) && !WRAPPERS.has(error.keyword) && !(error.keyword === "oneOf" && !error.params["passingSchemas"]));
  let best = leaves[0] ?? errors[0]!;
  for (const error of leaves) if (rank(error) > rank(best)) best = error;

  let message = best.message ?? `fails "${best.keyword}"`;
  let detail: string | undefined;
  switch (best.keyword) {
    case "type":
      message = `must be ${alternatives(leaves, best)}`;
      break;
    case "required":
      detail = best.params["missingProperty"] as string;
      break;
    case "additionalProperties":
    case "unevaluatedProperties":
      detail = (best.params["additionalProperty"] ?? best.params["unevaluatedProperty"]) as string;
      message = `must not have the property ${JSON.stringify(detail)}`;
      break;
    case "oneOf":
      message = "matches more than one of the oneOf alternatives";
      break;
    case "not":
      message = 'matches the schema under "not"';
      break;
    case "const":
      message = `must be ${alternatives(leaves, best)}`;
      break;
    case "enum": {
      const refused = valueAt(value, best.instancePath);
      detail = best.propertyName ?? (refused === undefined ? undefined : JSON.stringify(refused));
      const others = alternatives(leaves, best);
      message = others === ENUM ? "is not one of the allowed values" : `must be ${others}`;
      break;
    }
    case "false schema":
      message = "must not be there";
      break;
  }
  if (best.propertyName !== undefined) message = `the property name ${JSON.stringify(best.propertyName)} ${message}`;
  return { path: best.instancePath, message, keyword: best.keyword, schemaPath: best.schemaPath, detail };
}
