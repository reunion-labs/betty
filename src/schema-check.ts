import { z } from 'zod';

// Issues keep the vocabulary of the previous validator (codes, fields, wording, key order): it is what config and
// protocol errors show, so it must not follow the validator's version. This is the only module that turns a
// zod issue into output. Default texts come from the parse-time `error` option, so a schema's own message wins.

/** One issue in the public vocabulary. */
export interface SchemaIssue {
  code: string;
  path: Array<string | number>;
  message: string;
  [field: string]: unknown;
}

export type SchemaCheckResult<T> = { success: true; data: T } | { success: false; issues: SchemaIssue[] };

type AnyIssue = z.core.$ZodIssue;
type InvalidType = Extract<AnyIssue, { code: 'invalid_type' }>;
type Path = Array<string | number>;

// A plugin written for core 0.2.0 builds its schemas with zod 3: the `z` of the core it was installed with, which a
// background update does not replace. Such a schema cannot be part of a zod 4 schema, so `adoptSchema` wraps it. Its
// failure travels through zod 4 as one custom issue that carries the schema and the value; the conversion below then
// parses again with the full path and takes the zod 3 issues as they are.
interface Zod3Schema {
  _parseSync(input: { data: unknown; path: Path; parent: object }): { status: 'valid' | 'dirty' | 'aborted'; value: unknown };
}

interface Zod3Failure {
  zod3: { schema: Zod3Schema; value: unknown };
}

/** Whether a zod 3 schema found its value unusable (`aborted`) or only breaking a rule (`dirty`), for each of its issues. */
const zod3Status = new WeakMap<SchemaIssue, 'dirty' | 'aborted'>();

/** Runs a zod 3 schema as a zod 3 union or object runs its members, which is how core 0.2.0 ran it. */
function parseZod3(schema: Zod3Schema, value: unknown, path: Path): { status: string; value: unknown; issues: SchemaIssue[] } {
  const issues: SchemaIssue[] = [];
  const { status, value: data } = schema._parseSync({ data: value, path, parent: { common: { issues, async: false }, path, data: value, parent: null } });
  if (status !== 'valid') for (const issue of issues) zod3Status.set(issue, status);
  return { status, value: data, issues };
}

// zod 3 tags every schema with `_def.typeName`; zod 4 has no such tag.
function isZod3Schema(schema: object): schema is Zod3Schema {
  const { _def: def, _parseSync: parse } = schema as { _def?: { typeName?: unknown }; _parseSync?: unknown };
  return typeof def?.typeName === 'string' && typeof parse === 'function';
}

function isZod3Failure(issue: object): issue is Zod3Failure {
  return 'zod3' in issue;
}

function zod3Issues({ zod3 }: Zod3Failure, path: Path): SchemaIssue[] {
  return parseZod3(zod3.schema, zod3.value, path).issues;
}

/** A plugin's schema as one the core can put into its own: a zod 3 schema is wrapped, any other is returned as it is. */
export function adoptSchema(schema: object): object {
  if (!isZod3Schema(schema)) return schema;
  // `optional` passes a missing key on to the schema, which decides about it.
  return z.unknown().optional().transform((value, ctx) => {
    const result = parseZod3(schema, value, []);
    if (result.status === 'valid') return result.value;
    ctx.addIssue({ code: 'custom', zod3: { schema, value }, continue: result.status === 'dirty' } as unknown as string);
    return z.NEVER;
  });
}

function classifyType(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'number') return Number.isNaN(value) ? 'nan' : 'number';
  if (kind === 'object') {
    if (Array.isArray(value)) return 'array';
    if (value instanceof Map) return 'map';
    if (value instanceof Set) return 'set';
    if (value instanceof Date) return 'date';
    return 'object';
  }
  return kind;
}

function joinValues(values: readonly unknown[], separator = ' | '): string {
  return values.map((value) => (typeof value === 'string' ? `'${value}'` : String(value))).join(separator);
}

function requiredOrExpected(expected: string, received: string): string {
  return received === 'undefined' ? 'Required' : `Expected ${expected}, received ${received}`;
}

// Every number field of this core is an integer, so an infinite value fails the integer check.
function isIntFailure(issue: InvalidType): boolean {
  return issue.expected === 'int' || (issue.expected === 'number' && (issue.input === Infinity || issue.input === -Infinity));
}

// Enum and literal share one zod 4 code; the core's and the bundled plugins' schemas have no one-value enum and no
// multi-value literal, so the value count tells them apart.
function isEnum(values: readonly unknown[]): boolean {
  return values.length > 1;
}

