import { Readable } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import { JsoncParser, JsoncSyntaxError, parse, parseStream, streamValues } from "./index.js";

import type { JsoncChunk, JsoncEntry, JsoncPath, JsoncSource } from "./index.js";

type TestCase<I, E = unknown> = {
  name?: string;
  input: I;
  expected: E;
};

describe("JsoncParser", () => {
  test.each<TestCase<string, unknown>>([
    {
      input: `{}`,
      expected: {},
    },
    {
      input: ` {     }  `,
      expected: {},
    },
    {
      input: ` {

            }
              `,
      expected: {},
    },
    {
      input: ` { "a": 1 }`,
      expected: { a: 1 },
    },
    {
      input: ` { "a": 1, "b": 2, "c": 3, "d": 4, }`,
      expected: { a: 1, b: 2, c: 3, d: 4 },
    },
    {
      input: `
      {
        "a": 1,
        "b": 2,
        "c": 3,
        "d": 4
      }`,
      expected: { a: 1, b: 2, c: 3, d: 4 },
    },
    {
      input: `
      {
        "a": 1,
        "b": 2,
        "c": 3,
        "d": 4,
      }`,
      expected: { a: 1, b: 2, c: 3, d: 4 },
    },
    {
      input: `[]`,
      expected: [],
    },
    {
      input: `[1, 2, 3, 4]`,
      expected: [1, 2, 3, 4],
    },
    {
      input: `[1, 2, 3, 4,]`,
      expected: [1, 2, 3, 4],
    },
    {
      input: `[
        1,
        2
        ,
        3,
        4            ]
        `,
      expected: [1, 2, 3, 4],
    },
    {
      input: `["a", "b", "c", "d"]`,
      expected: ["a", "b", "c", "d"],
    },
    {
      input: `[
        "a",
         "b"
         ,
          "c",
             "d"            ]
             `,
      expected: ["a", "b", "c", "d"],
    },
  ])("When got $input, `$expected` is expected", ({ input, expected }) => {
    const parser = new JsoncParser();
    expect(parser.parse(input)).toStrictEqual(expected);
  });
});

