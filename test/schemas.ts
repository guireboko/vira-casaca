import type { Json, JsonObject } from "../src/json.js";
import type { Random } from "../src/random.js";

/** Small schemas over a small world, so that trying many values is a fair check. */
export class Schemas {
  constructor(private readonly random: Random) {}

  coin(): boolean {
    return this.random.below(2) === 0;
  }

  schema(depth = 0): JsonObject | boolean {
    const { random } = this;
    const deeper = () => this.schema(depth + 1);
    if (random.below(20) === 0) return random.below(3) > 0;
    const kinds = depth > 2 ? 4 : 13;
    switch (random.below(kinds)) {
      case 0: return { type: random.pick(["string", "number", "integer", "boolean", "null", "array", "object"]) };
      case 1: return { type: "integer", ...this.some({ minimum: random.below(4), maximum: 1 + random.below(4), exclusiveMinimum: random.below(3), multipleOf: 1 + random.below(3) }) };
      case 2: return { type: "string", ...this.some({ minLength: random.below(3), maxLength: random.below(4), pattern: random.pick(["^a", "b$", "^a?b*$"]) }) };
      case 3: return { enum: ["a", ...[0, 1, "b", null, [], {}].filter(() => random.below(2) === 0)] as Json[] };
      case 4: return { anyOf: [deeper(), deeper()] };
      case 5: return { oneOf: [deeper(), deeper()] };
      case 6: return { allOf: [deeper(), deeper()] };
      case 7: return { not: deeper() };
      case 8: return { type: "array", ...this.some({ items: random.below(3) ? deeper() : [deeper(), deeper()], additionalItems: deeper(), minItems: random.below(3), maxItems: random.below(3), uniqueItems: true, contains: deeper() }) };
      case 9: return { if: deeper(), ...this.some({ then: deeper(), else: deeper() }) };
      case 10: return { $ref: "#/definitions/r" };
      default:
        return {
          type: "object",
          ...this.some({
            properties: { a: deeper(), b: deeper() },
            required: random.pick([["a"], ["b"], ["a", "b"]]),
            additionalProperties: deeper(),
            patternProperties: { [random.pick(["^a", "c"])]: deeper() },
            minProperties: random.below(3),
            maxProperties: random.below(4),
            propertyNames: { maxLength: 1 },
            dependencies: random.below(2) ? { a: ["b"] } : { a: deeper() },
          }),
        };
    }
  }

  private some(rules: JsonObject): JsonObject {
    return Object.fromEntries(Object.entries(rules).filter(() => this.random.below(3) === 0));
  }

  root(): JsonObject {
    // The recursive part always goes through a property, so validation ends.
    const recursive = { type: "object", properties: { a: { $ref: "#/definitions/r" }, b: this.schema(2) }, ...this.some({ required: ["b"], maxProperties: 1 }) };
    const schema = this.schema();
    return { ...(typeof schema === "boolean" ? { allOf: [schema] } : schema), definitions: { r: recursive } };
  }

  /** The same schema with one part replaced. */
  change(schema: JsonObject): JsonObject {
    const copy = structuredClone(schema);
    const places: [JsonObject, string][] = [];
    const visit = (value: Json) => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (typeof value === "object" && value !== null) {
        for (const [key, inner] of Object.entries(value)) {
          if (["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"].includes(key)) places.push([value, key]);
          if (["not", "additionalProperties", "additionalItems", "contains", "if", "then", "else"].includes(key)) places.push([value, key]);
          if (["required", "propertyNames", "uniqueItems", "pattern"].includes(key)) places.push([value, key]);
          visit(inner);
        }
      }
    };
    visit(copy);
    if (places.length === 0) return this.root();
    const [owner, key] = this.random.pick(places);
    const value = owner[key]!;
    if (typeof value === "number") owner[key] = Math.max(0, value + this.random.pick([-1, 1]));
    else if (["required", "propertyNames", "uniqueItems", "pattern"].includes(key)) delete owner[key];
    else owner[key] = this.schema(2);
    return copy;
  }
}

/** Every small value worth trying. */
export function world(): Json[] {
  const scalars: Json[] = [null, true, false, 0, 1, 2, 3, 4, -1, 0.5, 6, "", "a", "b", "ab", "abb", "c", "aaaa"];
  const small: Json[] = [...scalars, [], {}, [0], ["a"], { a: 0 }, { b: 0 }, { a: {} }, { a: "a" }];
  const values = [...small, { a: { a: {} } }, { a: 0, b: 0, c: 0 }, { a: 1, b: "a", ab: 0, x: 0 }, [0, 0, 0]] as Json[];
  for (const x of small) {
    values.push([x], { a: x }, { b: x }, { c: x }, { ca: x });
    for (const y of small) values.push([x, y], { a: x, b: y });
  }
  return values;
}