function zod3ErrorMap(issue: AnyIssue): string | undefined {
  switch (issue.code) {
    case 'invalid_type':
      if (isIntFailure(issue)) return 'Expected integer, received float';
      return requiredOrExpected(issue.expected === 'record' ? 'object' : issue.expected, classifyType(issue.input));
    case 'invalid_value':
      if (!isEnum(issue.values)) return `Invalid literal value, expected ${JSON.stringify(issue.values[0])}`;
      if (typeof issue.input !== 'string') return requiredOrExpected(joinValues(issue.values), classifyType(issue.input));
      return `Invalid enum value. Expected ${joinValues(issue.values)}, received '${issue.input}'`;
    case 'too_small':
      if (issue.origin === 'number' || issue.origin === 'int') return `Number must be ${issue.inclusive ? 'greater than or equal to' : 'greater than'} ${issue.minimum}`;
      if (issue.origin === 'string') return `String must contain at least ${issue.minimum} character(s)`;
      return issue.origin === 'array' ? `Array must contain at least ${issue.minimum} element(s)` : undefined;
    case 'too_big':
      if (issue.origin === 'number' || issue.origin === 'int') return `Number must be ${issue.inclusive ? 'less than or equal to' : 'less than'} ${issue.maximum}`;
      if (issue.origin === 'string') return `String must contain at most ${issue.maximum} character(s)`;
      return issue.origin === 'array' ? `Array must contain at most ${issue.maximum} element(s)` : undefined;
    case 'unrecognized_keys':
      return `Unrecognized key(s) in object: ${joinValues(issue.keys, ', ')}`;
    case 'invalid_format':
      return issue.format === 'regex' ? 'Invalid' : undefined;
    case 'invalid_union':
      return issue.discriminator === undefined ? undefined : `Invalid discriminator value. Expected ${joinValues((issue as unknown as { options: unknown[] }).options)}`;
    default:
      return undefined;
  }
}

function convertInvalidType(issue: InvalidType, path: Path): SchemaIssue[] {
  if (isIntFailure(issue)) return [{ code: 'invalid_type', expected: 'integer', received: 'float', message: issue.message, path }];
  const expected = issue.expected === 'record' ? 'object' : issue.expected;
  return [{ code: 'invalid_type', expected, received: classifyType(issue.input), path, message: issue.message }];
}

function convertInvalidValue(issue: Extract<AnyIssue, { code: 'invalid_value' }>, path: Path): SchemaIssue[] {
  if (!isEnum(issue.values)) return [{ received: issue.input, code: 'invalid_literal', expected: issue.values[0], path, message: issue.message }];
  // A non-string never reached the membership check in the previous validator.
  if (typeof issue.input !== 'string') return [{ expected: joinValues(issue.values), received: classifyType(issue.input), code: 'invalid_type', path, message: issue.message }];
  return [{ received: issue.input, code: 'invalid_enum_value', options: issue.values, path, message: issue.message }];
}

const numberLike = (origin: string): string => (origin === 'int' ? 'number' : origin);

function convertTooSmall(issue: Extract<AnyIssue, { code: 'too_small' }>, path: Path): SchemaIssue[] {
  return [{ code: 'too_small', minimum: issue.minimum, type: numberLike(issue.origin), inclusive: issue.inclusive, exact: false, message: issue.message, path }];
}

function convertTooBig(issue: Extract<AnyIssue, { code: 'too_big' }>, path: Path): SchemaIssue[] {
  return [{ code: 'too_big', maximum: issue.maximum, type: numberLike(issue.origin), inclusive: issue.inclusive, exact: false, message: issue.message, path }];
}

function convertInvalidFormat(issue: Extract<AnyIssue, { code: 'invalid_format' }>, path: Path): SchemaIssue[] {
  // No schema of this core uses another string format; keep zod's own shape rather than invent a translation.
  if (issue.format !== 'regex') return [{ code: issue.code, path, message: issue.message, format: issue.format }];
  return [{ validation: 'regex', code: 'invalid_string', message: issue.message, path }];
}

// The only issues that do not stop a union arm from being chosen.
const SOFT_CODES = new Set(['too_small', 'too_big', 'invalid_string', 'unrecognized_keys', 'custom']);

function isSoft(issue: SchemaIssue): boolean {
  const status = zod3Status.get(issue);
  if (status !== undefined) return status === 'dirty';
  return SOFT_CODES.has(issue.code) || (issue.code === 'invalid_type' && issue.expected === 'integer');
}

