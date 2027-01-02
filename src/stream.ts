import { DocumentParser } from "./internals/document-parser.js";
import { JsoncParser } from "./parser.js";

import type { JsoncChunk, JsoncEntry, JsoncSource, JsoncValue, ReadableStreamLike } from "./types.js";

/** for browsers where `ReadableStream` is not async iterable */
async function* readStream(stream: ReadableStreamLike<JsoncChunk>): AsyncGenerator<JsoncChunk, void, undefined> {
  const reader = stream.getReader();
  let isDone = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        isDone = true;
        return;
      }
      if (value !== undefined) {
        yield value;
      }
    }
  } finally {
    if (!isDone) {
      // rejects with the same error as `read()` if the stream itself is broken
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

const toIterable = (source: JsoncSource): Iterable<JsoncChunk> | AsyncIterable<JsoncChunk> => {
  // these are iterable too, but not by chunk. `instanceof` would miss bytes from another realm.
  if (typeof source === "string" || ArrayBuffer.isView(source)) {
    return [source];
  }
  return Symbol.asyncIterator in source || Symbol.iterator in source ? source : readStream(source);
};

/**
 * Parses a whole document while it is being read.
 *
 * @example
 * const response = await fetch("https://example.com/config.jsonc");
 * const config = await parseStream(response.body!);
 *
 * @throws {JsoncSyntaxError} as soon as the document turns out to be invalid
 * @throws {TypeError} if bytes are not valid UTF-8
 */
export const parseStream = async (source: JsoncSource): Promise<JsoncValue> => {
  const parser = new JsoncParser();
  for await (const chunk of toIterable(source)) {
    parser.write(chunk);
  }
  return parser.end();
};

/**
 * Yields the values which match a path one by one, without waiting for the end of the document.
 * The rest of the document is not kept in memory.
 * The source is parsed chunk by chunk, so a document passed as a single string or `Uint8Array` is parsed at once.
 *
 * @param path object keys and array indexes from the root. `"*"` matches any key or index, so use
 * `path` of each entry to tell a key which is literally `*`. Every value of a duplicate key is yielded.
 *
 * @example
 * // { "users": [{ "name": "a" }, { "name": "b" }] }
 * for await (const { path, value } of streamValues(source, ["users", "*"])) {
 *   console.log(path, value); // ["users", 0] { name: "a" }, and then ["users", 1] { name: "b" }
 * }
 *
 * @throws {JsoncSyntaxError} after yielding the values before the error
 * @throws {TypeError} if bytes are not valid UTF-8
 */
export async function* streamValues(
  source: JsoncSource,
  path: readonly (string | number)[],
): AsyncGenerator<JsoncEntry, void, undefined> {
  let entries: JsoncEntry[] = [];
  const document = new DocumentParser([...path], (value, path) => {
    entries.push({ path, value });
  });

  const takeEntries = (): JsoncEntry[] => {
    const taken = entries;
    entries = [];
    return taken;
  };

  try {
    for await (const chunk of toIterable(source)) {
      document.write(chunk);
      yield* takeEntries();
    }
    document.end();
  } catch (error) {
    // the values which were complete before the error
    yield* takeEntries();
    throw error;
  }
  yield* takeEntries();
}
