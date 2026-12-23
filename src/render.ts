import type { Comparison } from "./compare.js";
import type { Json } from "./json.js";

export interface Report {
  /** What to call the comparison: the file name. */
  title: string;
  old: string;
  new: string;
  comparison: Comparison;
}

const LONG = 300;
/** Control characters in names and values must not reach the terminal. */
const clean = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const inline = (value: Json): string => {
  const text = clean(JSON.stringify(value));
  return text.length > LONG ? `${text.slice(0, LONG)}... (${text.length} characters, complete with --json)` : text;
};

export function renderText({ title, old, new: next, comparison }: Report, max: number): string {
  const { breaks, tried, accepted, exhausted, verdict, oldDraft, newDraft } = comparison;
  const lines: string[] = [];
  const add = (text = "") => lines.push(text);
  if (verdict === "proven") {
    add(`${clean(title)}: proven, everything ${clean(old)} accepts is accepted by ${clean(next)}`);
    return lines.join("\n");
  }
  if (verdict === "none-found") {
    add(`${clean(title)}: none found. This is not proof that the schemas are compatible.`);
  } else {
    add(`${clean(title)}: ${breaks.length === 1 ? "1 rule refuses" : `${breaks.length} rules refuse`} documents that were valid`);
    add(`  accepted by ${clean(old)}, refused by ${clean(next)}`);
    for (const [i, item] of breaks.slice(0, max).entries()) {
      add();
      add(`${i + 1}. ${inline(item.document)}`);
      add(`   ${item.path === "" ? "" : `at ${clean(item.path)}: `}${clean(item.message)}`);
      add(`   rule: ${clean(item.schemaPath)}`);
      if (item.undeclared) add("   the old schema never mentioned this property, so it accepted anything there");
      if (item.similar.length > 0) {
        const names = item.similar.map(({ detail, document }) => clean(detail ?? JSON.stringify(document)));
        const shown = names.slice(0, 8).join(", ");
        add(`   same rule, ${names.length} more: ${shown}${names.length > 8 ? ", ..." : ""}`);
      }
    }
    if (breaks.length > max) add(`\n... and ${breaks.length - max} more (--max ${breaks.length})`);
    add();
  }
  const drafts = oldDraft === newDraft ? `draft ${oldDraft}` : `draft ${oldDraft} and draft ${newDraft}`;
  add(`  ${accepted} valid old document${accepted === 1 ? "" : "s"} checked with Ajv, ${drafts}${exhausted ? `. Stopped after ${tried} values, there may be more (--budget)` : ""}`);
  return lines.join("\n");
}
