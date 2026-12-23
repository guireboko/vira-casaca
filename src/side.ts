import { Ajv, type ErrorObject, type Options, type ValidateFunction } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import ajvDraft04 from "ajv-draft-04";
import ajvFormats from "ajv-formats";
import { createRequire } from "node:module";
import { deepEqual, isObject, own, parsePointer, pointer, type Json, type JsonObject } from "./json.js";

export type Draft = "04" | "06" | "07" | "2019-09" | "2020-12";
export const DRAFTS: readonly Draft[] = ["04", "06", "07", "2019-09", "2020-12"];

/** Anything that stops the comparison from running. The CLI turns it into exit code 2. */
export class CannotCompare extends Error {}

export interface SchemaDocument {
  /** Where the document lives. Used for relative references when it has no `$id`. */
  uri: string;
  schema: Json;
}

export interface SideInput {
  name: string;
  root: SchemaDocument;
  /** Documents the root refers to. */
  others: SchemaDocument[];
}

const require = createRequire(import.meta.url);

/** CommonJS packages put their class on `default` or on the module, depending on the loader. */
const unwrap = <T>(module: T): T extends { default: infer D } ? D : T =>
  ((module as { default?: unknown }).default ?? module) as never;

export function detectDraft(schema: Json): Draft | undefined {
  const uri = isObject(schema) ? own(schema, "$schema") : undefined;
  if (typeof uri !== "string") return undefined;
  const match = /^https?:\/\/json-schema\.org\/(?:draft-(0[4-7])\/schema|draft\/(2019-09|2020-12)\/schema)#?$/.exec(uri.trim());
  if (!match) throw new CannotCompare(`unsupported $schema ${JSON.stringify(uri)}. Pass the draft explicitly (${DRAFTS.join(", ")})`);
  return (match[1] ?? match[2]) as Draft;
}

const SINGLE = [
  "additionalItems", "additionalProperties", "contains", "contentSchema", "else", "if", "items", "not",
  "propertyNames", "then", "unevaluatedItems", "unevaluatedProperties",
];
const LISTS = ["allOf", "anyOf", "items", "oneOf", "prefixItems"];
const MAPS = ["$defs", "definitions", "dependencies", "dependentSchemas", "patternProperties", "properties"];

/** Calls `visit` for every place where the specification puts a schema. */
function walkSchemas(schema: Json | undefined, visit: (schema: JsonObject, path: string[]) => void, path: string[] = []): void {
  if (!isObject(schema)) return;
  visit(schema, path);
  for (const key of SINGLE) walkSchemas(own(schema, key), visit, [...path, key]);
  for (const key of LISTS) {
    const list = own(schema, key);
    if (Array.isArray(list)) list.forEach((item, i) => walkSchemas(item, visit, [...path, key, String(i)]));
  }
  for (const key of MAPS) {
    const map = own(schema, key);
    if (isObject(map)) for (const name of Object.keys(map)) walkSchemas(map[name], visit, [...path, key, name]);
  }
}

export function resolveUri(ref: string, base: string): string | undefined {
  try {
    return new URL(ref, base).href;
  } catch {
    return undefined;
  }
}

/** Every document a schema refers to, as [reference, absolute URI without fragment]. */
export function externalReferences(document: SchemaDocument): [string, string][] {
  const bases = new Map<string, string>();
  const found: [string, string][] = [];
  const local = new Set<string>();
  walkSchemas(document.schema, (schema, path) => {
    let base = document.uri;
    for (let i = path.length; i >= 0; i--) {
      const known = bases.get(pointer(path.slice(0, i)));
      if (known !== undefined) {
        base = known;
        break;
      }
    }
    const id = own(schema, "$id") ?? own(schema, "id");
    if (typeof id === "string" && !id.startsWith("#")) base = resolveUri(id, base) ?? base;
    bases.set(pointer(path), base);
    local.add(base.split("#")[0]!);
    const ref = own(schema, "$ref");
    if (typeof ref !== "string" || ref.startsWith("#")) return;
    const target = resolveUri(ref, base);
    if (target) found.push([ref, target.split("#")[0]!]);
  });
  return found.filter(([, uri]) => !local.has(uri));
}

