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
for await (
  const { path, value } of streamValues(response.body!, ["users", "*"])
) {
  console.log(path, value);
  // ["users", 0] { name: "a" }
  // ["users", 1] { name: "b" }
}
```

Object keys are matched by strings, and array indexes by numbers. Leaving the loop cancels the stream.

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

## Requirements

Node.js 22.12 or later, or a modern browser. The package is an ES module, which `require()` can also load in these versions of Node.js.

## Development

```sh
pnpm install
pnpm test
pnpm check # format, lint and types
pnpm build
```
