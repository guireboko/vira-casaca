import { describe, expect, test } from "vitest";
import { compare, type CompareOptions } from "../src/index.js";
import type { Json } from "../src/json.js";
import { validator } from "./helpers.js";

const props = (properties: Json, more: object = {}): Json => ({ type: "object", properties, ...more }) as Json;
const S = { type: "string" };
const N = { type: "number" };

/** Name, old schema, new schema, the documents expected, options. */
const BROKEN: [string, Json, Json, Json[], CompareOptions?][] = [
  ["a raised minimum", { type: "integer", minimum: 1 }, { type: "integer", minimum: 2 }, [1]],
  ["a limit that became exclusive", { type: "integer", maximum: 9 }, { type: "integer", exclusiveMaximum: 9 }, [9]],
  ["a coarser multipleOf", { type: "integer", multipleOf: 3 }, { type: "integer", multipleOf: 9 }, [3]],
  ["number to integer", N, { type: "integer" }, [0.5]],
  ["a shorter maxLength", { type: "string", maxLength: 4 }, { type: "string", maxLength: 3 }, ["0000"]],
  ["a removed enum value", { enum: ["a", "b"] }, { enum: ["a"] }, ["b"]],
  ["a removed type", { type: ["string", "null"] }, S, [null]],
  ["a new required property", props({ a: S }), props({ a: S }, { required: ["a"] }), [{}]],
  ["a removed property in a closed object", props({ a: S, b: S }, { additionalProperties: false }), props({ a: S }, { additionalProperties: false }), [{ b: "" }]],
  ["a closed object", props({ a: S }), props({ a: S }, { additionalProperties: false }), [{ x: 0 }]],
  ["a new propertyNames", { type: "object" }, { type: "object", propertyNames: { maxLength: 3 } }, [{ true: 0 }]],
  ["a changed patternProperties", { type: "object", patternProperties: { "^x-": {} } }, { type: "object", patternProperties: { "^x-": S } }, [{ "x-": 0 }]],
  ["a new maxProperties", { type: "object" }, { type: "object", maxProperties: 1 }, [{ x: 0, extra: 0 }]],
  ["a dependency", props({ a: {}, b: {} }), props({ a: {}, b: {} }, { dependencies: { a: ["b"] } }), [{ a: 0 }]],
  ["uniqueItems", { type: "array", items: S }, { type: "array", items: S, uniqueItems: true }, [["", ""]]],
  ["contains", { type: "array" }, { type: "array", contains: N }, [[]]],
  ["a tuple item", { type: "array", items: [S, S] }, { type: "array", items: [S, N] }, [["", ""]]],
  ["a stricter pattern", { type: "string", pattern: "^v?\\d+$" }, { type: "string", pattern: "^\\d+$" }, ["v2"]],
  ["a pattern on a format", { type: "string", format: "uri" }, { type: "string", pattern: "^https:" }, ["a:b"]],
  ["a new format", S, { type: "string", format: "date" }, [""]],
  ["oneOf that overlaps", { oneOf: [{ type: "integer" }, S] }, { oneOf: [{ type: "integer" }, S, { type: "number", minimum: 5 }] }, [5]],
  ["a new not", { type: "object" }, { type: "object", not: { required: ["a", "b"] } }, [{ a: 0, b: 0 }]],
  [
    "a condition",
    props({ kind: { enum: ["a", "b"] }, v: {} }),
    props({ kind: { enum: ["a", "b"] }, v: {} }, { if: { properties: { kind: { const: "b" } }, required: ["kind"] }, then: { required: ["v"] } }),
    [{ kind: "b" }],
  ],
  ["unevaluatedProperties", props({}, { allOf: [{ properties: { a: {} } }] }), props({}, { allOf: [{ properties: { a: {} } }], unevaluatedProperties: false }), [{ x: 0 }], { draft: "2020-12" }],
  ["prefixItems", { type: "array", prefixItems: [S] }, { type: "array", prefixItems: [N] }, [[""]], { draft: "2020-12" }],
  ["dependentRequired", props({ a: {}, b: {} }), props({ a: {}, b: {} }, { dependentRequired: { a: ["b"] } }), [{ a: 0 }], { draft: "2019-09" }],
  ["a draft-04 exclusive limit", { type: "integer", minimum: 5 }, { type: "integer", minimum: 5, exclusiveMinimum: true }, [5], { draft: "04" }],
  ["a property named like an Object method", { type: "object" }, { type: "object", required: ["toString"] }, [{}]],
  ["everything refused", S, false, [""]],
];