/** One place in one version of the schema. The same place is always the same object. */
export interface Node {
  readonly side: Side;
  readonly id: string;
  readonly document: string;
  readonly path: string[];
  readonly base: string;
  readonly schema: Json;
}

/** One version of the schema: its documents, and Ajv to judge values against any part of it. */
export class Side {
  readonly root: Node;
  readonly validate: ValidateFunction;
  /** False when a reference depends on the dynamic scope, which the prover does not model. */
  provable = true;

  private readonly documents = new Map<string, Json>();
  private readonly resources = new Map<string, { document: string; path: string[] }>();
  private readonly anchors = new Map<string, { document: string; path: string[] }>();
  private readonly nodes = new Map<string, Node>();
  private readonly validators = new Map<Node, ValidateFunction | null>();
  private readonly children = new WeakMap<Node, Map<string, Node>>();
  private readonly known = new Map<string, boolean>();
  private readonly patterns = new Map<string, RegExp>();
  private readonly ajv: Ajv;
  private readonly rootKey: string;
  private explainer: ValidateFunction | undefined;
  private readonly makeExplainer: () => ValidateFunction;

  constructor(readonly input: SideInput, readonly draft: Draft, readonly formats: boolean, readonly unicode: boolean) {
    const idKey = draft === "04" ? "id" : "$id";
    const prepared = [input.root, ...input.others].map((document) => {
      const schema = structuredClone(document.schema);
      walkSchemas(schema, (part) => {
        // "id" means nothing after draft-04, but Ajv refuses to compile it.
        if (draft !== "04" && typeof part["id"] === "string") delete part["id"];
        if (Object.hasOwn(part, "$dynamicRef") || Object.hasOwn(part, "$recursiveRef")) this.provable = false;
        delete part["$schema"];
      });
      let key = document.uri;
      if (isObject(schema)) {
        const id = own(schema, idKey);
        if (typeof id === "string") key = /^[a-z][a-z\d+.-]*:/i.test(id) ? id : (resolveUri(id, document.uri) ?? document.uri);
        key = key.replace(/#.*$/, "");
        schema[idKey] = key;
      }
      return { key, schema };
    });
    this.rootKey = prepared[0]!.key;
    for (const { key, schema } of prepared) this.index(key, schema, idKey);

    const create = (allErrors: boolean) => {
      const ajv = makeAjv(draft, formats, unicode, allErrors);
      for (const { key, schema } of prepared) ajv.addSchema(schema as JsonObject, key);
      const validate = ajv.getSchema(this.rootKey);
      if (!validate) throw new CannotCompare(`${input.name}: Ajv could not find the schema it was given`);
      return { ajv, validate };
    };
    try {
      const { ajv, validate } = create(false);
      this.ajv = ajv;
      this.validate = validate;
    } catch (error) {
      if (error instanceof CannotCompare) throw error;
      const missing = (error as { missingRef?: string }).missingRef;
      if (missing) {
        throw new CannotCompare(`${input.name}: cannot resolve $ref to ${missing}. Nothing is downloaded: save that schema to a file and pass it with --with`);
      }
      if (error instanceof RangeError) throw new CannotCompare(`${input.name}: Ajv ran out of stack while compiling it. Run Node with a larger --stack-size`, { cause: error });
      throw new CannotCompare(`${input.name}: ${(error as Error).message}`, { cause: error });
    }
    this.makeExplainer = () => create(true).validate;
    this.root = this.node(this.rootKey, []);
  }

  /** All the reasons why the whole document is refused, each with the place of its rule. */
  explain(value: Json): ErrorObject[] {
    this.explainer ??= this.makeExplainer();
    if (this.explainer(value)) return [];
    return (this.explainer.errors ?? []).map((error) => {
      // Ajv's own schemaPath starts again at every $ref, so two rules can have the same one.
      const place = isObject(error.parentSchema) ? this.places().get(error.parentSchema) : undefined;
      return place === undefined ? error : { ...error, schemaPath: `${place}/${error.keyword}` };
    });
  }

  /** The same rule, at the same place, as in an error from the other version. */
  hasRule(error: ErrorObject): boolean {
    const at = error.schemaPath.indexOf("#");
    if (at < 0 || !isObject(error.parentSchema)) return false;
    const document = error.schemaPath.slice(0, at);
    const place = error.schemaPath.slice(at + 1);
    let schema = this.documents.get(document === "" ? this.rootKey : document);
    for (const key of parsePointer(place).slice(0, -1)) {
      schema = Array.isArray(schema) ? schema[Number(key)] : isObject(schema) ? own(schema, key) : undefined;
    }
    if (!isObject(schema)) return false;
    // What "additionalProperties" refuses depends on the keywords around it.
    if (/^(additional|unevaluated)/.test(error.keyword)) return deepEqual(schema, error.parentSchema as JsonObject);
    return deepEqual(own(schema, error.keyword), own(error.parentSchema as JsonObject, error.keyword));
  }

  private placeCache: Map<object, string> | undefined;
  private places(): Map<object, string> {
    if (this.placeCache) return this.placeCache;
    const places = (this.placeCache = new Map<object, string>());
    const visit = (value: Json | undefined, place: string): void => {
      if (typeof value !== "object" || value === null || places.has(value)) return;
      places.set(value, place);
      for (const [key, inner] of Object.entries(value)) visit(inner, `${place}${pointer([key])}`);
    };
    for (const [uri, schema] of this.documents) visit(schema, uri === this.rootKey ? "#" : `${uri}#`);
    return places;
  }

  /**
   * Does the schema at this node accept the value? Ajv answers, so there is no
   * second implementation to disagree. `unknown` is the answer when Ajv cannot
   * compile the node on its own.
   */
  accepts(node: Node, value: Json, unknown = true): boolean {
    if (typeof node.schema === "boolean") return node.schema;
    const validate = this.validator(node);
    return validate ? (validate(value) as boolean) : unknown;
  }

  /** The value of a keyword, or undefined when Ajv ignores that keyword in this draft. */
  keyword(node: Node, name: string): Json | undefined {
    if (!isObject(node.schema)) return undefined;
    const value = own(node.schema, name);
    if (value === undefined || name === "$ref") return value;
    let known = this.known.get(name);
    if (known === undefined) this.known.set(name, (known = Boolean(this.ajv.getKeyword(name))));
    return known ? value : undefined;
  }

  matches(pattern: string, text: string): boolean {
    let regex = this.patterns.get(pattern);
    if (!regex) this.patterns.set(pattern, (regex = new RegExp(pattern, this.unicode ? "u" : "")));
    return regex.test(text);
  }

  firstError(node: Node): ErrorObject | undefined {
    return this.validators.get(node)?.errors?.[0];
  }

  node(document: string, path: string[]): Node {
    const id = `${document}#${pointer(path)}`;
    const known = this.nodes.get(id);
    if (known) return known;
    let schema = this.documents.get(document) as Json;
    let base = document;
    for (const key of path) {
      const next: Json | undefined = Array.isArray(schema) ? schema[Number(key)] : isObject(schema) ? own(schema, key) : undefined;
      if (next === undefined) throw new Error(`no schema at ${id}`);
      schema = next;
      const nested = isObject(schema) ? own(schema, this.draft === "04" ? "id" : "$id") : undefined;
      if (typeof nested === "string") base = resolveUri(nested, base)?.replace(/#.*$/, "") ?? base;
    }
    const node: Node = { side: this, id, document, path, base, schema };
    this.nodes.set(id, node);
    return node;
  }

  child(node: Node, ...path: string[]): Node {
    // Asked for all the time, and building the pointer is slow.
    const key = path.length === 1 ? path[0]! : path.join("\n");
    let children = this.children.get(node);
    if (!children) this.children.set(node, (children = new Map()));
    let child = children.get(key);
    if (!child) children.set(key, (child = this.node(node.document, [...node.path, ...path])));
    return child;
  }

  /** The node a `$ref` points to, or undefined when it cannot be followed. */
  target(node: Node): Node | undefined {
    const ref = isObject(node.schema) ? own(node.schema, "$ref") : undefined;
    if (typeof ref !== "string") return undefined;
    const uri = resolveUri(ref, node.base);
    if (uri === undefined) return undefined;
    const [resource = "", fragment = ""] = uri.split("#");
    try {
      if (fragment !== "" && !fragment.startsWith("/")) {
        const anchor = this.anchors.get(`${resource}#${decodeURIComponent(fragment)}`);
        return anchor && this.node(anchor.document, anchor.path);
      }
      let place = this.resources.get(resource);
      if (!place) {
        // Ajv ships the metaschemas, so a schema may refer to them without a file.
        const bundled = this.ajv.getSchema(resource)?.schema as Json | undefined;
        if (bundled === undefined) return undefined;
        if (this.draft === "2019-09" || this.draft === "2020-12") this.provable = false;
        this.index(resource, bundled, this.draft === "04" ? "id" : "$id");
        place = this.resources.get(resource)!;
      }
      return this.node(place.document, [...place.path, ...parsePointer(decodeURIComponent(fragment))]);
    } catch {
      return undefined;
    }
  }

  private index(key: string, schema: Json, idKey: string): void {
    this.documents.set(key, schema);
    this.resources.set(new URL(key).href, { document: key, path: [] });
    walkSchemas(schema, (part, path) => {
      const { base } = this.node(key, path);
      const place = { document: key, path };
      const id = own(part, idKey);
      if (typeof id === "string" && path.length > 0) {
        if (id.startsWith("#")) this.anchors.set(`${new URL(base).href}${id}`, place);
        else if (!this.resources.has(base)) this.resources.set(base, place);
      }
      for (const name of ["$anchor", "$dynamicAnchor"]) {
        const anchor = own(part, name);
        if (typeof anchor === "string") this.anchors.set(`${new URL(base).href}#${anchor}`, place);
      }
    });
  }

  private validator(node: Node): ValidateFunction | null {
    let validate = this.validators.get(node);
    if (validate === undefined) {
      const fragment = node.path.map((key) => `/${encodeURIComponent(key.replaceAll("~", "~0").replaceAll("/", "~1"))}`).join("");
      try {
        validate = this.ajv.getSchema(`${node.document}#${fragment}`) ?? null;
      } catch {
        // Only guidance is lost. The whole document is always checked against the root.
        validate = null;
      }
      this.validators.set(node, validate);
    }
    return validate;
  }
}

function makeAjv(draft: Draft, formats: boolean, unicode: boolean, allErrors: boolean): Ajv {
  const options: Options = {
    allErrors,
    // Puts the schema object itself in each error, which is how rules are located.
    verbose: allErrors,
    strict: false,
    logger: false,
    // Otherwise {} would satisfy required: ["toString"].
    ownProperties: true,
    unicodeRegExp: unicode,
    validateFormats: formats,
  };
  let ajv: Ajv;
  if (draft === "04") ajv = new (unwrap(ajvDraft04))(options) as unknown as Ajv;
  else if (draft === "2019-09") ajv = new Ajv2019(options);
  else if (draft === "2020-12") ajv = new Ajv2020(options);
  else ajv = new Ajv(options);
  if (draft === "06") ajv.addMetaSchema(require("ajv/dist/refs/json-schema-draft-06.json") as JsonObject);
  if (formats) unwrap(ajvFormats)(ajv as never);
  return ajv;
}
