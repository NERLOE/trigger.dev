import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sourceMapSupport, { type UrlAndMap } from "source-map-support";

type Position = { line: number; column: number };
type Mapping = { source: string; line: number; column: number; name?: string };
type RawSourceMap = Exclude<UrlAndMap["map"], string>;

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUES = new Uint8Array(128);
for (let i = 0; i < BASE64.length; i++) {
  BASE64_VALUES[BASE64.charCodeAt(i)] = i;
}
const COMMA = 44;
const SEMICOLON = 59;

/**
 * Maps error stacks to the original source without keeping source maps in memory.
 *
 * On its own, source-map-support parses the whole map of every file in the first stack that is read, and keeps it for
 * the life of the process. Some packages read a stack when they are imported, so every run process paid for that: a
 * few MB of source map is around 100MB once parsed. Here it only gets the positions in the stack it is formatting,
 * and only those positions are kept.
 */
export function installSourceMapSupport() {
  let stack: NodeJS.CallSite[] = [];

  sourceMapSupport.install({
    handleUncaughtExceptions: false,
    environment: "node",
    hookRequire: false,
    // Each stack gets its own small maps, so they must not be reused for the next one
    emptyCacheBetweenOperations: true,
    overrideRetrieveSourceMap: true,
    retrieveSourceMap: (source) => sourceMapForStack(source, stack),
  });

  const prepareStackTrace = Error.prepareStackTrace;

  Error.prepareStackTrace = (error, callSites) => {
    stack = callSites;
    try {
      return prepareStackTrace?.(error, callSites);
    } finally {
      stack = [];
    }
  };
}

type KnownMap = { url: string; mappings: Map<string, Mapping | undefined> };

/** What each file's map gave for the positions looked up so far, by `line:column`. Null for a file without a map. */
const knownMaps = new Map<string, KnownMap | null>();

function sourceMapForStack(source: string, stack: NodeJS.CallSite[]): UrlAndMap | null {
  let known = knownMaps.get(source);

  if (known === null) {
    return null;
  }

  const positions = positionsInStack(source, stack);

  if (!known || positions.some((position) => !known?.mappings.has(keyFor(position)))) {
    try {
      const { url, map } = loadSourceMap(source);

      // An indexed map is a list of maps, which bundlers rarely write. It's parsed in full, but still not kept.
      if ("sections" in map) {
        return { url, map };
      }

      known ??= { url, mappings: new Map() };

      for (const [index, mapping] of findMappings(map, positions).entries()) {
        known.mappings.set(keyFor(positions[index]!), mapping);
      }
      knownMaps.set(source, known);
    } catch {
      // No map, or not a valid one: the stack shows the bundled position
      knownMaps.set(source, null);
      return null;
    }
  }

  const { url, mappings } = known;
  const found = positions.map((position) => ({
    position,
    mapping: mappings.get(keyFor(position)),
  }));

  return { url, map: buildSourceMap(found) };
}

function keyFor({ line, column }: Position) {
  return `${line}:${column}`;
}

function positionsInStack(source: string, stack: NodeJS.CallSite[]): Position[] {
  const positions: Position[] = [];

  for (const callSite of stack) {
    const line = callSite.getLineNumber();
    const column = callSite.getColumnNumber();

    if (
      line &&
      column &&
      (callSite.getFileName() || callSite.getScriptNameOrSourceURL()) === source
    ) {
      positions.push({ line, column: column - 1 });
    }

    // Code run by `eval` says where the eval call is: "eval at fn (file:///app/index.mjs:10:5)"
    const evalOrigin = callSite.isEval() ? callSite.getEvalOrigin() : undefined;
    for (const [, file, line, column] of evalOrigin?.matchAll(/\(([^()]+):(\d+):(\d+)\)/g) ?? []) {
      if (file === source) {
        positions.push({ line: Number(line), column: Number(column) - 1 });
      }
    }
  }

  return positions;
}

