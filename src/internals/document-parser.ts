import { quote, Tokenizer } from "./tokenizer.js";

import type { JsoncSyntaxError } from "../errors.js";
import type { JsoncChunk, JsoncObject, JsoncPath, JsoncValue } from "../types.js";
import type { Punctuator, Scalar } from "./tokenizer.js";

/** what can come next, in the words of an error message */
const EXPECTATION = Object.freeze({
  VALUE: "a value",
  VALUE_OR_END: "a value or `]`",
  KEY_OR_END: "a double-quoted key or `}`",
  COLON: "`:`",
  COMMA_OR_END_ARRAY: "`,` or `]`",
  COMMA_OR_END_OBJECT: "`,` or `}`",
  END_OF_INPUT: "end of input",
});
type Expectation = (typeof EXPECTATION)[keyof typeof EXPECTATION];

/** an array or an object which is not closed yet */
type Frame = {
  /** whether the path to this container matches the beginning of the pattern */
  isOnPath: boolean;
} &
  // `container` is undefined when the contents are not needed
  (
    | { type: "array"; container: JsoncValue[] | undefined; key: number }
    | { type: "object"; container: JsoncObject | undefined; key: string }
  );

const setProperty = (object: JsoncObject, key: string, value: JsoncValue): void => {
  if (key === "__proto__") {
    // an assignment would replace the prototype
    Object.defineProperty(object, key, { value, configurable: true, enumerable: true, writable: true });
  } else {
    object[key] = value;
  }
};

/**
 * Parses one document, and reports the values whose path matches the pattern as soon as they are complete.
 * Other values are validated, but not kept in memory.
 */