const catchError = (callback: () => unknown): unknown => {
  try {
    callback();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the callback to throw");
};

const parseInChunks = (chunks: Iterable<JsoncChunk>) => {
  const parser = new JsoncParser();
  for (const chunk of chunks) {
    parser.write(chunk);
  }
  return parser.end();
};

/** contains every kind of token, and is invalid as JSON only because of comments and trailing commas */
const DOCUMENT = `\uFEFF// leading comment
{
  "string": "aあ😀\\n\\"\\\\\\/\\b\\f\\r\\t\\u3042\\ud83d\\ude00 // not a comment /* neither */",
  /* block * comment ** /
   */ "numbers": [0, -0, 12, -3.5, 1e3, 2.5E-2, 1e+2], /***/
  "literals": [true, false, null,], // trailing comma
  "nested": {"": {}, "a": [[], [{"b": 1,},],],},
}\r\n// trailing comment`;
const DOCUMENT_VALUE = {
  string: 'aあ😀\n"\\/\b\f\r\tあ😀 // not a comment /* neither */',
  numbers: [0, -0, 12, -3.5, 1000, 0.025, 100],
  literals: [true, false, null],
  nested: { "": {}, a: [[], [{ b: 1 }]] },
};

describe("parse", () => {
  test("parses every kind of token", () => {
    expect(parse(DOCUMENT)).toStrictEqual(DOCUMENT_VALUE);
  });

  test.each([`null`, `true`, `false`, `"a"`, `""`, `0`, `-0`, `-1.5e-3`, `123456789012345678901234567890`])(
    "parses %s at the root",
    (input) => {
      expect(parse(input)).toBe(JSON.parse(input));
    },
  );

  test("parses UTF-8 bytes", () => {
    expect(parse(new TextEncoder().encode(DOCUMENT))).toStrictEqual(DOCUMENT_VALUE);
  });

  test("uses the last value of a duplicate key", () => {
    expect(parse(`{ "a": 1, "a": 2 }`)).toStrictEqual({ a: 2 });
  });

  test("treats `__proto__` as an ordinary key", () => {
    const value = parse(`{ "__proto__": { "polluted": true } }`);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.keys(value as object)).toStrictEqual(["__proto__"]);
    expect(value).not.toHaveProperty("polluted");
  });

  test("doesn't overflow the call stack", () => {
    const depth = 200_000;
    expect(() => parse("[".repeat(depth) + "]".repeat(depth))).not.toThrow();
  });

  test.each<[input: string, message: string, line: number, column: number]>([
    ["", "Expected a value, but got end of input", 1, 1],
    [" // comment", "Expected a value, but got end of input", 1, 12],
    ["[", "Expected a value or `]`, but got end of input", 1, 2],
    ["[,]", "Expected a value or `]`, but got `,`", 1, 2],
    ["[1,,]", "Expected a value or `]`, but got `,`", 1, 4],
    ["[1 2]", "Expected `,` or `]`, but got `2`", 1, 4],
    ["[1 -0]", "Expected `,` or `]`, but got `-0`", 1, 4],
    ["[1 1e999]", "Expected `,` or `]`, but got `1e999`", 1, 4],
    ["[1/**/2]", "Expected `,` or `]`, but got `2`", 1, 7],
    ["[1}", "Expected `,` or `]`, but got `}`", 1, 3],
    ["[}", "Expected a value or `]`, but got `}`", 1, 2],
    ["{", "Expected a double-quoted key or `}`, but got end of input", 1, 2],
    ["{,}", "Expected a double-quoted key or `}`, but got `,`", 1, 2],
    ["{1: 1}", "Expected a double-quoted key or `}`, but got `1`", 1, 2],
    ["{]", "Expected a double-quoted key or `}`, but got `]`", 1, 2],
    [`{"a" 1}`, "Expected `:`, but got `1`", 1, 6],
    [`{"a"}`, "Expected `:`, but got `}`", 1, 5],
    [`{"a":}`, "Expected a value, but got `}`", 1, 6],
    [`{"a":,}`, "Expected a value, but got `,`", 1, 6],
    [`{"a":1 "b":2}`, 'Expected `,` or `}`, but got `"b"`', 1, 8],
    [`{"a":1]`, "Expected `,` or `}`, but got `]`", 1, 7],
    ["1 2", "Expected end of input, but got `2`", 1, 3],
    ["1,", "Expected end of input, but got `,`", 1, 2],
    ["{}}", "Expected end of input, but got `}`", 1, 3],
    ["]", "Expected a value, but got `]`", 1, 1],
    ["{a: 1}", "Unexpected `a`", 1, 2],
    ["nul", "Unexpected `nul`", 1, 1],
    ["nullnull", "Unexpected `nullnull`", 1, 1],
    ["undefined", "Unexpected `undefined`", 1, 1],
    ["'a'", "Unexpected `'`", 1, 1],
    ["\u00A01", "Unexpected `\u00A0`", 1, 1],
    ["[\uFEFF]", "Unexpected `\uFEFF`", 1, 2],
    ["01", "Invalid number `01`", 1, 1],
    ["-", "Invalid number `-`", 1, 1],
    ["1.", "Invalid number `1.`", 1, 1],
    ["1.e1", "Invalid number `1.e1`", 1, 1],
    ["1e", "Invalid number `1e`", 1, 1],
    ["1-1", "Invalid number `1-1`", 1, 1],
    [".5", "Unexpected `.`", 1, 1],
    ["+1", "Unexpected `+`", 1, 1],
    [`"a`, "Unterminated string", 1, 3],
    [`"a\\`, "Unterminated string", 1, 4],
    [`"a\nb"`, "Unexpected newline in a string", 1, 3],
    [`"\t"`, "Unescaped control character U+0009 in a string", 1, 2],
    [`"\\x"`, "Invalid escape sequence in a string", 1, 3],
    [`"\\u12g4"`, "Invalid Unicode escape sequence in a string", 1, 6],
    ["/", "Unexpected `/`", 1, 1],
    ["1 / 2", "Unexpected `/`", 1, 3],
    ["1 /* *", "Unterminated comment", 1, 7],
    ["\n\r\n\r  x", "Unexpected `x`", 4, 3],
    ["/*\r\n\n*/ x", "Unexpected `x`", 3, 4],
    ["// \r\n x", "Unexpected `x`", 2, 2],
    ["\uFEFFx", "Unexpected `x`", 1, 1],
  ])("rejects %j", (input, message, line, column) => {
    const error = catchError(() => parse(input));
    expect(error).toBeInstanceOf(JsoncSyntaxError);
    expect(error).toBeInstanceOf(SyntaxError);
    expect(error).toMatchObject({
      name: "JsoncSyntaxError",
      message: `${message} (line ${line}, column ${column})`,
      line,
      column,
    });
    // the position doesn't depend on how the input is split
    expect(catchError(() => parseInChunks(input.split("")))).toStrictEqual(error);
  });

  test("shortens a long token in an error message", () => {
    expect(() => parse("x".repeat(1000))).toThrow(`Unexpected \`${"x".repeat(32)}…\` (line 1, column 1)`);
  });

  test("doesn't cut a surrogate pair in an error message", () => {
    // `"` and 30 letters precede the emoji
    expect(() => parse(`[1 "${"a".repeat(30)}😀b"]`)).toThrow(`got \`"${"a".repeat(30)}…\` (`);
  });

  test("agrees with `JSON.parse()` on mutated documents", () => {
    const seed = JSON.stringify({ a: [1, -2.5e3, true, null, "x\n\u0001"], b: { c: false, d: "" } });
    // comments and trailing commas are the only extensions to JSON, so they are left out
    const alphabet = [...'{}[]:"\\0123456789-+.eEtrufalsn \n\t'];
    let state = 1;
    const random = (max: number) => {
      state = (state * 48271) % 2147483647;
      return state % max;
    };
    for (let i = 0; i < 20_000; i++) {
      const chars = [...seed];
      for (let count = 1 + random(3); count > 0; count--) {
        chars.splice(random(chars.length), random(2), ...(random(2) ? [alphabet[random(alphabet.length)] ?? ""] : []));
      }
      const input = chars.join("");
      if (/,\s*[\]}]/.test(input)) {
        continue;
      }
      let expected: unknown;
      try {
        expected = JSON.parse(input);
      } catch {
        expect(() => parse(input), input).toThrow(JsoncSyntaxError);
        continue;
      }
      expect(parse(input), input).toStrictEqual(expected);
    }
  });
});

