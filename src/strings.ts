import { Random } from "./random.js";

/*
 * Strings for `pattern` and `format`. Everything here is a guess: lookarounds
 * are skipped and back-references give nothing. Ajv throws out what is wrong.
 */

type Piece =
  | { kind: "chars"; ranges: [number, number][] }
  | { kind: "sequence"; items: Piece[] }
  | { kind: "either"; items: Piece[] }
  | { kind: "repeat"; item: Piece; min: number; max: number };

const DIGIT: [number, number][] = [[48, 57]];
const WORD: [number, number][] = [[97, 122], [65, 90], [48, 57], [95, 95]];
const SPACE: [number, number][] = [[32, 32], [9, 10]];
const PRINTABLE: [number, number][] = [[97, 122], [48, 57], [65, 90], [32, 47], [58, 64], [91, 96], [123, 126], [233, 233]];

function without(excluded: [number, number][]): [number, number][] {
  const result: [number, number][] = [];
  for (const [from, to] of PRINTABLE) {
    let start = -1;
    for (let code = from; code <= to + 1; code++) {
      const free = code <= to && !excluded.some(([a, b]) => code >= a && code <= b);
      if (free && start < 0) start = code;
      if (!free && start >= 0) {
        result.push([start, code - 1]);
        start = -1;
      }
    }
  }
  return result;
}

class PatternParser {
  private at = 0;
  constructor(private readonly text: string) {}

  parse(): Piece {
    const piece = this.either();
    if (this.at < this.text.length) throw new Error("unexpected )");
    return piece;
  }

  private either(): Piece {
    const items = [this.sequence()];
    while (this.text[this.at] === "|") {
      this.at++;
      items.push(this.sequence());
    }
    return items.length === 1 ? items[0]! : { kind: "either", items };
  }

  private sequence(): Piece {
    const items: Piece[] = [];
    while (this.at < this.text.length && this.text[this.at] !== "|" && this.text[this.at] !== ")") {
      const item = this.atom();
      items.push(this.quantified(item));
    }
    return { kind: "sequence", items };
  }

  private quantified(item: Piece): Piece {
    const rest = this.text.slice(this.at);
    const match = /^(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})\??/.exec(rest);
    if (!match) return item;
    this.at += match[0].length;
    if (match[1]) return { kind: "repeat", item, min: match[1] === "+" ? 1 : 0, max: match[1] === "?" ? 1 : Infinity };
    const min = Number(match[2]);
    return { kind: "repeat", item, min, max: !match[3] ? min : match[4] ? Number(match[4]) : Infinity };
  }

  private atom(): Piece {
    const char = this.text[this.at++]!;
    if (char === "^" || char === "$") return { kind: "sequence", items: [] };
    if (char === ".") return { kind: "chars", ranges: PRINTABLE };
    if (char === "[") return this.set();
    if (char === "\\") {
      const ranges = this.escape(false);
      return ranges ? { kind: "chars", ranges } : { kind: "sequence", items: [] };
    }
    if (char === "(") {
      const prefix = /^\?(?:[:=!]|<[=!]|<[^>]+>)/.exec(this.text.slice(this.at))?.[0] ?? "";
      this.at += prefix.length;
      const inside = this.either();
      if (this.text[this.at++] !== ")") throw new Error("missing )");
      return /^\?<?[=!]/.test(prefix) ? { kind: "sequence", items: [] } : inside;
    }
    const code = char.charCodeAt(0);
    return { kind: "chars", ranges: [[code, code]] };
  }

  /** Reads what follows a backslash. Undefined means it matches a position, not a character. */
  private escape(inSet: boolean): [number, number][] | undefined {
    const char = this.text[this.at++];
    if (char === undefined) throw new Error("ends with a backslash");
    switch (char) {
      case "d": return DIGIT;
      case "D": return without(DIGIT);
      case "w": return WORD;
      case "W": return without(WORD);
      case "s": return SPACE;
      case "S": return without(SPACE);
      case "b": return inSet ? [[8, 8]] : undefined;
      case "B": return undefined;
      case "n": return [[10, 10]];
      case "r": return [[13, 13]];
      case "t": return [[9, 9]];
      case "f": return [[12, 12]];
      case "v": return [[11, 11]];
      case "0": return [[0, 0]];
    }
    const rest = this.text.slice(this.at);
    if (char === "p" || char === "P") {
      const name = /^\{([^}]*)\}/.exec(rest);
      if (!name) throw new Error("bad property escape");
      this.at += name[0].length;
      const property = new RegExp(`\\p{${name[1]}}`, "u");
      const matching: [number, number][] = [];
      for (let code = 32; code < 0x500; code++) if (property.test(String.fromCharCode(code)) === (char === "p")) matching.push([code, code]);
      return matching;
    }
    const hex = char === "x" ? /^[\da-f]{2}/i.exec(rest) : char === "u" ? /^(?:[\da-f]{4}|\{[\da-f]+\})/i.exec(rest) : null;
    if (hex) {
      this.at += hex[0].length;
      const code = parseInt(hex[0].replace(/[{}]/g, ""), 16);
      return [[code, code]];
    }
    if (/[1-9k]/.test(char)) throw new Error("back-references are not supported");
    const code = char.charCodeAt(0);
    return [[code, code]];
  }

  private set(): Piece {
    const negated = this.text[this.at] === "^";
    if (negated) this.at++;
    const ranges: [number, number][] = [];
    while (this.text[this.at] !== "]") {
      if (this.at >= this.text.length) throw new Error("missing ]");
      const from = this.setItem();
      if (this.text[this.at] === "-" && this.text[this.at + 1] !== "]" && from.length === 1 && from[0]![0] === from[0]![1]) {
        this.at++;
        const to = this.setItem();
        ranges.push([from[0]![0], Math.max(from[0]![0], to[0]![1])]);
      } else ranges.push(...from);
    }
    this.at++;
    return { kind: "chars", ranges: negated ? without(ranges) : ranges };
  }

  private setItem(): [number, number][] {
    const code = this.text.codePointAt(this.at)!;
    this.at += code > 0xffff ? 2 : 1;
    if (code === 92) return this.escape(true) ?? [];
    return [[code, code]];
  }
}

