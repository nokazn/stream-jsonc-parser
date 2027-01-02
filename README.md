# stream-jsonc-parser

A streaming parser for JSONC (JSON with comments). No runtime dependencies.

- Parses a document while it arrives, from `fetch()`, a file or any other source of strings or UTF-8 bytes
- Picks values out of a large document one by one, without keeping the rest in memory
- Reports the line and the column of a syntax error

## Usage

### Parse a string

```ts
import { parse } from "stream-jsonc-parser";

parse(`{
  // comment
  "a": [1, 2,], /* trailing commas are allowed */
}`); // { a: [1, 2] }
```

### Parse a stream

`parseStream()` takes a web `ReadableStream`, a Node.js readable stream, or any (async) iterable of `string` or `Uint8Array`.

```ts
import { createReadStream } from "node:fs";
import { parseStream } from "stream-jsonc-parser";

const config = await parseStream(createReadStream("tsconfig.json"));
```

### Pick values out of a stream

`streamValues()` yields the values at a path as soon as each of them is complete. `"*"` matches any key or index.

```ts
import { streamValues } from "stream-jsonc-parser";

// { "users": [{ "name": "a" }, { "name": "b" }] }
const response = await fetch("https://example.com/users.jsonc");
for await (const { path, value } of streamValues(response.body!, ["users", "*"])) {
  console.log(path, value);
  // ["users", 0] { name: "a" }
  // ["users", 1] { name: "b" }
}
```

Object keys are matched by strings, and array indexes by numbers. Leaving the loop cancels the stream.

Every value of a duplicate key is yielded, unlike `parse()`, which uses the last one. A document passed as a single string or `Uint8Array` is parsed at once before the first value is yielded.

### Push chunks by yourself

```ts
import { JsoncParser } from "stream-jsonc-parser";

const parser = new JsoncParser();
parser.write(`{ "a": [1, `);
parser.write(`2] }`);
parser.end(); // { a: [1, 2] }
```

### Handle errors

```ts
import { JsoncSyntaxError, parse } from "stream-jsonc-parser";

try {
  parse(`{ "a" 1 }`);
} catch (error) {
  if (error instanceof JsoncSyntaxError) {
    console.error(error.message); // Expected `:`, but got `1` (line 1, column 7)
    console.error(error.offset, error.line, error.column); // 6 1 7
  }
}
```

Bytes which are not valid UTF-8 cause a `TypeError`.

## Syntax

What `JSON.parse()` accepts results in the same value. In addition, these are allowed:

- `// line comments` and `/* block comments */`
- a trailing comma in an array or an object
- a byte order mark at the beginning

Other extensions such as JSON5's single quotes and unquoted keys are syntax errors.

## Performance

Going through an array of objects in a 100 MB file, measured by `pnpm bench 100` on Node.js 26:

|                         | Peak memory | CPU time | Elapsed | First item | Longest block of the event loop |
| ----------------------- | ----------: | -------: | ------: | ---------: | ------------------------------: |
| `JSON.parse()`          |      385 MB |    0.8 s |   0.7 s |      0.6 s |                          0.65 s |
| `parse()`               |      607 MB |    3.0 s |   2.2 s |      2.2 s |                           2.2 s |
| `parseStream()`         |      538 MB |    3.2 s |   2.0 s |      2.0 s |                          0.02 s |
| `streamValues()`, `"*"` |       80 MB |    2.2 s |   2.0 s |     0.02 s |                          0.02 s |

- `streamValues()` uses a constant amount of memory however large the document is, unless you keep the values. It can also read a document longer than the longest string (about 512 MB in Node.js), which `JSON.parse()` can't.
- `streamValues()` doesn't block the event loop for long, because it works chunk by chunk.
- It doesn't save CPU time. `JSON.parse()`, which is native code, takes less, so prefer it when the document is plain JSON and small enough to keep in memory.

## Requirements

Node.js 22.12 or later, or a modern browser. The package is an ES module, which `require()` can also load in these versions of Node.js.

## Development

```sh
pnpm install
pnpm test
pnpm check # format, lint and types
pnpm build
pnpm bench # compare with `JSON.parse()`
```
