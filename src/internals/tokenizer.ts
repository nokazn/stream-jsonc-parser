import { JsoncSyntaxError } from "../errors.js";

export type Punctuator = "{" | "}" | "[" | "]" | ":" | ",";
export type Scalar = string | number | boolean | null;

export type TokenHandler = {
  onPunctuator(punctuator: Punctuator): void;
  /** @param text how the value is written in the document, for an error message */
  onScalar(value: Scalar, text?: string): void;
  /** called at the beginning of a string. The string is validated, but reported as an empty one if this returns false. */
  isStringNeeded(): boolean;
};

const STATE = Object.freeze({
  DEFAULT: 0,
  STRING: 1,
  STRING_ESCAPE: 2,
  STRING_UNICODE: 3,
  NUMBER: 4,
  KEYWORD: 5,
  SLASH: 6,
  LINE_COMMENT: 7,
  BLOCK_COMMENT: 8,
  BLOCK_COMMENT_ASTERISK: 9,
});
type State = (typeof STATE)[keyof typeof STATE];

const CHAR = Object.freeze({
  TAB: 0x09,
  LINE_FEED: 0x0a,
  CARRIAGE_RETURN: 0x0d,
  SPACE: 0x20,
  DOUBLE_QUOTE: 0x22,
  ASTERISK: 0x2a,
  MINUS: 0x2d,
  SLASH: 0x2f,
  BACKSLASH: 0x5c,
  BYTE_ORDER_MARK: 0xfeff,
});

const KEYWORDS: ReadonlyMap<string, boolean | null> = new Map([
  ["true", true],
  ["false", false],
  ["null", null],
]);

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

const NUMBER_REGEXP = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const HEX_REGEXP = /^[\da-fA-F]$/;
const MAX_QUOTED_LENGTH = 32;

const isNewline = (code: number): boolean => code === CHAR.LINE_FEED || code === CHAR.CARRIAGE_RETURN;

const isDigit = (code: number): boolean => code >= 0x30 && code <= 0x39;

/** digits, `+`, `-`, `.`, `e` and `E` */
const isNumberPart = (code: number): boolean =>
  isDigit(code) || code === 0x2b || code === 0x2d || code === 0x2e || code === 0x45 || code === 0x65;

/** ASCII letters, digits, `_` and `$` */
const isWordPart = (code: number): boolean =>
  (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a) || isDigit(code) || code === 0x5f || code === 0x24;

/** quotes a part of a document for an error message */
export const quote = (text: string): string => {
  if (text.length <= MAX_QUOTED_LENGTH) {
    return `\`${text}\``;
  }
  // doesn't leave the first half of a surrogate pair
  return `\`${text.slice(0, MAX_QUOTED_LENGTH).replace(/[\uD800-\uDBFF]$/, "")}…\``;
};

/**
 * Copies a string cut out of a chunk. Engines such as V8 make a slice refer to the original string,
 * so a short value would keep the whole chunk in memory otherwise.
 */
const detach = (text: string): string => ` ${text}`.slice(1);

/**
 * Splits a document into tokens. A document can be cut into chunks at any point, even in the middle of a token.
 */
export class Tokenizer {
  readonly #handler: TokenHandler;
  #state: State = STATE.DEFAULT;
  /** the part of the current token which has been read */
  #buffer = "";
  #hexDigits = "";
  #isStringNeeded = true;

  #chunkOffset = 0;
  #tokenOffset = 0;
  #line = 1;
  #lineOffset = 0;
  #lastCarriageReturnOffset = Number.NaN;

  constructor(handler: TokenHandler) {
    this.#handler = handler;
  }

  write(chunk: string): void {
    let index = 0;
    if (this.#chunkOffset === 0 && chunk.charCodeAt(0) === CHAR.BYTE_ORDER_MARK) {
      index = 1;
      this.#lineOffset = 1;
    }
    while (index < chunk.length) {
      index = this.#scan(chunk, index);
    }
    this.#chunkOffset += chunk.length;
  }