function write(piece: Piece, random: Random | undefined, room: { left: number }): string {
  switch (piece.kind) {
    case "chars": {
      if (piece.ranges.length === 0) throw new Error("matches no character");
      if (--room.left < 0) throw new Error("too long");
      if (!random) return String.fromCodePoint(piece.ranges[0]![0]);
      const [from, to] = random.pick(piece.ranges);
      return String.fromCodePoint(from + random.below(to - from + 1));
    }
    case "sequence":
      return piece.items.map((item) => write(item, random, room)).join("");
    case "either":
      return write(random ? random.pick(piece.items) : piece.items[0]!, random, room);
    case "repeat": {
      const most = Math.min(piece.max, piece.min + 3);
      const count = random ? piece.min + random.below(most - piece.min + 1) : piece.min;
      let text = "";
      for (let i = 0; i < count; i++) text += write(piece.item, random, room);
      return text;
    }
  }
}

const cache = new Map<string, string[]>();

/** Strings that should match a pattern: the plainest one first, then varied ones. */
export function fromPattern(pattern: string): string[] {
  const known = cache.get(pattern);
  if (known) return known;
  const found = new Set<string>();
  try {
    const piece = new PatternParser(pattern).parse();
    const random = new Random(pattern.length + 1);
    for (let i = 0; i < 48; i++) {
      try {
        found.add(write(piece, i === 0 ? undefined : random, { left: 5000 }));
      } catch {
        // This branch gave nothing. Another one may.
      }
    }
  } catch {
    // Syntax this parser does not know.
  }
  const result = [...found];
  cache.set(pattern, result);
  return result;
}

const FORMATS: Record<string, string[]> = {
  date: ["2024-01-01", "2024-02-29"],
  time: ["00:00:00Z", "12:30:00.5+01:00"],
  "date-time": ["2024-01-01T00:00:00Z", "2024-01-01 12:30:00.5+01:00"],
  "iso-time": ["00:00:00", "00:00:00Z"],
  "iso-date-time": ["2024-01-01T00:00:00", "2024-01-01T00:00:00Z"],
  duration: ["P1D", "PT1H30M", "P1W"],
  uri: ["a:b", "https://example.com", "mailto:a@example.com", "https://example.com/a?b=c#d"],
  "uri-reference": ["", "a", "/a", "#a", "a:b", "https://example.com"],
  "uri-template": ["", "a", "{a}", "https://example.com/{a}"],
  iri: ["a:b", "https://example.com"],
  "iri-reference": ["", "a", "https://example.com"],
  url: ["https://example.com", "ftp://example.com/a"],
  email: ["a@b.co", "a.b+c@example.com"],
  "idn-email": ["a@b.co"],
  hostname: ["a", "a-b.example.com", "1"],
  "idn-hostname": ["a"],
  ipv4: ["1.1.1.1", "255.255.255.255"],
  ipv6: ["::", "2001:db8::1"],
  regex: ["", "a", "^a+$"],
  uuid: ["00000000-0000-0000-0000-000000000000", "urn:uuid:00000000-0000-0000-0000-000000000000"],
  "json-pointer": ["", "/a", "/a/0"],
  "json-pointer-uri-fragment": ["#", "#/a"],
  "relative-json-pointer": ["0", "1/a", "0#"],
  byte: ["", "YQ=="],
};

export const fromFormat = (format: string): string[] => (Object.hasOwn(FORMATS, format) ? FORMATS[format]! : []);
