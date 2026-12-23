# vira-casaca

**You changed a JSON Schema. Is there data that used to be valid and is now refused?** This tool answers with a document: small, concrete, accepted by the old version and refused by the new one. Ajv checks it on both sides before you see it.

> *Vira-casaca* is Brazilian Portuguese for "turncoat": someone who used to be on your side.

Rule-based diff tools say "`oneOf` changed, this may be breaking". Then somebody has to work out if it is. A document ends that discussion. You can paste it in the pull request, or keep it as a test.

## Example

In October 2025, a commit to the `cargo.json` schema in [SchemaStore](https://github.com/SchemaStore/schemastore) meant to allow more values for `inherits`. It turned a list of four names into "one of these names, or any string":

```diff
-      "type": "string",
-      "enum": ["dev", "test", "bench", "release"],
+      "oneOf": [
+        { "type": "string", "enum": ["dev", "test", "bench", "release"] },
+        { "type": "string" }
+      ],
```

It looks wider, but `oneOf` means exactly one, and `"dev"` now matches both:

```
$ vira-casaca --base 76040a66~1 --head 76040a66 src/schemas/json/cargo.json
src/schemas/json/cargo.json: 1 rule refuses documents that were valid
  accepted by 76040a66~1:src/schemas/json/cargo.json, refused by 76040a66:src/schemas/json/cargo.json

1. {"profile":{"bench":{"inherits":"dev"}}}
   at /profile/bench/inherits: matches more than one of the oneOf alternatives
   rule: #/definitions/Inherits/oneOf

  520 valid old documents checked with Ajv, draft 07
```

## Install

You need Node 22 or later, and git for `--base`. Not on npm yet. Install the packaged release from GitHub:

```sh
npm install --save-dev https://github.com/guireboko/vira-casaca/releases/download/v0.1.0/vira-casaca-0.1.0.tgz
```

## Use

Compare two files:

```sh
npx vira-casaca old.json new.json
```

Compare your working tree with a branch, tag or commit:

```sh
npx vira-casaca --base main schemas/*.json
```

There are three answers:

| Answer | Meaning | Exit code |
| --- | --- | --- |
| A list of documents | Each one was valid and is refused now. One per rule of the new schema, smallest first. | 1 |
| `none found` | The search came back empty. This is **not** a promise. | 0 |
| `proven` | Everything the old schema accepts is accepted by the new one, by rules that hold for every value. | 0 |

If the comparison could not run, the exit code is 2. That includes a schema for which no valid document could be built, because then nothing was checked.

```
  -b, --base <ref>     take the old version from this commit, branch or tag
      --head <ref>     take the new version from here instead of the working tree
  -r, --reverse        look for new documents that the old schema refuses
  -w, --with <file>    a schema that $ref points to (repeatable). Files next to
                       the schema are found without this. Nothing is downloaded
      --draft <name>   04, 06, 07, 2019-09, 2020-12 (default: from $schema, else 07)
      --no-formats     do not check "format"
      --allow-new-properties
                       exit 0 when all that is refused are values of properties
                       that the old schema never mentioned
      --max <n>        show at most this many (default: 10)
      --budget <n>     stop after trying this many values (default: 1000000)
      --json           print the full result as JSON
```

**Which direction?** The default is for schemas of data you *receive*: will old data still get in? If you *produce* the data and others read it with the old schema, use `--reverse`.

**New optional properties.** Without `additionalProperties: false`, a schema accepts any value for a property it doesn't mention. So adding `"fast": { "type": "boolean" }` does refuse `{"fast":0}`, which was valid. That is true, but often not what you worry about. These are listed last and marked, and `--allow-new-properties` keeps them from failing the run.

### In GitHub Actions

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0 # the base branch must be available
- run: npm ci
- run: npx vira-casaca --base "origin/$GITHUB_BASE_REF" --allow-new-properties schemas/*.json
```

### As a library

```ts
import { compare } from "vira-casaca";

const result = compare({ enum: ["a", "b"] }, { enum: ["a"] });
result.verdict; // "broken", "none-found" or "proven"
result.breaks[0].document; // "b"
```

`loadSchema(path, { ref })` and `compareInputs(old, new)` do the same with files and git refs. `compare` throws `CannotCompare` when it cannot run.

## How it works

1. Parts that did not change, or changed in a way that is proved harmless, are skipped.
2. For the rest, both versions are walked together. Values are built around each difference: numbers at the limits, strings that fit one pattern, objects with one property missing, values that fit two alternatives of a `oneOf`, and so on. After that come some random documents, always the same ones for the same input.
3. Each candidate is written as JSON, read again, and given to Ajv with the old and the new schema. Only one that is accepted and then refused goes on.
4. It is made smaller step by step for as long as it is still refused by the same rule.

So a reported document is never a guess. The search is one: it can miss things.

## Tried on

**SchemaStore.** I ran every pair of neighbouring versions in the recent history of 15 schemas (cargo, circleci, claude-code-settings, github-workflow, hugo, package, pnpm-workspace, prek, pyproject, ruff, tox, traefik-v3, tsconfig, ty, uv): 167 pairs.

| Result | Pairs |
| --- | --- |
| A refused document | 65 |
| None found | 23 |
| Proven | 77 |
| Could not run: a `$ref` to a schema on another site | 2 |

In 24 of the 65, all the refused documents were values of properties that the old schema never mentioned. All 1036 documents were checked again by a separate script, with a plain Ajv on the original files, and all held. Half of the pairs took about a second or less. The slowest, pyproject, took 37 seconds.

**compose-spec**, last 40 changes: 16 with a refused document, 1 none found, 23 proven. One of them put `"uniqueItems": false` one level too deep, inside `patternProperties`. The document that shows it has an extra host called `uniqueItems`.

**CycloneDX**, two files at a time: 1.4 to 1.5 refuses `{"bomFormat":"CycloneDX","specVersion":"","version":0}` and four other kinds, 1.5 to 1.6 refuses three, 1.6 to 1.7 none found.

**Biome** 2.5.0 to 2.6.2 (draft 2020-12): eight rules, for example `{"extends":""}` and `{"formatter":{"lineWidth":321}}`.

A refused document is not always a mistake. Often the change is meant to be stricter. The point is to know.

## What it does not catch

- **It can miss a break.** On 3000 pairs of small random schemas, vira-casaca found a break in 1433, and missed 5 that brute force found. Large real schemas are harder than that. Rules that only clash in rare combinations, and patterns with lookaheads, are the most likely misses.
- **Ajv is the judge, with its habits.** For example, it checks keywords next to `$ref` in draft-07, where the specification ignores them. Your validator may disagree. Unknown formats and custom keywords are ignored.
- **`format` is checked** with ajv-formats. If your validator treats it as a comment, pass `--no-formats`.
- The document is certain, the reason below it less so. When several alternatives of an `anyOf` refuse it, the tool picks the reason that looks most useful, preferring rules that changed.
- "Smallest" means that no single step makes it smaller. A different, smaller document may exist.
- It compares what is accepted, not what it means. A changed `default` or description is not reported.
- Schemas in YAML are not read, and `$dynamicRef` and `$recursiveRef` are searched with less care and never proved.
- Very large schemas can take more than half a minute, or reach the budget. The report says when that happens.

This is a young project. If you know a break that it misses, please report it.

## Related tools

The idea is not new. Pick what fits:

- [leanpact](https://github.com/conao3/lean-leanpact) proves compatibility in Lean 4 or gives a counterexample. Stronger proofs than here. Per its README it reads draft 2020-12 only.
- [jsoncompat](https://github.com/ostrowr/jsoncompat) is a compatibility checker in Rust, also on npm as WebAssembly, that can return a counterexample. Its docs also target draft 2020-12.
- [schema-boundary](https://github.com/gedouluhui/schema-boundary) (Python) searches a bounded set of values with a solver and prints those bounds.
- [jsonsubschema](https://github.com/IBM/jsonsubschema) (Python) decides if one schema is contained in another, without showing a document.
- [json-schema-diff](https://www.npmjs.com/package/json-schema-diff) reports what was added and removed between two schemas.

vira-casaca is for the schemas many projects really have: draft-04 or draft-07, split over several files, with patterns and formats, and a git history. I compared these tools by their documentation, not by running them.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). This project was built with AI assistance.

## License

[MIT](LICENSE)