describe("shows the smallest document for", () => {
  test.each(BROKEN)("%s", (_, old, next, documents, options) => {
    const result = compare(old, next, options);
    expect(result.verdict).toBe("broken");
    expect(result.breaks.map((item) => item.document)).toEqual(documents);
  });
});

const TREE = (rule: object): Json => ({
  $ref: "#/definitions/node",
  definitions: { node: { type: "object", required: ["name"], properties: { name: S, children: { type: "array", items: { $ref: "#/definitions/node" }, ...rule } } } },
});

test("follows recursion and reports the shallowest document", () => {
  const { breaks } = compare(TREE({}), TREE({ maxItems: 1 }));
  expect(breaks).toHaveLength(1);
  expect(breaks[0]).toMatchObject({
    document: { name: "", children: [{ name: "" }, { name: "" }] },
    path: "/children",
    keyword: "maxItems",
    schemaPath: "#/definitions/node/properties/children/maxItems",
  });
});

test("goes through a tagged union to the alternative that changed", () => {
  const union = (limit: object): Json => ({
    anyOf: [
      { type: "object", required: ["type", "url"], properties: { type: { const: "web" }, url: S } },
      { type: "object", required: ["type", "size"], properties: { type: { const: "disk" }, size: { type: "integer", ...limit } } },
    ],
  });
  const { breaks } = compare(union({}), union({ minimum: 0 }));
  expect(breaks.map((item) => item.document)).toEqual([{ type: "disk", size: -1 }]);
});

test("reports each rule once and lists the other values", () => {
  const old = props({ a: { enum: ["x", "y", "z"] }, b: N });
  const next = props({ a: { enum: ["x"] }, b: N }, { required: ["b"] });
  const { breaks } = compare(old, next);
  expect(breaks.map((item) => item.document)).toEqual([{}, { a: "y" }]);
  expect(breaks[1]!.similar.map((item) => item.document)).toEqual([{ a: "z" }]);
});

test("rules at the same place in two documents are not mixed up", () => {
  const input = (rule: object) => ({
    name: "s",
    root: { uri: "https://example.com/root.json", schema: props({ one: { $ref: "one.json" }, two: { $ref: "two.json" } }) },
    others: ["one", "two"].map((name) => ({ uri: `https://example.com/${name}.json`, schema: props({ v: { ...N, ...rule } }) })),
  });
  return import("../src/index.js").then(({ compareInputs }) => {
    const { breaks } = compareInputs(input({}), input({ minimum: 0 }));
    expect(breaks.map((item) => item.schemaPath)).toEqual([
      "https://example.com/one.json#/properties/v/minimum",
      "https://example.com/two.json#/properties/v/minimum",
    ]);
  });
});

test("tells new properties apart from real restrictions", () => {
  const old = props({ level: { enum: ["low", "high"] } });
  const next = props({ level: { enum: ["high"] }, fast: { type: "boolean" } });
  const { breaks } = compare(old, next);
  expect(breaks.map(({ document, undeclared }) => ({ document, undeclared }))).toEqual([
    { document: { level: "low" }, undeclared: false },
    { document: { fast: 0 }, undeclared: true },
  ]);
});

test("a shared rule reached both ways is reported both ways", () => {
  const definitions = { name: { type: "string", minLength: 1 } };
  const old = props({ known: S });
  const next = props({ known: { $ref: "#/definitions/name" }, a: { $ref: "#/definitions/name" } }, { definitions });
  const short = compare(old, next).breaks.filter((item) => item.keyword === "minLength");
  expect(short.map(({ document, undeclared }) => [document, undeclared])).toEqual([[{ known: "" }, false], [{ a: "" }, true]]);
});

test("names every alternative that a value could have matched", () => {
  const { breaks } = compare({}, { anyOf: [S, { const: 5 }, { type: "array", items: N }] });
  expect(breaks[0]!.message).toBe("must be string or 5 or array");
});

test("a document shows one problem, not two", () => {
  const old = props({ version: { type: "integer" }, name: S }, { required: ["version"] });
  const next = props({ version: { type: "integer", minimum: 1 }, name: { type: "string", minLength: 1 } }, { required: ["version"] });
  expect(compare(old, next).breaks.map((item) => item.document)).toEqual([{ version: 0 }, { name: "", version: 1 }]);
});

