export type JsoncPosition = {
  /** 0-based offset from the beginning of the document, in UTF-16 code units */
  offset: number;
  /** 1-based line number */
  line: number;
  /** 1-based column number, in UTF-16 code units */
  column: number;
};

/** Thrown when a document is not valid JSONC. */
export class JsoncSyntaxError extends SyntaxError {
  override readonly name = "JsoncSyntaxError";
  readonly offset: number;
  readonly line: number;
  readonly column: number;

  constructor(message: string, { offset, line, column }: JsoncPosition) {
    super(`${message} (line ${line}, column ${column})`);
    this.offset = offset;
    this.line = line;
    this.column = column;
  }
}
