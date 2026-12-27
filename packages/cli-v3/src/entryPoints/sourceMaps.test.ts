import { build } from "esbuild";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const entryPoints = fileURLToPath(new URL(".", import.meta.url));

const TASK = `
import big from "./big.json";
import { parse } from "./parse";

export const size = Object.keys(big).length;

class Order {
  constructor(readonly id: string) {
    if (!id) throw new RangeError("missing id");
  }
  static load(id: string) { return new Order(id); }
}

const attempt = (fn: () => unknown) => {
  try { fn(); } catch (error) { return error as Error; }
};

export const failures = async () => [
  attempt(() => parse("{")),
  attempt(() => Order.load("")),
  attempt(() => [1].map((n) => (n as any).missing.value)),
  attempt(() => eval("undefinedInEval()")),
  attempt(() => { throw Object.assign(new Error("line one\\nline two"), { name: "CustomError" }); }),
  await (async () => { await null; return parse("["); })().catch((error) => error),
  attempt(() => new URL("not a url")),
];
`;

const PARSE = `
export function parse(input: string): unknown {
  const text = input.trim();

  return JSON.parse(text);
}
`;

const WORKER = (install: string) => `
${install}
const { failures } = await import("./task.mjs");
const others = [await import("./unmapped.mjs"), await import("./inline.mjs"), await import("./partial.mjs")];
const invalid = await import("./invalid.mjs");
const caught = (fn) => { try { fn(); } catch (error) { return error; } };
const stackOf = (error) => caught(() => { throw error.stack; });

const heapUsed = () => { gc(); gc(); return process.memoryUsage().heapUsed / 1024 / 1024; };
const before = heapUsed();
const errors = async () => [...(await failures()), ...others.map(({ fail }) => caught(fail))];
// Twice, because the second time the positions are known already
const stacks = [...(await errors()), ...(await errors())].map(stackOf);
const retained = heapUsed() - before;

console.log(JSON.stringify({ stacks, retained, invalid: String(stackOf(caught(invalid.fail))) }));
`;

type Result = { stacks: string[]; retained: number; invalid: string };

describe("installSourceMapSupport", () => {
  let directory: string;
  let plain: Result;
  let ours: Result;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "source-maps-"));
    const big = Object.fromEntries(
      Array.from({ length: 30_000 }, (_, i) => [`key${i}`, { id: i, name: `name ${i}`, on: true }])
    );
    await writeFile(join(directory, "big.json"), JSON.stringify(big));
    await writeFile(join(directory, "parse.ts"), PARSE);
    await writeFile(join(directory, "task.ts"), TASK);

    const options = { bundle: true, format: "esm", platform: "node", logLevel: "error" } as const;
    await build({
      ...options,
      entryPoints: [join(directory, "task.ts")],
      outfile: join(directory, "task.mjs"),
      sourcemap: true,
      minifySyntax: true,
    });

    const fail = `export const fail = () => { throw new Error("failed") };\n`;
    await writeFile(join(directory, "unmapped.mjs"), fail);
    await writeFile(join(directory, "invalid.mjs"), `${fail}//# sourceMappingURL=invalid.map\n`);
    await writeFile(join(directory, "invalid.map"), "{}");
    // One line where only the first 128 columns have a source, so `fail` must not get the position of `inner`
    const inner = `const inner = () => { throw new Error("failed") };`.padEnd(128);
    await writeFile(
      join(directory, "partial.mjs"),
      `${inner}export const fail = () => inner();\n//# sourceMappingURL=partial.map\n`
    );
    await writeFile(
      join(directory, "partial.map"),
      JSON.stringify({ version: 3, sources: ["partial.ts"], names: [], mappings: "AAAA,gI" })
    );
    await writeFile(join(directory, "inline.ts"), `type Unused = string;\n\n${fail}`);
    await build({
      ...options,
      entryPoints: [join(directory, "inline.ts")],
      outfile: join(directory, "inline.mjs"),
      sourcemap: "inline",
    });

    const workers = {
      plain: `import support from "source-map-support";
        support.install({ handleUncaughtExceptions: false, environment: "node", hookRequire: false });`,
      ours: `import { installSourceMapSupport } from "./sourceMaps";
        installSourceMapSupport();`,
    };
    for (const [name, install] of Object.entries(workers)) {
      await build({
        ...options,
        stdin: { contents: WORKER(install), resolveDir: entryPoints },
        external: ["./*.mjs"],
        outfile: join(directory, `${name}.mjs`),
        banner: {
          js: `import { createRequire } from "node:module"; const require = createRequire(import.meta.url);`,
        },
      });
    }

    const start = async (name: string): Promise<Result> => {
      const worker = join(directory, `${name}.mjs`);
      const { stdout } = await run(process.execPath, ["--expose-gc", worker]);
      return JSON.parse(stdout);
    };
    [plain, ours] = await Promise.all([start("plain"), start("ours")]);
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("gives the same stacks as source-map-support", () => {
    // The two workers are different files, so their own frames can't match
    const comparable = ({ stacks }: Result) =>
      stacks.map((stack) => stack.replaceAll(/\S*\/(plain|ours)\.mjs:\d+:\d+/g, "worker.mjs"));

    expect(ours.stacks[0]).toContain("parse.ts:5:");
    expect(comparable(ours)).toEqual(comparable(plain));
  });

  // source-map-support throws here, so reading the stack of an error would fail
  it("gives the bundled position when the map isn't valid", () => {
    expect(ours.invalid).toContain("invalid.mjs:1:");
  });

  it("doesn't keep the map in memory", () => {
    expect(plain.retained).toBeGreaterThan(15);
    expect(ours.retained).toBeLessThan(2);
  });
});