describe("JsoncParser#write", () => {
  test("accepts a document split at any point", () => {
    for (let i = 0; i <= DOCUMENT.length; i++) {
      expect(parseInChunks([DOCUMENT.slice(0, i), DOCUMENT.slice(i)])).toStrictEqual(DOCUMENT_VALUE);
    }
    expect(parseInChunks(DOCUMENT.split(""))).toStrictEqual(DOCUMENT_VALUE);
  });

  test("accepts bytes split at any point", () => {
    const bytes = new TextEncoder().encode(DOCUMENT);
    for (let i = 0; i <= bytes.length; i++) {
      expect(parseInChunks([bytes.subarray(0, i), bytes.subarray(i)])).toStrictEqual(DOCUMENT_VALUE);
    }
  });

  test("rejects invalid UTF-8", () => {
    expect(() => parse(Uint8Array.of(0x22, 0xff, 0x22))).toThrow(TypeError);
    // ends in the middle of a character
    expect(() => parse(Uint8Array.of(0x22, 0xe3, 0x81))).toThrow(TypeError);
  });

  test("throws as soon as the document turns out to be invalid, and keeps failing", () => {
    const parser = new JsoncParser();
    parser.write("[1, ");
    const error = catchError(() => parser.write("}"));
    expect(error).toBeInstanceOf(JsoncSyntaxError);
    expect(catchError(() => parser.write("2]"))).toBe(error);
    expect(catchError(() => parser.write(""))).toBe(error);
    expect(catchError(() => parser.end())).toBe(error);
  });

  test("rejects a long unknown word without waiting for the end of it", () => {
    const word = "x".repeat(100);
    const error = catchError(() => parse(word));
    const parser = new JsoncParser();
    expect(catchError(() => parser.write(word))).toStrictEqual(error);
    expect(catchError(() => parseInChunks(word.split("")))).toStrictEqual(error);
  });

  test("can be reused after `end()` or `parse()` fails", () => {
    const parser = new JsoncParser();
    parser.write("[1");
    expect(() => parser.end()).toThrow(JsoncSyntaxError);
    parser.write("[2]");
    expect(parser.end()).toStrictEqual([2]);
    expect(() => parser.parse("}")).toThrow(JsoncSyntaxError);
    parser.write("[3]");
    expect(parser.end()).toStrictEqual([3]);
  });

  test("ignores empty chunks", () => {
    const bytes = new TextEncoder().encode(`"あ"`);
    expect(parseInChunks(["", bytes.subarray(0, 2), "", new Uint8Array(), bytes.subarray(2)])).toBe("あ");
  });

  test("can be reused after `end()`", () => {
    const parser = new JsoncParser();
    parser.write("[1]");
    expect(parser.end()).toStrictEqual([1]);
    parser.write("[2]");
    expect(parser.end()).toStrictEqual([2]);
    expect(() => parser.end()).toThrow("Expected a value, but got end of input");
  });
});

