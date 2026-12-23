import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isObject, own, type Json } from "./json.js";
import { CannotCompare, externalReferences, type SchemaDocument, type SideInput } from "./side.js";

/** Reads files from the disk or from a commit. */
interface Source {
  name(path: string): string;
  /** Undefined when there is no such file. */
  read(path: string): string | undefined;
}

const show = (path: string) => relative(process.cwd(), path).replaceAll("\\", "/") || path;

const disk: Source = {
  name: show,
  read: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new CannotCompare(`${show(path)}: ${(error as Error).message}`);
    }
  },
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
}

function commit(ref: string): Source {
  const verified = new Set<string>();
  return {
    name: (path) => `${ref}:${show(path)}`,
    read: (path) => {
      let cwd = dirname(path);
      while (!existsSync(cwd) && dirname(cwd) !== cwd) cwd = dirname(cwd);
      if (!verified.has(cwd)) {
        try {
          git(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`);
        } catch (error) {
          const text = String((error as { stderr?: string }).stderr ?? "").trim();
          throw new CannotCompare(text || `git does not know the commit ${JSON.stringify(ref)} (in ${cwd})`);
        }
        verified.add(cwd);
      }
      const object = `${ref}:./${relative(cwd, path).replaceAll("\\", "/")}`;
      try {
        return git(cwd, "cat-file", "blob", object);
      } catch (error) {
        const text = String((error as { stderr?: string }).stderr ?? "").trim();
        if (/not a valid object name|does not exist|exists on disk|bad file|outside repository/i.test(text)) return undefined;
        throw new CannotCompare(`${ref}:${show(path)}: ${text || (error as Error).message}`);
      }
    },
  };
}

function parse(source: Source, path: string, text: string): Json {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, "")) as Json;
  } catch (error) {
    throw new CannotCompare(`${source.name(path)} is not JSON: ${(error as Error).message}`);
  }
}

const idOf = (schema: Json): string | undefined => {
  const id = isObject(schema) ? (own(schema, "$id") ?? own(schema, "id")) : undefined;
  return typeof id === "string" ? id.replace(/#$/, "") : undefined;
};

/** Reads a schema and the local files it refers to. Undefined when the schema itself is not there. */
function load(source: Source, path: string, extra: string[]): SideInput | undefined {
  const text = source.read(path);
  if (text === undefined) return undefined;
  const root: SchemaDocument = { uri: pathToFileURL(path).href, schema: parse(source, path, text) };
  const others: SchemaDocument[] = [];
  const places = new Map<SchemaDocument, string>([[root, path]]);
  const loaded = new Set([root.uri, idOf(root.schema)]);
  const add = (document: SchemaDocument, place: string) => {
    others.push(document);
    places.set(document, place);
    loaded.add(document.uri).add(idOf(document.schema));
  };
  for (const file of extra) {
    const content = source.read(file) ?? disk.read(file);
    if (content === undefined) throw new CannotCompare(`${show(file)} does not exist`);
    add({ uri: pathToFileURL(file).href, schema: parse(source, file, content) }, file);
  }

  for (const document of [root, ...others]) follow(document);
  return { name: source.name(path), root, others };

  function follow(document: SchemaDocument): void {
    const folder = dirname(places.get(document)!);
    for (const [ref, uri] of externalReferences(document)) {
      if (loaded.has(uri)) continue;
      const file = ref.replace(/#.*$/, "");
      const isRelative = !/^[a-z][a-z\d+.-]*:/i.test(file) && !file.startsWith("/");
      const place = isRelative ? resolve(folder, decodeURIComponent(file)) : join(folder, basename(new URL(uri).pathname) || "schema");
      for (const candidate of place.endsWith(".json") ? [place] : [place, `${place}.json`]) {
        const content = source.read(candidate);
        if (content === undefined) continue;
        const schema = parse(source, candidate, content);
        if (idOf(schema) !== uri) {
          // A neighbour with the right name but another $id is only the right file if the reference is a path.
          if (!isRelative) continue;
          if (isObject(schema)) for (const key of ["$id", "id"]) if (typeof schema[key] === "string") delete schema[key];
        }
        const next = { uri, schema };
        add(next, candidate);
        follow(next);
        break;
      }
    }
  }
}

export interface Where {
  /** A commit, branch or tag. Left out: the file on disk. */
  ref?: string | undefined;
  /** More schema files, for references that are not next to the schema. */
  with?: string[] | undefined;
}

/** Reads a schema from the disk or from a git ref. Undefined when it does not exist there. */
export function loadSchema(path: string, where: Where = {}): SideInput | undefined {
  return load(where.ref === undefined ? disk : commit(where.ref), resolve(path), (where.with ?? []).map((file) => resolve(file)));
}
