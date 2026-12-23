import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const DRAFT = "http://json-schema.org/draft-07/schema#";
let folder: string;

const write = (path: string, content: unknown) => {
  const file = join(folder, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
};
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: folder, stdio: "pipe" });
const run = (args: string[], cwd = folder) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
  return { status, stdout, stderr };
};
const user = (rule: object) => ({ $schema: DRAFT, $id: "https://example.com/user.json", type: "object", properties: { name: { $ref: "name.json" }, ...rule } });

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "vira-casaca-"));
  write("old.json", { type: "string", enum: ["a", "b"] });
  write("new.json", { type: "string", enum: ["a"] });
  write("schemas/user.json", user({}));
  write("schemas/name.json", { $id: "https://example.com/name.json", type: "string" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "one");
  // Only the referenced file changes.
  write("schemas/name.json", { $id: "https://example.com/name.json", type: "string", maxLength: 2 });
  write("schemas/added.json", { type: "string" });
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

test("two files: prints the document and exits 1", () => {
  const { status, stdout } = run(["old.json", "new.json"]);
  expect(stdout).toContain('1. "b"\n   is not one of the allowed values\n   rule: #/enum');
  expect(status).toBe(1);
});

test("--reverse looks the other way", () => {
  const { status, stdout } = run(["old.json", "new.json", "--reverse"]);
  expect(stdout).toContain("proven, everything new.json accepts is accepted by old.json");
  expect(status).toBe(0);
});

test("none found says so and exits 0", () => {
  write("p1.json", { type: "string", pattern: "^a$" });
  write("p2.json", { type: "string", pattern: "^(a|b)$" });
  const { status, stdout } = run(["p1.json", "p2.json"]);
  expect(stdout).toMatch(/none found\. This is not proof that the schemas are compatible\.\n  \d+ valid old documents checked/);
  expect(status).toBe(0);
});

test("--base reads the schema and the files it refers to from the commit", () => {
  for (const [cwd, path] of [[folder, "schemas/user.json"], [join(folder, "schemas"), "user.json"]] as const) {
    const { status, stdout, stderr } = run(["--base", "HEAD", path], cwd);
    expect(stderr).toBe("");
    expect(stdout).toContain('{"name":"aaa"}');
    expect(stdout).toContain("rule: https://example.com/name.json#/maxLength");
    expect(status).toBe(1);
  }
  expect(run(["--base", "HEAD", "--head", "HEAD", "schemas/user.json"]).stdout).toContain("proven");
});

test("new files are skipped, but skipping everything is an error", () => {
  const some = run(["--base", "HEAD", "schemas/added.json", "old.json"]);
  expect(some.stderr).toContain("schemas/added.json: skipped");
  expect(some.status).toBe(0);
  const all = run(["--base", "HEAD", "schemas/added.json"]);
  expect(all.stderr).toContain("nothing was compared");
  expect(all.status).toBe(2);
});

test("--json has the full result", () => {
  const [report] = JSON.parse(run(["old.json", "new.json", "--json"]).stdout);
  expect(report).toMatchObject({ title: "new.json", verdict: "broken", breaks: [{ document: "b", keyword: "enum", schemaPath: "#/enum", undeclared: false }] });
});

test("--allow-new-properties only forgives properties the old schema never mentioned", () => {
  const schema = (properties: object) => ({ type: "object", properties });
  write("n1.json", schema({ a: {} }));
  write("n2.json", schema({ a: {}, b: { type: "string" } }));
  write("n3.json", schema({ a: { type: "string" }, b: { type: "string" } }));
  expect(run(["n1.json", "n2.json"]).status).toBe(1);
  expect(run(["n1.json", "n2.json", "--allow-new-properties"]).status).toBe(0);
  expect(run(["n1.json", "n3.json", "--allow-new-properties"]).status).toBe(1);
});

test("--with supplies a schema from elsewhere", () => {
  write("r1.json", { type: "string" });
  write("r2.json", { $ref: "https://example.com/far.json" });
  write("vendor/far.json", { $id: "https://example.com/far.json", type: "string", minLength: 1 });
  const missing = run(["r1.json", "r2.json"]);
  expect(missing.stderr).toContain("cannot resolve $ref to https://example.com/far.json");
  expect(missing.status).toBe(2);
  expect(run(["r1.json", "r2.json", "--with", "vendor/far.json"]).stdout).toContain('1. ""');
});

test("control characters do not reach the terminal", () => {
  write("c1.json", { enum: ["a", "\u001b[31m\u009b"] });
  write("c2.json", { enum: ["a"] });
  const { stdout } = run(["c1.json", "c2.json"]);
  expect(stdout).toContain("\\u009b");
  expect(stdout).not.toMatch(/[\u001b\u009b]/);
});

test.each([
  [["old.json"], "expected two files"],
  [["old.json", "missing.json"], "missing.json does not exist"],
  [["--base", "nope", "old.json"], "nope"],
  [["--base", "HEAD"], "at least one schema file"],
  [["old.json", "new.json", "--max", "0"], "--max must be"],
  [["old.json", "new.json", "--draft", "3"], "--draft must be"],
  [["old.json", "new.json", "--what"], "--what"],
  [["old.json", "broken.json"], "broken.json is not JSON"],
  [["old.json", "invalid.json"], "schema is invalid"],
  [["false.json", "old.json"], "nothing was compared"],
])("%j exits 2 and says why", (args, message) => {
  write("broken.json", "{");
  write("invalid.json", { type: "strin" });
  write("false.json", { type: "string", allOf: [{ minLength: 3 }, { maxLength: 2 }] });
  const { status, stderr } = run(args);
  expect(stderr).toContain(message);
  expect(status).toBe(2);
});