const toReadableStream = (chunks: JsoncChunk[]) =>
  new ReadableStream<JsoncChunk>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });

/** hides the async iterator, as in browsers which don't have it */
const hideIterator = (stream: ReadableStream<JsoncChunk>): JsoncSource => ({
  getReader: () => stream.getReader(),
});

const collect = async (source: JsoncSource, path: JsoncPath): Promise<JsoncEntry[]> => {
  const entries: JsoncEntry[] = [];
  for await (const entry of streamValues(source, path)) {
    entries.push(entry);
  }
  return entries;
};

describe("parseStream", () => {
  const chunks = [DOCUMENT.slice(0, 100), DOCUMENT.slice(100)];
  const bytes = new TextEncoder().encode(DOCUMENT);

  test.each<[string, () => JsoncSource]>([
    ["a string", () => DOCUMENT],
    ["bytes", () => bytes],
    ["bytes from another realm", () => runInNewContext("Uint8Array.from(bytes)", { bytes }) as Uint8Array],
    ["an iterable", () => chunks],
    ["a Node.js stream", () => Readable.from([Buffer.from(bytes)])],
    ["a ReadableStream", () => toReadableStream(chunks)],
    ["a ReadableStream without an async iterator", () => hideIterator(toReadableStream(chunks))],
    ["a fetch response", () => new Response(DOCUMENT.slice(1)).body ?? ""],
  ])("reads %s", async (_, createSource) => {
    await expect(parseStream(createSource())).resolves.toStrictEqual(DOCUMENT_VALUE);
  });

  test("rejects an invalid document", async () => {
    await expect(parseStream(["[1", " 2]"])).rejects.toThrow("Expected `,` or `]`, but got `2` (line 1, column 4)");
  });

  test.each<[string, (stream: ReadableStream<JsoncChunk>) => JsoncSource]>([
    ["with an async iterator", (stream) => stream],
    ["without an async iterator", hideIterator],
  ])("passes on an error of a stream %s", async (_, convert) => {
    const error = new Error("disconnected");
    const stream = new ReadableStream<JsoncChunk>({ start: (controller) => controller.error(error) });
    await expect(parseStream(convert(stream))).rejects.toBe(error);
  });
});