test("blames the rule that changed, not one that was always there", () => {
  const hooks = (rule: object): Json => ({
    anyOf: [props({ id: { enum: ["meta"] }, n: {} }, { required: ["id"] }), props({ id: S, n: rule } as Json, { required: ["id"] })],
  });
  const { breaks } = compare(hooks({}), hooks({ type: "integer" }));
  expect(breaks).toMatchObject([{ document: { id: "", n: "" }, path: "/n", keyword: "type" }]);
});

/** Changes that refuse nothing. */
const PROVEN: [string, Json, Json][] = [
  ["the same schema with another description", props({ a: S }), { ...(props({ a: S }) as object), description: "x" } as Json],
  ["a new optional property in a closed object", props({ a: S }, { additionalProperties: false }), props({ a: S, b: S }, { additionalProperties: false })],
  ["a wider type and enum", props({ a: { enum: ["x"] }, b: S }), props({ a: { enum: ["x", "y"] }, b: { type: ["string", "null"] } })],
  ["a definition moved behind a $ref", props({ a: S }), { ...(props({ a: { $ref: "#/definitions/s" } }) as object), definitions: { s: S } } as Json],
  ["a new alternative", { anyOf: [S, N] }, { anyOf: [N, { type: "boolean" }, S] }],
  ["a relaxed limit in a recursive schema", TREE({ maxItems: 3 }), TREE({ maxItems: 4 })],
];

describe("proves", () => {
  test.each(PROVEN)("%s", (_, old, next) => expect(compare(old, next).verdict).toBe("proven"));
});

test("says none-found, not compatible, when it cannot prove it", () => {
  const result = compare({ type: "string", pattern: "^a$" }, { type: "string", pattern: "^(a|b)$" });
  expect(result.verdict).toBe("none-found");
  expect(result.accepted).toBeGreaterThan(0);
});

test("counts each valid document once", () => {
  expect(compare({ enum: ["a", "b"] }, { enum: ["a"] }).accepted).toBe(2);
});

test("comparing nothing is an error", () => {
  const impossible = { type: "string", allOf: [{ minLength: 3 }, { maxLength: 2 }] };
  expect(() => compare(impossible, { type: "string", maxLength: 1 })).toThrow(/nothing was compared/);
});

test("formats can be turned off", () => {
  const next = { type: "string", format: "date" };
  expect(compare(S, next, { formats: false }).verdict).toBe("proven");
});

test("patterns that are invalid with the u flag work", () => {
  const { breaks } = compare({ type: "string", pattern: "^[\\w\\-]+$" }, { type: "string", pattern: "^[\\w]+$" });
  expect(breaks.map((item) => item.document)).toEqual(["-"]);
});

test("errors say what is wrong", () => {
  expect(() => compare({ type: "strin" }, S)).toThrow(/old schema: schema is invalid/);
  expect(() => compare(S, { $ref: "https://example.com/other.json" })).toThrow(/new schema: cannot resolve \$ref to https:\/\/example.com\/other.json/);
  expect(() => compare({ $schema: "https://example.com/meta" }, S)).toThrow(/unsupported \$schema/);
});

test("the draft comes from $schema", () => {
  const at = (draft: string, rule: object): Json => ({ $schema: `https://json-schema.org/draft/${draft}/schema`, ...rule });
  const result = compare(at("2020-12", { prefixItems: [S] }), at("2020-12", { prefixItems: [N] }));
  expect([result.oldDraft, result.newDraft, result.verdict]).toEqual(["2020-12", "2020-12", "broken"]);
  // Before 2020-12 this keyword means nothing.
  expect(compare({ prefixItems: [S] }, { prefixItems: [N] }).verdict).toBe("proven");
});

test("no step makes a reported document smaller", () => {
  const item = (rule: object): Json =>
    props({ id: { type: "integer", minimum: 10 }, tags: { type: "array", items: S, minItems: 2, ...rule }, note: S }, { required: ["id", "tags"], additionalProperties: false });
  const [old, next] = [item({}), item({ maxItems: 3 })];
  const { breaks } = compare(old, next);
  expect(breaks.map((each) => each.document)).toEqual([{ id: 10, tags: ["", "", "", ""] }]);
  const broken = (value: Json) => validator(old)(value) && !validator(next)(value);
  expect(broken(breaks[0]!.document)).toBe(true);
  for (const smaller of [{ tags: ["", "", "", ""] }, { id: 10 }, { id: 9, tags: ["", "", "", ""] }, { id: 10, tags: ["", "", ""] }]) expect(broken(smaller)).toBe(false);
});
