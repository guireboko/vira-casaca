import { expect, test } from "vitest";
import { compare } from "../src/index.js";
import { Random } from "../src/random.js";
import { validator } from "./helpers.js";
import { Schemas, world } from "./schemas.js";

/*
 * Missing a break is allowed by the contract, but these 800 pairs are all found
 * today. On 3000 other seeds, 1433 were found and 5 were missed.
 */
test("random schemas: no false alarm, no false proof, nothing missed", () => {
  const values = world();
  const counts = { broken: 0, "none-found": 0, proven: 0, impossible: 0, missed: 0 };
  const missed: string[] = [];
  for (let seed = 1; seed <= 800; seed++) {
    const schemas = new Schemas(new Random(seed));
    const old = schemas.root();
    const next = schemas.coin() ? schemas.change(old) : schemas.root();
    const [oldAccepts, newAccepts] = [validator(old), validator(next)];
    const separating = values.filter((value) => oldAccepts(value) && !newAccepts(value));
    let result;
    try {
      result = compare(old, next, { budget: 50_000 });
    } catch (error) {
      expect((error as Error).message).toMatch(/nothing was compared/);
      expect(separating, `seed ${seed}`).toEqual([]);
      counts.impossible++;
      continue;
    }
    counts[result.verdict]++;
    for (const { document, similar } of result.breaks) {
      for (const each of [document, ...similar.map((item) => item.document)]) {
        expect(oldAccepts(each) && !newAccepts(each), `seed ${seed}: false alarm ${JSON.stringify(each)}`).toBe(true);
      }
    }
    if (separating.length > 0) {
      expect(result.verdict, `seed ${seed}: false proof, ${JSON.stringify(separating[0])}`).not.toBe("proven");
      if (result.verdict !== "broken") {
        counts.missed++;
        missed.push(`seed ${seed}: ${JSON.stringify(separating[0])}`);
      }
    }
  }
  expect(counts.broken).toBeGreaterThan(200);
  expect(counts.proven).toBeGreaterThan(100);
  expect(missed).toEqual([]);
});