describe("streamValues", () => {
  const input = `{
    "ignored": [{ "id": 0 }],
    "users": [{ "id": 1, "tags": ["a"] }, 2, { "id": 3 }],
    "map": { "x": { "id": 4 }, "y": { "id": 5 }, "0": { "id": 6 } },
  }`;

  test.each<[path: JsoncPath, expected: [JsoncPath, unknown][]]>([
    [[], [[[], parse(input)]]],
    [
      ["users", "*"],
      [
        [["users", 0], { id: 1, tags: ["a"] }],
        [["users", 1], 2],
        [["users", 2], { id: 3 }],
      ],
    ],
    [["users", 2], [[["users", 2], { id: 3 }]]],
    [["users", "2"], []],
    [["map", "0"], [[["map", "0"], { id: 6 }]]],
    [["map", 0], []],
    [
      ["*", "*", "id"],
      [
        [["ignored", 0, "id"], 0],
        [["users", 0, "id"], 1],
        [["users", 2, "id"], 3],
        [["map", "x", "id"], 4],
        [["map", "y", "id"], 5],
        [["map", "0", "id"], 6],
      ],
    ],
    [["id"], []],
    [["users", "*", "id", "*"], []],
  ])("yields the values at %j", async (path, expected) => {
    const entries = expected.map(([path, value]) => ({ path, value }));
    await expect(collect(input, path)).resolves.toStrictEqual(entries);
    await expect(collect(input.split(""), path)).resolves.toStrictEqual(entries);
  });

  test("yields a value before the following chunks are read", async () => {
    const read: number[] = [];
    function* read3Chunks() {
      for (const [index, chunk] of ["[1", ",2", ",3]"].entries()) {
        read.push(index);
        yield chunk;
      }
    }
    const values = streamValues(read3Chunks(), ["*"]);
    await expect(values.next()).resolves.toStrictEqual({ done: false, value: { path: [0], value: 1 } });
    expect(read).toStrictEqual([0, 1]);
    await values.return();
  });

  test("yields the values before an error", async () => {
    const values = streamValues("[1, 2, }", ["*"]);
    await expect(values.next()).resolves.toMatchObject({ value: { value: 1 } });
    await expect(values.next()).resolves.toMatchObject({ value: { value: 2 } });
    await expect(values.next()).rejects.toThrow(JsoncSyntaxError);
  });

  test("doesn't accumulate a long string which is not yielded", async () => {
    // longer in total than the longest string V8 can hold
    const chunk = "a".repeat(2 ** 24);
    function* read() {
      yield `{ "skipped": "`;
      for (let i = 0; i < 40; i++) {
        yield chunk;
      }
      yield `\\n\\u3042", "b": "c" }`;
    }
    await expect(collect(read(), ["b"])).resolves.toStrictEqual([{ path: ["b"], value: "c" }]);
  }, 30_000);

  test("validates the values which are not yielded", async () => {
    await expect(collect(`{ "a": [1 2] }`, ["b"])).rejects.toThrow(JsoncSyntaxError);
    await expect(collect(`{ "b": 1`, ["b"])).rejects.toThrow(JsoncSyntaxError);
    await expect(collect(`{ "a": "\\x" }`, ["b"])).rejects.toThrow("Invalid escape sequence");
    await expect(collect(`{ "a": ["c" "d"] }`, ["b"])).rejects.toThrow('but got `"d"`');
  });

  test.each<[string, (stream: ReadableStream<JsoncChunk>) => JsoncSource]>([
    ["with an async iterator", (stream) => stream],
    ["without an async iterator", hideIterator],
  ])("cancels a stream %s when the loop is left", async (_, convert) => {
    const onCancel = vi.fn();
    const stream = new ReadableStream<JsoncChunk>({
      pull: (controller) => controller.enqueue("[1,"),
      cancel: onCancel,
    });
    for await (const { value } of streamValues(convert(stream), ["*"])) {
      expect(value).toBe(1);
      break;
    }
    expect(onCancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });
});

describe("memory usage", () => {
  const MB = 1024 * 1024;
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;

  /** generates an array of objects, and reports the largest amount of memory in use while it is being read */
  const createSource = (size: number) => {
    const encoder = new TextEncoder();
    gc();
    const baseline = process.memoryUsage().heapUsed;
    let peak = 0;
    function* read() {
      let written = 0;
      for (let id = 0, count = 0; written < size; count++) {
        let text = "";
        while (text.length < 64 * 1024) {
          text += `${id === 0 ? "[" : ","}{ "id": ${id++}, "name": "the name of user ${id}", "tags": ["a", "b\\n"] } // comment\n`;
        }
        written += text.length;
        yield encoder.encode(text);
        if (count % 32 === 0) {
          gc();
          peak = Math.max(peak, process.memoryUsage().heapUsed - baseline);
        }
      }
      yield "]";
    }
    return { source: read(), getPeak: () => peak };
  };

  const countValues = async (source: JsoncSource, path: JsoncPath) => {
    let count = 0;
    for await (const entry of streamValues(source, path)) {
      count += entry.path.length > 0 ? 1 : 0;
    }
    return count;
  };

  test.each<[path: JsoncPath]>([[["*"]], [["*", "id"]], [[0]]])(
    "stays constant however large the document is when values at %j are picked out",
    async (path) => {
      for (const size of [4 * MB, 32 * MB]) {
        const { source, getPeak } = createSource(size);
        await expect(countValues(source, path)).resolves.toBeGreaterThan(0);
        expect(getPeak()).toBeLessThan(2 * MB);
      }
    },
    30_000,
  );

  // V8 always copies strings shorter than 13 characters, so the names are longer than that
  test("doesn't keep the chunks which short values are cut out of", async () => {
    const { source, getPeak } = createSource(32 * MB);
    const names: unknown[] = [];
    for await (const { path, value } of streamValues(source, ["*", "name"])) {
      if (Number(path[0]) % 100 === 0) {
        names.push(value);
      }
    }
    expect(names.length).toBeGreaterThan(1000);
    expect(getPeak()).toBeLessThan(2 * MB);
  }, 30_000);

  test("grows with the document when the whole of it is parsed", async () => {
    // makes sure that the test above is able to detect values kept in memory
    const { source, getPeak } = createSource(16 * MB);
    await parseStream(source);
    expect(getPeak()).toBeGreaterThan(16 * MB);
  }, 30_000);
});
