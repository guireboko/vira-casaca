#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { isMainThread, Worker } from "node:worker_threads";
import { compareInputs, type Break, type CompareOptions } from "./compare.js";
import { loadSchema } from "./load.js";
import { renderText, type Report } from "./render.js";
import { CannotCompare, DRAFTS, type Draft, type SideInput } from "./side.js";

const HELP = `Usage: vira-casaca <old.json> <new.json> [options]
       vira-casaca --base <git ref> <schema.json...> [options]

Shows JSON documents that the old schema accepts and the new one refuses.

Options:
  -b, --base <ref>     take the old version from this commit, branch or tag
      --head <ref>     take the new version from here instead of the working tree
  -r, --reverse        look for new documents that the old schema refuses
  -w, --with <file>    a schema that $ref points to (repeatable). Files next to
                       the schema are found without this. Nothing is downloaded
      --draft <name>   ${DRAFTS.join(", ")} (default: from $schema, else 07)
      --no-formats     do not check "format"
      --allow-new-properties
                       exit 0 when all that is refused are values of properties
                       that the old schema never mentioned
      --max <n>        show at most this many (default: 10)
      --budget <n>     stop after trying this many values (default: 1000000)
      --json           print the full result as JSON
  -h, --help           show this help
  -v, --version        show the version

Exit codes: 0 nothing found or proven compatible, 1 found at least one document,
2 could not compare.`;

function readArgs() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        base: { type: "string", short: "b" },
        head: { type: "string" },
        reverse: { type: "boolean", short: "r", default: false },
        with: { type: "string", short: "w", multiple: true, default: [] },
        draft: { type: "string" },
        "no-formats": { type: "boolean", default: false },
        "allow-new-properties": { type: "boolean", default: false },
        max: { type: "string", default: "10" },
        budget: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (error) {
    throw new CannotCompare((error as Error).message);
  }
}

function count(name: string, text: string): number {
  if (!/^[1-9]\d{0,8}$/.test(text)) throw new CannotCompare(`--${name} must be a whole number above 0`);
  return Number(text);
}

function main(): number {
  const { values, positionals } = readArgs();
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.version) {
    const text = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    console.log((JSON.parse(text) as { version: string }).version);
    return 0;
  }
  if (values.draft !== undefined && !DRAFTS.includes(values.draft as Draft)) {
    throw new CannotCompare(`--draft must be one of ${DRAFTS.join(", ")}`);
  }
  const options: CompareOptions = { formats: !values["no-formats"] };
  if (values.draft !== undefined) options.draft = values.draft as Draft;
  if (values.budget !== undefined) options.budget = count("budget", values.budget);
  const max = count("max", values.max);

  const pairs: { title: string; old: SideInput; new: SideInput }[] = [];
  const read = (path: string, ref?: string): SideInput => {
    const input = loadSchema(path, { ref, with: values.with });
    if (!input) throw new CannotCompare(`${path} does not exist${ref === undefined ? "" : ` in ${ref}`}`);
    return input;
  };
  if (values.base === undefined) {
    if (values.head !== undefined) throw new CannotCompare("--head needs --base");
    const [old, next] = positionals;
    if (old === undefined || next === undefined || positionals.length > 2) throw new CannotCompare("expected two files, or --base <ref> and one or more files. See --help");
    pairs.push({ title: basename(next), old: read(old), new: read(next) });
  } else {
    if (positionals.length === 0) throw new CannotCompare("expected at least one schema file after --base <ref>");
    for (const path of positionals) {
      const next = read(path, values.head);
      const old = loadSchema(path, { ref: values.base, with: values.with });
      if (old) pairs.push({ title: path, old, new: next });
      else console.error(`${path}: skipped, it does not exist in ${values.base}`);
    }
    if (pairs.length === 0) throw new CannotCompare(`none of the files exist in ${values.base}, so nothing was compared`);
  }

  const reports = pairs.map((pair): Report => {
    const [old, next] = values.reverse ? [pair.new, pair.old] : [pair.old, pair.new];
    return { title: pair.title, old: old.name, new: next.name, comparison: compareInputs(old, next, options) };
  });
  if (values.json) {
    console.log(JSON.stringify(reports.map(({ title, old, new: next, comparison }) => ({ title, old, new: next, ...comparison })), null, 2));
  } else {
    console.log(reports.map((report) => renderText(report, max)).join("\n\n"));
  }
  const counts = (item: Break) => !(item.undeclared && values["allow-new-properties"]);
  return reports.some(({ comparison }) => comparison.breaks.some(counts)) ? 1 : 0;
}

if (isMainThread) {
  // Ajv recurses deeply on large schemas, and a worker has a larger stack than the main thread.
  const worker = new Worker(new URL(import.meta.url), { argv: process.argv.slice(2) });
  worker.on("error", (error) => {
    console.error(error);
    process.exitCode = 2;
  });
  worker.on("exit", (code) => (process.exitCode ??= code));
} else {
  try {
    process.exitCode = main();
  } catch (error) {
    if (error instanceof CannotCompare) console.error(`vira-casaca: ${error.message}`);
    else console.error(error);
    process.exitCode = 2;
  }
}