function loadSourceMap(source: string): { url: string; map: RawSourceMap } {
  const path = source.startsWith("file://") ? fileURLToPath(source) : source;
  const contents = readFileSync(path, "utf8");
  const comment = contents.lastIndexOf("sourceMappingURL=");
  const url = /^sourceMappingURL=([^\s'"*]+)/.exec(contents.slice(comment))?.[1];

  if (comment === -1 || !url) {
    throw new Error(`${source} has no source map`);
  }

  if (url.startsWith("data:")) {
    const json = Buffer.from(url.slice(url.indexOf(",") + 1), "base64").toString();
    return { url: source, map: JSON.parse(json) };
  }

  const json = readFileSync(join(dirname(path), url), "utf8");
  return { url: `${dirname(source)}/${url}`, map: JSON.parse(json) };
}

/**
 * Returns the mapping for each position: the last on the same line that starts at or before the column.
 *
 * Source map libraries decode every mapping to look one up. That takes around 200MB for a 5MB map, and Node rarely
 * gives the memory back, so this reads through the encoded mappings without storing them.
 */
function findMappings(map: RawSourceMap, positions: Position[]): Array<Mapping | undefined> {
  const found: Array<Mapping | undefined> = positions.map(() => undefined);
  const indexesByLine = new Map<number, number[]>();
  let lastLine = 0;

  for (const [index, { line }] of positions.entries()) {
    indexesByLine.set(line, [...(indexesByLine.get(line) ?? []), index]);
    lastLine = Math.max(lastLine, line);
  }

  const { mappings } = map;
  // Column, source, original line, original column and name. All but the column carry over from line to line.
  const fields = [0, 0, 0, 0, 0];
  let line = 1;
  let field = 0;
  let value = 0;
  let shift = 0;

  for (let i = 0; i <= mappings.length && line <= lastLine; i++) {
    const char = i < mappings.length ? mappings.charCodeAt(i) : SEMICOLON;

    if (char !== COMMA && char !== SEMICOLON) {
      const digit = BASE64_VALUES[char]!;
      value |= (digit & 31) << shift;

      if (digit & 32) {
        shift += 5;
      } else {
        fields[field++]! += value & 1 ? -(value >>> 1) : value >>> 1;
        value = 0;
        shift = 0;
      }
      continue;
    }

    if (field > 0) {
      for (const index of indexesByLine.get(line) ?? []) {
        if (fields[0]! <= positions[index]!.column) {
          found[index] = field >= 4 ? toMapping(map, fields, field === 5) : undefined;
        }
      }
      field = 0;
    }

    if (char === SEMICOLON) {
      line++;
      fields[0] = 0;
    }
  }

  return found;
}

function toMapping(
  map: RawSourceMap,
  [, source, line, column, name]: number[],
  hasName: boolean
): Mapping {
  const file = map.sources[source!]!;

  return {
    source: map.sourceRoot ? `${map.sourceRoot.replace(/\/$/, "")}/${file}` : file,
    line: line! + 1,
    column: column!,
    name: hasName ? map.names[name!] : undefined,
  };
}

/** A position without a mapping is written as such, or it would get the one before it on the same line. */
function buildSourceMap(
  found: Array<{ position: Position; mapping: Mapping | undefined }>
): RawSourceMap {
  const sorted = [...found].sort(
    (a, b) => a.position.line - b.position.line || a.position.column - b.position.column
  );
  const sources = [...new Set(sorted.flatMap(({ mapping }) => mapping?.source ?? []))];
  const names = [...new Set(sorted.flatMap(({ mapping }) => mapping?.name ?? []))];
  const previous = [0, 0, 0, 0, 0];
  let mappings = "";
  let line = 1;

  for (const { position, mapping } of sorted) {
    if (position.line > line) {
      mappings += ";".repeat(position.line - line);
      line = position.line;
      previous[0] = 0;
    } else if (mappings) {
      mappings += ",";
    }

    const values = [position.column];
    if (mapping) {
      values.push(sources.indexOf(mapping.source), mapping.line - 1, mapping.column);
      if (mapping.name !== undefined) {
        values.push(names.indexOf(mapping.name));
      }
    }

    for (const [index, value] of values.entries()) {
      mappings += encodeVlq(value - previous[index]!);
      previous[index] = value;
    }
  }

  return { version: "3", sources, names, mappings };
}

function encodeVlq(value: number) {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1;
  let encoded = "";

  do {
    const digit = rest & 31;
    rest >>>= 5;
    encoded += BASE64[rest > 0 ? digit | 32 : digit];
  } while (rest > 0);

  return encoded;
}