  end(): void {
    switch (this.#state) {
      case STATE.NUMBER:
        this.#finishNumber();
        break;
      case STATE.KEYWORD:
        this.#finishKeyword();
        break;
      case STATE.STRING:
      case STATE.STRING_ESCAPE:
      case STATE.STRING_UNICODE:
        throw this.createError("Unterminated string", this.#chunkOffset);
      case STATE.SLASH:
        throw this.createError("Unexpected `/`");
      case STATE.BLOCK_COMMENT:
      case STATE.BLOCK_COMMENT_ASTERISK:
        throw this.createError("Unterminated comment", this.#chunkOffset);
    }
    this.#tokenOffset = this.#chunkOffset;
  }

  /** creates an error which points at the current token by default */
  createError(message: string, offset = this.#tokenOffset): JsoncSyntaxError {
    return new JsoncSyntaxError(message, {
      offset,
      line: this.#line,
      column: offset - this.#lineOffset + 1,
    });
  }

  /** @returns the index to scan next */
  #scan(chunk: string, index: number): number {
    switch (this.#state) {
      case STATE.DEFAULT:
        return this.#scanDefault(chunk, index);
      case STATE.STRING:
        return this.#scanString(chunk, index);
      case STATE.STRING_ESCAPE:
        return this.#scanStringEscape(chunk, index);
      case STATE.STRING_UNICODE:
        return this.#scanStringUnicode(chunk, index);
      case STATE.NUMBER:
        return this.#scanNumber(chunk, index);
      case STATE.KEYWORD:
        return this.#scanKeyword(chunk, index);
      case STATE.SLASH:
        return this.#scanSlash(chunk, index);
      case STATE.LINE_COMMENT:
        return this.#scanLineComment(chunk, index);
      case STATE.BLOCK_COMMENT:
        return this.#scanBlockComment(chunk, index);
      case STATE.BLOCK_COMMENT_ASTERISK:
        return this.#scanBlockCommentAsterisk(chunk, index);
    }
  }

  #scanDefault(chunk: string, index: number): number {
    const code = chunk.charCodeAt(index);
    if (code === CHAR.SPACE || code === CHAR.TAB) {
      return index + 1;
    }
    if (isNewline(code)) {
      this.#countNewline(code, this.#chunkOffset + index);
      return index + 1;
    }

    this.#tokenOffset = this.#chunkOffset + index;
    this.#buffer = "";
    if (code === CHAR.DOUBLE_QUOTE) {
      this.#state = STATE.STRING;
      this.#isStringNeeded = this.#handler.isStringNeeded();
      return index + 1;
    }
    if (code === CHAR.SLASH) {
      this.#state = STATE.SLASH;
      return index + 1;
    }
    if (isDigit(code) || code === CHAR.MINUS) {
      this.#state = STATE.NUMBER;
      return index;
    }
    if (isWordPart(code)) {
      this.#state = STATE.KEYWORD;
      return index;
    }

    const char = String.fromCodePoint(chunk.codePointAt(index) ?? code);
    switch (char) {
      case "{":
      case "}":
      case "[":
      case "]":
      case ":":
      case ",":
        this.#handler.onPunctuator(char);
        return index + 1;
      default:
        throw this.createError(`Unexpected ${quote(char)}`);
    }
  }

