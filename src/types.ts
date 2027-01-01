export type JsoncValue = null | boolean | number | string | JsoncValue[] | JsoncObject;
export type JsoncObject = { [key: string]: JsoncValue };

/** A piece of a document. Bytes are decoded as UTF-8. */
export type JsoncChunk = string | Uint8Array;

/** The part of the web `ReadableStream` this library relies on. */
export type ReadableStreamLike<T> = {
  getReader(): {
    read(): Promise<{ done: boolean; value?: T | undefined }>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  };
};

/** Anything a document can be read from, such as `response.body` or a Node.js readable stream. */
export type JsoncSource =
  | JsoncChunk
  | Iterable<JsoncChunk>
  | AsyncIterable<JsoncChunk>
  | ReadableStreamLike<JsoncChunk>;

/** Object keys and array indexes which lead from the root to a value. */
export type JsoncPath = (string | number)[];

/** A value found by `streamValues()`, and where it is in the document. */
export type JsoncEntry = {
  path: JsoncPath;
  value: JsoncValue;
};
