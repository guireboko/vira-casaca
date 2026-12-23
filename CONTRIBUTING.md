# Contributing

You need git and Node 22 or later.

```sh
npm install
npm test
npm run typecheck
```

`npm test` builds first, because the CLI tests run `dist/cli.js`. They create a temporary git repository in your temp folder and delete it afterwards.

How the code is split:

- `side.ts` holds one version of the schema. Ajv answers every question about it, for the whole schema or for a part.
- `prove.ts` tries to show that a part cannot break anything. The search skips what is proved.
- `search.ts` walks both versions together and guesses values. `strings.ts` does this for patterns and formats.
- `shrink.ts` makes a document smaller. `explain.ts` picks one reason from Ajv's list.

Rules that keep the tool trustworthy:

- **No unverified document.** Whatever the search does, only what Ajv accepts on one side and refuses on the other is reported.
- **A proof rule must hold for every value.** When in doubt, leave it out: the result is then "none found", which is true.
- **"None found" is never "compatible".** And checking nothing is an error.

`test/random.test.ts` compares the tool with brute force on random schemas. If you add a keyword or a rule, add it to `test/schemas.ts` too.

A missed break is a welcome bug report. Please include both schemas, cut down as far as you can, and the document that should have been found.