  #scanString(chunk: string, start: number): number {
    for (let index = start; index < chunk.length; index++) {
      const code = chunk.charCodeAt(index);
      if (code === CHAR.DOUBLE_QUOTE) {
        this.#state = STATE.DEFAULT;
        this.#appendString(chunk.slice(start, index));
        this.#handler.onScalar(detach(this.#buffer));
        return index + 1;
      }
      if (code === CHAR.BACKSLASH) {
        this.#appendString(chunk.slice(start, index));
        this.#state = STATE.STRING_ESCAPE;
        return index + 1;
      }
      if (code < CHAR.SPACE) {
        throw this.createError(
          isNewline(code)
            ? "Unexpected newline in a string"
            : `Unescaped control character U+${code.toString(16).toUpperCase().padStart(4, "0")} in a string`,
          this.#chunkOffset + index,
        );
      }
    }
    this.#appendString(chunk.slice(start));
    return chunk.length;
  }

  #appendString(text: string): void {
    if (this.#isStringNeeded) {
      this.#buffer += text;
    }
  }

  #scanStringEscape(chunk: string, index: number): number {
    const char = chunk.charAt(index);
    if (char === "u") {
      this.#hexDigits = "";
      this.#state = STATE.STRING_UNICODE;
      return index + 1;
    }
    const unescaped = ESCAPES.get(char);
    if (unescaped === undefined) {
      throw this.createError("Invalid escape sequence in a string", this.#chunkOffset + index);
    }
    this.#appendString(unescaped);
    this.#state = STATE.STRING;
    return index + 1;
  }

  #scanStringUnicode(chunk: string, index: number): number {
    const char = chunk.charAt(index);
    if (!HEX_REGEXP.test(char)) {
      throw this.createError("Invalid Unicode escape sequence in a string", this.#chunkOffset + index);
    }
    this.#hexDigits += char;
    if (this.#hexDigits.length === 4) {
      this.#appendString(String.fromCharCode(Number.parseInt(this.#hexDigits, 16)));
      this.#state = STATE.STRING;
    }
    return index + 1;
  }

  #scanNumber(chunk: string, start: number): number {
    let index = start;
    while (index < chunk.length && isNumberPart(chunk.charCodeAt(index))) {
      index++;
    }
    this.#buffer += chunk.slice(start, index);
    // the token may continue in the next chunk otherwise
    if (index < chunk.length) {
      this.#finishNumber();
    }
    return index;
  }

  #finishNumber(): void {
    if (!NUMBER_REGEXP.test(this.#buffer)) {
      throw this.createError(`Invalid number ${quote(this.#buffer)}`);
    }
    this.#state = STATE.DEFAULT;
    this.#handler.onScalar(Number(this.#buffer), this.#buffer);
  }

  #scanKeyword(chunk: string, start: number): number {
    let index = start;
    while (index < chunk.length && isWordPart(chunk.charCodeAt(index))) {
      index++;
    }
    this.#buffer += chunk.slice(start, index);
    // the token may continue in the next chunk otherwise, unless it is already too long for a keyword
    if (index < chunk.length || this.#buffer.length > MAX_QUOTED_LENGTH) {
      this.#finishKeyword();
    }
    return index;
  }

  #finishKeyword(): void {
    const value = KEYWORDS.get(this.#buffer);
    if (value === undefined) {
      throw this.createError(`Unexpected ${quote(this.#buffer)}`);
    }
    this.#state = STATE.DEFAULT;
    this.#handler.onScalar(value);
  }

  #scanSlash(chunk: string, index: number): number {
    const code = chunk.charCodeAt(index);
    if (code === CHAR.SLASH) {
      this.#state = STATE.LINE_COMMENT;
    } else if (code === CHAR.ASTERISK) {
      this.#state = STATE.BLOCK_COMMENT;
    } else {
      throw this.createError("Unexpected `/`");
    }
    return index + 1;
  }

  #scanLineComment(chunk: string, start: number): number {
    for (let index = start; index < chunk.length; index++) {
      if (isNewline(chunk.charCodeAt(index))) {
        this.#state = STATE.DEFAULT;
        return index;
      }
    }
    return chunk.length;
  }

  #scanBlockComment(chunk: string, start: number): number {
    for (let index = start; index < chunk.length; index++) {
      const code = chunk.charCodeAt(index);
      if (code === CHAR.ASTERISK) {
        this.#state = STATE.BLOCK_COMMENT_ASTERISK;
        return index + 1;
      }
      if (isNewline(code)) {
        this.#countNewline(code, this.#chunkOffset + index);
      }
    }
    return chunk.length;
  }

  #scanBlockCommentAsterisk(chunk: string, index: number): number {
    const code = chunk.charCodeAt(index);
    if (code === CHAR.SLASH) {
      this.#state = STATE.DEFAULT;
      return index + 1;
    }
    if (code === CHAR.ASTERISK) {
      return index + 1;
    }
    this.#state = STATE.BLOCK_COMMENT;
    return index;
  }

  /** counts `\n`, `\r` and `\r\n` as one newline each */
  #countNewline(code: number, offset: number): void {
    if (code === CHAR.CARRIAGE_RETURN) {
      this.#lastCarriageReturnOffset = offset;
      this.#line++;
    } else if (this.#lastCarriageReturnOffset !== offset - 1) {
      this.#line++;
    }
    this.#lineOffset = offset + 1;
  }
}