export class DocumentParser {
  readonly #pattern: readonly (string | number)[];
  readonly #onValue: (value: JsoncValue, path: JsoncPath) => void;
  readonly #tokenizer = new Tokenizer({
    onPunctuator: (punctuator) => this.#handlePunctuator(punctuator),
    onScalar: (value, text) => this.#handleScalar(value, text),
    // keys are needed for paths, and unexpected strings for error messages
    isStringNeeded: () => !this.#isValueExpected || this.#isValueNeeded,
  });
  // the tokenizer takes care of a byte order mark
  readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  /** an explicit stack, so that deeply nested documents don't overflow the call stack */
  readonly #frames: Frame[] = [];
  #expectation: Expectation = EXPECTATION.VALUE;
  #failure: { error: unknown } | undefined;

  constructor(pattern: readonly (string | number)[], onValue: (value: JsoncValue, path: JsoncPath) => void) {
    this.#pattern = pattern;
    this.#onValue = onValue;
  }

  write(chunk: JsoncChunk): void {
    this.#run(() => {
      if (chunk.length === 0) {
        return;
      }
      if (typeof chunk === "string") {
        this.#flushDecoder();
        this.#tokenizer.write(chunk);
      } else {
        this.#tokenizer.write(this.#decoder.decode(chunk, { stream: true }));
      }
    });
  }

  end(): void {
    this.#run(() => {
      this.#flushDecoder();
      this.#tokenizer.end();
      if (this.#expectation !== EXPECTATION.END_OF_INPUT) {
        throw this.#createUnexpectedError("end of input");
      }
    });
  }

  /** keeps failing once it has failed, because the rest of the document can't be interpreted */
  #run(callback: () => void): void {
    if (this.#failure) {
      throw this.#failure.error;
    }
    try {
      callback();
    } catch (error) {
      this.#failure = { error };
      throw error;
    }
  }

  /** throws an error if the bytes so far end in the middle of a character */
  #flushDecoder(): void {
    this.#decoder.decode();
  }

  #createUnexpectedError(actual: string): JsoncSyntaxError {
    return this.#tokenizer.createError(`Expected ${this.#expectation}, but got ${actual}`);
  }

  #handleScalar(value: Scalar, text?: string): void {
    const frame = this.#frames.at(-1);
    if (this.#expectation === EXPECTATION.KEY_OR_END && frame?.type === "object" && typeof value === "string") {
      frame.key = value;
      this.#expectation = EXPECTATION.COLON;
      return;
    }
    if (!this.#isValueExpected) {
      throw this.#createUnexpectedError(quote(text ?? JSON.stringify(value)));
    }
    this.#completeValue(value);
  }

  #handlePunctuator(punctuator: Punctuator): void {
    switch (punctuator) {
      case "[":
      case "{":
        if (this.#isValueExpected) {
          this.#openContainer(punctuator);
          return;
        }
        break;
      case "]":
        // a value is also expected after a comma, so a trailing comma is allowed
        if (this.#expectation === EXPECTATION.VALUE_OR_END || this.#expectation === EXPECTATION.COMMA_OR_END_ARRAY) {
          this.#closeContainer();
          return;
        }
        break;
      case "}":
        if (this.#expectation === EXPECTATION.KEY_OR_END || this.#expectation === EXPECTATION.COMMA_OR_END_OBJECT) {
          this.#closeContainer();
          return;
        }
        break;
      case ":":
        if (this.#expectation === EXPECTATION.COLON) {
          this.#expectation = EXPECTATION.VALUE;
          return;
        }
        break;
      case ",": {
        const frame = this.#frames.at(-1);
        if (this.#expectation === EXPECTATION.COMMA_OR_END_ARRAY && frame?.type === "array") {
          frame.key++;
          this.#expectation = EXPECTATION.VALUE_OR_END;
          return;
        }
        if (this.#expectation === EXPECTATION.COMMA_OR_END_OBJECT) {
          this.#expectation = EXPECTATION.KEY_OR_END;
          return;
        }
        break;
      }
    }
    throw this.#createUnexpectedError(quote(punctuator));
  }

  get #isValueExpected(): boolean {
    return this.#expectation === EXPECTATION.VALUE || this.#expectation === EXPECTATION.VALUE_OR_END;
  }

  #openContainer(punctuator: "[" | "{"): void {
    const isNeeded = this.#isValueNeeded;
    const isOnPath = this.#isOnPath;
    if (punctuator === "[") {
      this.#frames.push({ type: "array", container: isNeeded ? [] : undefined, key: 0, isOnPath });
      this.#expectation = EXPECTATION.VALUE_OR_END;
    } else {
      this.#frames.push({ type: "object", container: isNeeded ? {} : undefined, key: "", isOnPath });
      this.#expectation = EXPECTATION.KEY_OR_END;
    }
  }

  #closeContainer(): void {
    this.#completeValue(this.#frames.pop()?.container);
  }

  /** @param value undefined for a container whose contents are not needed */
  #completeValue(value: JsoncValue | undefined): void {
    const parent = this.#frames.at(-1);
    if (parent === undefined) {
      this.#expectation = EXPECTATION.END_OF_INPUT;
    } else if (parent.type === "array") {
      this.#expectation = EXPECTATION.COMMA_OR_END_ARRAY;
    } else {
      this.#expectation = EXPECTATION.COMMA_OR_END_OBJECT;
    }

    if (value === undefined) {
      return;
    }
    if (parent?.container === undefined) {
      if (this.#isSelected) {
        this.#onValue(
          value,
          this.#frames.map(({ key }) => key),
        );
      }
    } else if (parent.type === "array") {
      parent.container.push(value);
    } else {
      setProperty(parent.container, parent.key, value);
    }
  }

  /** whether the value at the current position is, or is a part of, a value to report */
  get #isValueNeeded(): boolean {
    return this.#frames.at(-1)?.container !== undefined || this.#isSelected;
  }

  /** whether the value at the current position is what the pattern points to */
  get #isSelected(): boolean {
    return this.#frames.length === this.#pattern.length && this.#isOnPath;
  }

  /** whether the path to the current position matches the beginning of the pattern */
  get #isOnPath(): boolean {
    const parent = this.#frames.at(-1);
    if (parent === undefined) {
      return true;
    }
    const segment = this.#pattern[this.#frames.length - 1];
    return parent.isOnPath && (segment === "*" || segment === parent.key);
  }
}
