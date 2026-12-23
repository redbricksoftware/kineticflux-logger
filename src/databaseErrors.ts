/**
 * What a log may hold of the error of a database. (logger-002-02)
 *
 * The servers quote the data of a refused row or query in several fields and, with
 * translated messages, in any language. So this does not look for values: it names what
 * holds none (the words before the first value, column names, codes), and leaves out the rest.
 */
type Fields = Record<string, unknown>;

const REDACTED = '[REDACTED]';

/** Letters, spaces and light punctuation from the start: anything that may open a value ends it, such as a quote, a digit, a bracket or a colon. */
const WORDS = /^[\p{L}\p{M}\s,.;/_-]*/u;
const QUOTE = /["'`»«„“”‚‘’「『]/;

/** Postgres: a value that a type or an enum does not take is part of the message in class 22. */
const PG_DATA_EXCEPTION = /^22/;
const PG_INTEGRITY_VIOLATION = /^23/;
const PG_DEADLOCK = '40P01';

/** MySQL messages whose quotes hold names only: of a user, database, table, column or constraint. */
const MYSQL_NAMES_ONLY = new Set([1044, 1045, 1048, 1049, 1054, 1062, 1146, 1264, 1364, 1406, 1451, 1452]);
const MYSQL_DUPLICATE = 1062;

function isPostgresError(e: Fields): boolean {
  return typeof e.severity === 'string' && typeof e.code === 'string';
}

function isMysqlError(e: Fields): boolean {
  return typeof e.sqlState === 'string' || typeof e.sqlMessage === 'string';
}

function isMongoError(e: Fields): boolean {
  return typeof e.name === 'string' && e.name.startsWith('Mongo');
}

/** TypeORM adds the query with its bind parameters to its errors. */
function isQueryError(e: Fields): boolean {
  return typeof e.query === 'string' && typeof e.parameters === 'object' && e.parameters !== null;
}

function wordsBeforeValue(text: string): string {
  const words = WORDS.exec(text)?.[0] ?? '';
  return words.length === text.length ? text : `${words.trimEnd()} ${REDACTED}`.trimStart();
}

/**
 * `Key (a, b)=(1, x) already exists.`: the columns stand before the first `)=(`, and what
 * follows the last `)` is the server's text, whatever brackets the values have.
 */
function keyDetail(detail: string): string | undefined {
  const values = detail.indexOf(')=(');
  if (values < 0 || !/^[\p{L}\p{M}\s]*\(/u.test(detail)) return undefined;
  return `${detail.slice(0, values)})=(${REDACTED}${detail.slice(detail.lastIndexOf(')'))}`;
}

function postgresText(e: Fields, key: string, text: string): string {
  if (key === 'internalQuery') return REDACTED;
  // A deadlock names processes and transactions, no data.
  if (key === 'detail' && e.code === PG_DEADLOCK) return text;
  // RAISE in a function: its author wrote the detail and the hint, with any value in them.
  if (key !== 'where' && e.routine === 'exec_stmt_raise') return REDACTED;
  if (key === 'detail' && PG_INTEGRITY_VIOLATION.test(e.code as string)) return keyDetail(text) ?? wordsBeforeValue(text);
  return wordsBeforeValue(text);
}

function mysqlMessage(e: Fields, message: string): string {
  if (e.errno === MYSQL_DUPLICATE) return `${wordsBeforeValue(message)}${/ for key '[^']*'$/.exec(message)?.[0] ?? ''}`;
  if (MYSQL_NAMES_ONLY.has(e.errno as number)) return message;
  return cutAtQuote(message);
}

function cutAtQuote(message: string): string {
  const quote = message.search(QUOTE);
  return quote < 0 ? message : message.slice(0, quote) + REDACTED;
}

/** `E11000 duplicate key error collection: db.users index: email_1 dup key: { email: "a@b.c" }` */
function mongoMessage(message: string): string {
  const key = message.indexOf('dup key:');
  return key < 0 ? message : `${message.slice(0, key)}dup key: ${REDACTED}`;
}

function mongoField(key: string, value: unknown): { value: unknown } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  switch (key) {
    case 'keyValue':
      return { value: Object.fromEntries(Object.keys(value).map((name) => [name, REDACTED])) };
    case 'writeErrors': {
      // Each holds the refused document; `code` and `index` say what failed and where.
      const errors = Array.isArray(value) ? (value as Fields[]) : [value as Fields];
      return { value: errors.map((e) => ({ index: e?.index, code: e?.code })) };
    }
    // The answer of the server and the result of the bulk write repeat the fields above.
    case 'errorResponse':
    case 'result':
    case 'errInfo':
      return { value: REDACTED };
    default:
      return undefined;
  }
}

/** The value to log for a field of a database error, or undefined when the field needs no care. */
export function safeDatabaseField(error: object, key: string): { value: unknown } | undefined {
  const e = error as Fields;
  const value = e[key];
  if (key === 'parameters' && isQueryError(e)) {
    // They have no names to go by, and hold password hashes and personal data.
    return { value: `[${Object.keys(value as object).length} parameters]` };
  }
  if (isMongoError(e)) return mongoField(key, value);
  if (typeof value !== 'string') return undefined;
  if (isPostgresError(e) && ['detail', 'hint', 'where', 'internalQuery'].includes(key)) return { value: postgresText(e, key, value) };
  if (isMysqlError(e)) {
    // mysql2 puts the values into the text of the query.
    if (key === 'sql') return { value: wordsBeforeValue(value.replace(/`/g, '')) };
    if (key === 'sqlMessage') return { value: mysqlMessage(e, value) };
  }
  return undefined;
}

/** The message of an error without the values that a database quotes in it. */
export function safeErrorMessage(error: { message: string }): string {
  const e = error as unknown as Fields;
  const { message } = error;
  if (isPostgresError(e)) return PG_DATA_EXCEPTION.test(e.code as string) ? cutAtQuote(message) : message;
  if (isMysqlError(e)) return mysqlMessage(e, message);
  if (isMongoError(e)) return mongoMessage(message);
  return message;
}

/** `text` holds the messages of an error and its causes, as a stack does: each is replaced by its safe form. */
export function withSafeMessages(text: string, error: unknown): string {
  let safe = text;
  let current = error;
  for (let depth = 0; depth < 10 && typeof current === 'object' && current !== null; depth++) {
    const { message, cause } = current as { message?: unknown; cause?: unknown };
    if (typeof message === 'string' && message) {
      const replacement = safeErrorMessage(current as Error);
      if (replacement !== message) safe = safe.split(message).join(replacement);
    }
    current = cause;
  }
  return safe;
}
