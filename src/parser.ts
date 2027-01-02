import { DocumentParser } from "./internals/document-parser.js";

import type { JsoncChunk, JsoncValue } from "./types.js";

/**
 * Parses a document which arrives in chunks.
 *
 * @example
 * const parser = new JsoncParser();
 * parser.write(`{ "a": [1, `);
 * parser.write(`2] }`);
 * parser.end(); // { a: [1, 2] }
 */
export class JsoncParser {
  #document!: DocumentParser;
  #result: JsoncValue | undefined;

  constructor() {
    this.#reset();
  }

  /**
   * Parses the next chunk. A document can be split at any point, even in the middle of a token or a character.
   *
   * @throws {JsoncSyntaxError} if the document turns out to be invalid. The parser keeps throwing it until `end()`.
   * @throws {TypeError} if bytes are not valid UTF-8
   */
  write(chunk: JsoncChunk): void {
    this.#document.write(chunk);
  }

  /**
   * Finishes the document, and gets ready for another one even if it throws an error.
   *
   * @throws {JsoncSyntaxError} if the document is incomplete
   */
  end(): JsoncValue {
    try {
      this.#document.end();
      // always set, or the line above throws an error
      return this.#result as JsoncValue;
    } finally {
      this.#reset();
    }
  }

  /**
   * Parses a whole document at once. What has been passed to `write()` is discarded.
   *
   * @throws {JsoncSyntaxError}
   */
  parse(input: JsoncChunk): JsoncValue {
    this.#reset();
    try {
      this.write(input);
      return this.end();
    } finally {
      this.#reset();
    }
  }

  #reset(): void {
    this.#result = undefined;
    this.#document = new DocumentParser([], (value) => {
      this.#result = value;
    });
  }
}

/**
 * Parses a whole document at once.
 *
 * @throws {JsoncSyntaxError}
 */
export const parse = (input: JsoncChunk): JsoncValue => new JsoncParser().parse(input);