// A wrong type at a path ends the checks of that value: later length bounds at the same path are not reported.
function dropAfterTypeMismatch(issues: SchemaIssue[]): SchemaIssue[] {
  const broken = new Set<string>();
  return issues.filter((issue) => {
    if (zod3Status.has(issue)) return true;
    const key = JSON.stringify(issue.path);
    if (issue.code === 'invalid_type' && issue.expected !== 'integer') broken.add(key);
    return !(broken.has(key) && (issue.code === 'too_small' || issue.code === 'too_big'));
  });
}

// zod 3 takes the first arm that has only soft issues and reports its issues as they are; otherwise invalid_union.
function convertInvalidUnion(issue: Extract<AnyIssue, { code: 'invalid_union' }>, path: Path): SchemaIssue[] {
  if (issue.discriminator !== undefined) {
    return [{ code: 'invalid_union_discriminator', options: (issue as unknown as { options: unknown[] }).options, path, message: issue.message }];
  }
  const arms = issue.errors.map((arm) => dropAfterTypeMismatch(arm.flatMap((inner) => convertIssue(inner, path))));
  const soft = arms.find((arm) => arm.every(isSoft));
  if (soft) return soft;
  return [{ code: 'invalid_union', unionErrors: arms.map((issues) => ({ issues, name: 'ZodError' })), path, message: issue.message }];
}

// The previous validator reported a bad record key as the key schema's own issue, at the entry's path.
function convertInvalidKey(issue: Extract<AnyIssue, { code: 'invalid_key' }>, path: Path): SchemaIssue[] {
  return issue.issues.flatMap((inner) => convertIssue(inner, path));
}

/** `issue` in the public vocabulary; its path is relative to `base`. */
function convertIssue(issue: AnyIssue, base: Path): SchemaIssue[] {
  const path = [...base, ...(issue.path as Path)];
  switch (issue.code) {
    case 'invalid_type': return convertInvalidType(issue, path);
    case 'invalid_value': return convertInvalidValue(issue, path);
    case 'too_small': return convertTooSmall(issue, path);
    case 'too_big': return convertTooBig(issue, path);
    case 'unrecognized_keys': return [{ code: 'unrecognized_keys', keys: issue.keys, path, message: issue.message }];
    case 'invalid_format': return convertInvalidFormat(issue, path);
    case 'custom': return isZod3Failure(issue) ? zod3Issues(issue, path) : [{ code: 'custom', message: issue.message, path }];
    case 'invalid_union': return convertInvalidUnion(issue, path);
    case 'invalid_key': return convertInvalidKey(issue, path);
    default: {
      // Foreign issue (for example a plugin's z.email()): kept as zod reports it, without the checked value.
      const { input: _input, ...rest } = issue as unknown as Record<string, unknown>;
      return [{ ...rest, path } as unknown as SchemaIssue];
    }
  }
}

const PARSE_OPTIONS = { error: zod3ErrorMap as z.core.$ZodErrorMap, reportInput: true };

/** `schema.safeParse(value)` whose failure carries issues in the public vocabulary; only a bad enum or literal quotes the value it got. */
export function checkSchema<T>(schema: z.ZodType<T>, value: unknown): SchemaCheckResult<T> {
  const result = schema.safeParse(value, PARSE_OPTIONS);
  if (result.success) return { success: true, data: result.data };
  return { success: false, issues: dropAfterTypeMismatch(result.error.issues.flatMap((issue) => convertIssue(issue as AnyIssue, []))) };
}

/** Thrown by `parseSchemaOrThrow`; `message` is the issue array as two-space indented JSON, like the old ZodError. */
export class SchemaCheckError extends Error {
  readonly issues: SchemaIssue[];
  constructor(issues: SchemaIssue[]) {
    super(JSON.stringify(issues, null, 2));
    this.name = 'ZodError';
    this.issues = issues;
  }
}

/** `schema.parse(value)` that throws `SchemaCheckError`. */
export function parseSchemaOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = checkSchema(schema, value);
  if (!result.success) throw new SchemaCheckError(result.issues);
  return result.data;
}

/** A schema rebuilt by `build` on every parse; zod 4's `z.lazy` would call it once and keep the result. A missing key reaches it as undefined. */
export function dynamicSchema<T>(build: () => z.ZodType<T>): z.ZodType<T> {
  return z.unknown().optional().transform((value, ctx): T => {
    const result = build().safeParse(value, PARSE_OPTIONS);
    if (!result.success) {
      for (const issue of result.error.issues) ctx.addIssue(issue as unknown as string);
      return z.NEVER;
    }
    return result.data;
  });
}
