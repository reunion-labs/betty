import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';
import { guardKeys } from './guarded-keys.js';
import { SchemaCheckError, adoptSchema, checkFileContent, checkSchema, dynamicSchema, parseSchemaOrThrow, type SchemaIssue } from './schema-check.js';

// Expected values below are the actual zod 3 (0.2.0) output for the same schema and input, recorded once against
// a real zod 3 install and kept here as literals so this test does not depend on zod 3 staying installed.

describe('checkSchema', () => {
  it('returns the data unchanged on success', () => {
    const result = checkSchema(z.object({ a: z.string() }), { a: 'x' });
    expect(result).toEqual({ success: true, data: { a: 'x' } });
  });

  it('reports a missing field as invalid_type/Required', () => {
    const result = checkSchema(z.object({ a: z.string() }).strict(), {});
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_type', expected: 'string', received: 'undefined', path: ['a'], message: 'Required' }]
    });
  });

  it('reports a wrong-type field as invalid_type/Expected X, received Y', () => {
    const result = checkSchema(z.object({ a: z.string() }), { a: 1 });
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_type', expected: 'string', received: 'number', path: ['a'], message: 'Expected string, received number' }]
    });
  });

  it('reports a null field as invalid_type/received null', () => {
    const result = checkSchema(z.object({ a: z.string() }), { a: null });
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_type', expected: 'string', received: 'null', path: ['a'], message: 'Expected string, received null' }]
    });
  });

  it('classifies NaN as "nan"', () => {
    const result = checkSchema(z.number(), NaN);
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_type', expected: 'number', received: 'nan', path: [], message: 'Expected number, received nan' }]
    });
  });

  it.each([
    ['array', []],
    ['map', new Map()],
    ['set', new Set()],
    ['date', new Date()],
    ['object', {}],
    ['boolean', true],
    ['bigint', 1n],
    ['symbol', Symbol('s')],
    ['function', () => undefined]
  ])('classifies a %s value received by a string schema', (received, value) => {
    const result = checkSchema(z.string(), value);
    expect(result.success).toBe(false);
    expect(result.success ? null : result.issues[0]).toMatchObject({ code: 'invalid_type', expected: 'string', received });
  });

  it('names a non-integer number "float", not the zod 4 safe-int wording', () => {
    const result = checkSchema(z.number().int(), 1.5);
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_type', expected: 'integer', received: 'float', path: [], message: 'Expected integer, received float' }]
    });
  });

  it('names a record type mismatch "object", as zod 3 did (zod 4 says "record")', () => {
    const result = checkSchema(z.record(z.string(), z.number()), []);
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_type', expected: 'object', received: 'array', path: [], message: 'Expected object, received array' }]
    });
  });

  it('reports too_small for a string, a number and an array with the zod 3 wording', () => {
    expect(checkSchema(z.string().min(1), '')).toEqual({
      success: false,
      issues: [{ code: 'too_small', minimum: 1, type: 'string', inclusive: true, exact: false, path: [], message: 'String must contain at least 1 character(s)' }]
    });
    expect(checkSchema(z.number().min(1), 0)).toEqual({
      success: false,
      issues: [{ code: 'too_small', minimum: 1, type: 'number', inclusive: true, exact: false, path: [], message: 'Number must be greater than or equal to 1' }]
    });
    expect(checkSchema(z.array(z.string()).min(1), [])).toEqual({
      success: false,
      issues: [{ code: 'too_small', minimum: 1, type: 'array', inclusive: true, exact: false, path: [], message: 'Array must contain at least 1 element(s)' }]
    });
  });

  it('reports too_big for a string, a number and an array with the zod 3 wording', () => {
    expect(checkSchema(z.string().max(2), 'abc')).toEqual({
      success: false,
      issues: [{ code: 'too_big', maximum: 2, type: 'string', inclusive: true, exact: false, path: [], message: 'String must contain at most 2 character(s)' }]
    });
    expect(checkSchema(z.number().max(5), 9)).toEqual({
      success: false,
      issues: [{ code: 'too_big', maximum: 5, type: 'number', inclusive: true, exact: false, path: [], message: 'Number must be less than or equal to 5' }]
    });
    expect(checkSchema(z.array(z.string()).max(1), ['a', 'b'])).toEqual({
      success: false,
      issues: [{ code: 'too_big', maximum: 1, type: 'array', inclusive: true, exact: false, path: [], message: 'Array must contain at most 1 element(s)' }]
    });
  });

  it('keeps zod 4 too_small/too_big wording for a type this core has no zod 3 template for (bigint)', () => {
    const tooSmall = checkSchema(z.bigint().min(5n), 1n);
    expect(tooSmall.success).toBe(false);
    expect(tooSmall.success ? null : tooSmall.issues[0]).toMatchObject({ code: 'too_small', type: 'bigint', message: 'Too small: expected bigint to be >=5' });
    const tooBig = checkSchema(z.bigint().max(5n), 9n);
    expect(tooBig.success).toBe(false);
    expect(tooBig.success ? null : tooBig.issues[0]).toMatchObject({ code: 'too_big', type: 'bigint', message: 'Too big: expected bigint to be <=5' });
  });

  it('reports a regex failure without a custom message as invalid_string/Invalid', () => {
    const result = checkSchema(z.string().regex(/^a$/), 'b');
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_string', validation: 'regex', path: [], message: 'Invalid' }]
    });
  });

  it('keeps a custom regex message as it is', () => {
    const result = checkSchema(z.string().regex(/^a$/, 'NUL'), 'b');
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_string', validation: 'regex', path: [], message: 'NUL' }]
    });
  });

  it('keeps zod 4 shape for a string format this core never uses (email)', () => {
    const result = checkSchema(z.string().email(), 'x');
    expect(result.success).toBe(false);
    expect(result.success ? null : result.issues[0]).toMatchObject({ code: 'invalid_format', format: 'email', message: 'Invalid email address' });
    expect(result.success ? null : result.issues[0].input).toBeUndefined();
  });

  it('reports a literal mismatch as invalid_literal, including a literal missing from an object', () => {
    expect(checkSchema(z.literal(1), 2)).toEqual({
      success: false,
      issues: [{ code: 'invalid_literal', expected: 1, received: 2, path: [], message: 'Invalid literal value, expected 1' }]
    });
    const missing = checkSchema(z.object({ a: z.literal('x') }), {});
    expect(missing.success).toBe(false);
    expect(missing.success ? null : missing.issues[0]).toMatchObject({ code: 'invalid_literal', expected: 'x', path: ['a'], message: 'Invalid literal value, expected "x"' });
    expect(missing.success ? null : missing.issues[0].received).toBeUndefined();
  });

  it('reports an enum value that is a string but not a member as invalid_enum_value', () => {
    const result = checkSchema(z.enum(['a', 'b']), 'c');
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_enum_value', options: ['a', 'b'], received: 'c', path: [], message: "Invalid enum value. Expected 'a' | 'b', received 'c'" }]
    });
  });

  it('reports a missing or non-string enum field as invalid_type, not invalid_enum_value', () => {
    const missing = checkSchema(z.object({ a: z.enum(['a', 'b']) }), {});
    expect(missing).toEqual({
      success: false,
      issues: [{ code: 'invalid_type', expected: "'a' | 'b'", received: 'undefined', path: ['a'], message: 'Required' }]
    });
    const wrongType = checkSchema(z.enum(['a', 'b']), 3);
    expect(wrongType).toEqual({
      success: false,
      issues: [{ code: 'invalid_type', expected: "'a' | 'b'", received: 'number', path: [], message: "Expected 'a' | 'b', received number" }]
    });
  });

  it('reports unrecognized_keys with the zod 3 "key(s)" wording', () => {
    const one = checkSchema(z.object({ a: z.string() }).strict(), { a: 'x', b: 1 });
    expect(one).toEqual({
      success: false,
      issues: [{ code: 'unrecognized_keys', keys: ['b'], path: [], message: "Unrecognized key(s) in object: 'b'" }]
    });
    const many = checkSchema(z.object({ a: z.string() }).strict(), { a: 'x', b: 1, c: 2 });
    expect(many).toEqual({
      success: false,
      issues: [{ code: 'unrecognized_keys', keys: ['b', 'c'], path: [], message: "Unrecognized key(s) in object: 'b', 'c'" }]
    });
  });

  it('keeps a custom refine message, and the default when none was given', () => {
    const withMessage = checkSchema(z.string().refine(() => false, 'm'), 'x');
    expect(withMessage).toEqual({ success: false, issues: [{ code: 'custom', path: [], message: 'm' }] });
    const withoutMessage = checkSchema(z.string().refine(() => false), 'x');
    expect(withoutMessage).toEqual({ success: false, issues: [{ code: 'custom', path: [], message: 'Invalid input' }] });
  });

  it('converts a plain union failure into zod 3\'s nested unionErrors shape', () => {
    const result = checkSchema(z.union([z.string(), z.number()]), true);
    expect(result).toEqual({
      success: false,
      issues: [{
        code: 'invalid_union',
        path: [],
        message: 'Invalid input',
        unionErrors: [
          { name: 'ZodError', issues: [{ code: 'invalid_type', expected: 'string', received: 'boolean', path: [], message: 'Expected string, received boolean' }] },
          { name: 'ZodError', issues: [{ code: 'invalid_type', expected: 'number', received: 'boolean', path: [], message: 'Expected number, received boolean' }] }
        ]
      }]
    });
  });

  it('converts a discriminated union mismatch into invalid_union_discriminator', () => {
    const schema = z.discriminatedUnion('k', [z.object({ k: z.literal('a') }), z.object({ k: z.literal('b') })]);
    const result = checkSchema(schema, { k: 'z' });
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_union_discriminator', options: ['a', 'b'], path: ['k'], message: "Invalid discriminator value. Expected 'a' | 'b'" }]
    });
  });

  it('joins non-string discriminator options unquoted, as zod 3\'s joinValues did', () => {
    const schema = z.discriminatedUnion('k', [z.object({ k: z.literal(1) }), z.object({ k: z.literal(2) })]);
    const result = checkSchema(schema, { k: 3 });
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_union_discriminator', options: [1, 2], path: ['k'], message: 'Invalid discriminator value. Expected 1 | 2' }]
    });
  });

  it('unwraps a record invalid_key issue onto the entry\'s own path, as zod 3 placed it', () => {
    const schema = z.record(z.string().regex(/^a/), z.number());
    const result = checkSchema(schema, { b: 1 });
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'invalid_string', validation: 'regex', path: ['b'], message: 'Invalid' }]
    });
  });

  it('keeps zod 4 shape (minus input) for a code no schema of this core produces (not_multiple_of)', () => {
    const result = checkSchema(z.number().multipleOf(5), 3);
    expect(result.success).toBe(false);
    expect(result.success ? null : result.issues[0]).toMatchObject({ code: 'not_multiple_of', divisor: 5, path: [], message: 'Invalid number: must be a multiple of 5' });
    expect(result.success ? null : result.issues[0].input).toBeUndefined();
  });

  it('does not leak the validated input in received/expected', () => {
    const result = checkSchema(z.object({ secret: z.string() }).strict(), { secret: { token: 'do-not-leak' } });
    expect(JSON.stringify(result)).not.toContain('do-not-leak');
  });

  it('keeps a schema\'s own custom message for too_small, too_big and a missing/wrong-type field', () => {
    expect(checkSchema(z.string().min(3, 'custom min'), 'a')).toEqual({
      success: false,
      issues: [{ code: 'too_small', minimum: 3, type: 'string', inclusive: true, exact: false, path: [], message: 'custom min' }]
    });
    expect(checkSchema(z.string().max(1, 'custom max'), 'ab')).toEqual({
      success: false,
      issues: [{ code: 'too_big', maximum: 1, type: 'string', inclusive: true, exact: false, path: [], message: 'custom max' }]
    });
    expect(checkSchema(z.object({ a: z.string({ error: 'custom required' }) }).strict(), {})).toEqual({
      success: false,
      issues: [{ code: 'invalid_type', expected: 'string', received: 'undefined', path: ['a'], message: 'custom required' }]
    });
  });

  it('keeps a schema\'s own custom message for an unrecognized key', () => {
    const result = checkSchema(z.object({ a: z.string() }, { error: 'custom strict' }).strict(), { a: 'x', b: 1 });
    expect(result).toEqual({
      success: false,
      issues: [{ code: 'unrecognized_keys', keys: ['b'], path: [], message: 'custom strict' }]
    });
  });
});

describe('checkSchema fidelity with the previous validator', () => {
  const issuesOf = <T>(schema: z.ZodType<T>, value: unknown): SchemaIssue[] => {
    const result = checkSchema(schema, value);
    return result.success ? [] : result.issues;
  };

  it('splits enum from literal by value count (the premise: no one-value enum, no multi-value literal)', () => {
    expect(issuesOf(z.enum(['a', 'b']), 'c')[0].code).toBe('invalid_enum_value');
    expect(issuesOf(z.literal('a'), 'c')[0].code).toBe('invalid_literal');
  });

  it('keeps the full path inside union arms', () => {
    const schema = z.object({ a: z.union([z.string(), z.number()]) });
    const [issue] = issuesOf(schema, { a: true });
    expect(issue.code).toBe('invalid_union');
    expect(JSON.stringify(issue.unionErrors)).toBe(
      '[{"issues":[{"code":"invalid_type","expected":"string","received":"boolean","path":["a"],"message":"Expected string, received boolean"}],"name":"ZodError"},' +
      '{"issues":[{"code":"invalid_type","expected":"number","received":"boolean","path":["a"],"message":"Expected number, received boolean"}],"name":"ZodError"}]'
    );
  });

  it('reports the first arm that has only soft issues, flattened, at the full path', () => {
    const schema = z.object({ hooks: z.array(z.union([z.object({ id: z.string().min(3) }).strict(), z.object({ id: z.number(), x: z.string() }).strict()])) });
    expect(issuesOf(schema, { hooks: [{ id: 'a' }] })).toEqual([
      { code: 'too_small', minimum: 3, type: 'string', inclusive: true, exact: false, message: 'String must contain at least 3 character(s)', path: ['hooks', 0, 'id'] }
    ]);
  });

  it('treats an unrecognized key as soft inside a union', () => {
    const schema = z.union([z.object({ type: z.literal('full') }).strict(), z.object({ type: z.literal('x') }).strict()]);
    expect(issuesOf(schema, { type: 'full', extra: 1 })).toEqual([
      { code: 'unrecognized_keys', keys: ['extra'], path: [], message: "Unrecognized key(s) in object: 'extra'" }
    ]);
  });

  it('treats a failed integer check as soft inside a union', () => {
    const schema = z.union([z.object({ n: z.number().int() }), z.object({ n: z.string() })]);
    expect(issuesOf(schema, { n: 1.5 })).toEqual([
      { code: 'invalid_type', expected: 'integer', received: 'float', message: 'Expected integer, received float', path: ['n'] }
    ]);
  });

  it('does not add a length issue after a wrong type at the same path', () => {
    expect(issuesOf(z.object({ a: z.string().min(1) }), { a: [] })).toEqual([
      { code: 'invalid_type', expected: 'string', received: 'array', path: ['a'], message: 'Expected string, received array' }
    ]);
  });

  it('words an exclusive bound as "greater than" / "less than"', () => {
    expect(issuesOf(z.number().positive(), 0)[0]).toMatchObject({ code: 'too_small', minimum: 0, inclusive: false, message: 'Number must be greater than 0' });
    expect(issuesOf(z.number().lt(5), 9)[0]).toMatchObject({ code: 'too_big', maximum: 5, inclusive: false, message: 'Number must be less than 5' });
  });

  it.each([Infinity, -Infinity])('reports %s as a failed integer check', (value) => {
    expect(issuesOf(z.number().int(), value)).toEqual([
      { code: 'invalid_type', expected: 'integer', received: 'float', message: 'Expected integer, received float', path: [] }
    ]);
  });

  it('words an integer beyond the safe range as a number bound', () => {
    expect(issuesOf(z.number().int(), 2 ** 60)[0]).toMatchObject({ code: 'too_big', type: 'number', maximum: 9007199254740991, message: 'Number must be less than or equal to 9007199254740991' });
    expect(issuesOf(z.number().int(), -(2 ** 60))[0]).toMatchObject({ code: 'too_small', type: 'number', minimum: -9007199254740991, message: 'Number must be greater than or equal to -9007199254740991' });
  });
});

describe('checkSchema issue key order', () => {
  // `parseSchemaOrThrow`'s message is `JSON.stringify(issues, null, 2)`, so the key order of an issue is part of
  // the text a user reads (plugins.yaml and the two Hook directory checks print it). Each expected string below
  // is the exact zod 3 (0.2.0) `JSON.stringify` output for the same schema and input.
  function issuesJson<T>(schema: z.ZodType<T>, value: unknown): string {
    const result = checkSchema(schema, value);
    return JSON.stringify(result.success ? null : result.issues);
  }

  it('invalid_type: code, expected, received, path, message', () => {
    expect(issuesJson(z.object({ a: z.string() }).strict(), {})).toBe(
      '[{"code":"invalid_type","expected":"string","received":"undefined","path":["a"],"message":"Required"}]'
    );
  });

  it('invalid_type (int check): code, expected, received, message, path', () => {
    expect(issuesJson(z.number().int(), 1.5)).toBe(
      '[{"code":"invalid_type","expected":"integer","received":"float","message":"Expected integer, received float","path":[]}]'
    );
  });

  it('invalid_type (enum, wrong type): expected, received, code, path, message', () => {
    expect(issuesJson(z.enum(['a', 'b']), 3)).toBe(
      '[{"expected":"\'a\' | \'b\'","received":"number","code":"invalid_type","path":[],"message":"Expected \'a\' | \'b\', received number"}]'
    );
  });

  it('too_small: code, minimum, type, inclusive, exact, message, path', () => {
    expect(issuesJson(z.number().min(1), 0)).toBe(
      '[{"code":"too_small","minimum":1,"type":"number","inclusive":true,"exact":false,"message":"Number must be greater than or equal to 1","path":[]}]'
    );
  });

  it('too_big: code, maximum, type, inclusive, exact, message, path', () => {
    expect(issuesJson(z.number().max(5), 9)).toBe(
      '[{"code":"too_big","maximum":5,"type":"number","inclusive":true,"exact":false,"message":"Number must be less than or equal to 5","path":[]}]'
    );
  });

  it('unrecognized_keys: code, keys, path, message', () => {
    expect(issuesJson(z.object({ a: z.string() }).strict(), { a: 'x', b: 1, c: 2 })).toBe(
      '[{"code":"unrecognized_keys","keys":["b","c"],"path":[],"message":"Unrecognized key(s) in object: \'b\', \'c\'"}]'
    );
  });

  it('custom: code, message, path', () => {
    expect(issuesJson(z.string().refine(() => false, 'm'), 'x')).toBe('[{"code":"custom","message":"m","path":[]}]');
  });

  it('invalid_string (regex): validation, code, message, path', () => {
    expect(issuesJson(z.string().regex(/^a$/), 'b')).toBe('[{"validation":"regex","code":"invalid_string","message":"Invalid","path":[]}]');
  });

  it('invalid_literal: received, code, expected, path, message', () => {
    expect(issuesJson(z.literal(1), 2)).toBe('[{"received":2,"code":"invalid_literal","expected":1,"path":[],"message":"Invalid literal value, expected 1"}]');
  });

  it('invalid_enum_value: received, code, options, path, message', () => {
    expect(issuesJson(z.enum(['a', 'b']), 'c')).toBe(
      '[{"received":"c","code":"invalid_enum_value","options":["a","b"],"path":[],"message":"Invalid enum value. Expected \'a\' | \'b\', received \'c\'"}]'
    );
  });

  it('invalid_union_discriminator: code, options, path, message', () => {
    const schema = z.discriminatedUnion('k', [z.object({ k: z.literal('a') }), z.object({ k: z.literal('b') })]);
    expect(issuesJson(schema, { k: 'z' })).toBe(
      '[{"code":"invalid_union_discriminator","options":["a","b"],"path":["k"],"message":"Invalid discriminator value. Expected \'a\' | \'b\'"}]'
    );
  });

  it('invalid_union: code, unionErrors, path, message, with the nested ZodError as issues, name', () => {
    expect(issuesJson(z.union([z.string(), z.number()]), true)).toBe(
      '[{"code":"invalid_union","unionErrors":[' +
        '{"issues":[{"code":"invalid_type","expected":"string","received":"boolean","path":[],"message":"Expected string, received boolean"}],"name":"ZodError"},' +
        '{"issues":[{"code":"invalid_type","expected":"number","received":"boolean","path":[],"message":"Expected number, received boolean"}],"name":"ZodError"}' +
        '],"path":[],"message":"Invalid input"}]'
    );
  });
});

describe('parseSchemaOrThrow', () => {
  it('returns the data on success', () => {
    expect(parseSchemaOrThrow(z.object({ a: z.string() }), { a: 'x' })).toEqual({ a: 'x' });
  });

  it('throws a SchemaCheckError whose message is the issue array as two-space indented JSON', () => {
    let caught: unknown;
    try {
      parseSchemaOrThrow(z.object({ a: z.string() }).strict(), {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SchemaCheckError);
    const error = caught as SchemaCheckError;
    expect(error.name).toBe('ZodError');
    expect(error.message).toBe(JSON.stringify(error.issues, null, 2));
    expect(error.issues).toEqual([{ code: 'invalid_type', expected: 'string', received: 'undefined', path: ['a'], message: 'Required' }]);
  });
});

describe('dynamicSchema', () => {
  it('calls build again on every parse, unlike z.lazy (which caches the first result)', () => {
    let current: z.ZodType<string> = z.literal('first');
    const schema = dynamicSchema(() => current);
    expect(schema.safeParse('first').success).toBe(true);
    expect(schema.safeParse('second').success).toBe(false);
    current = z.literal('second');
    expect(schema.safeParse('second').success).toBe(true);
    expect(schema.safeParse('first').success).toBe(false);
  });

  it('surfaces the built schema\'s issues at the field\'s own path', () => {
    const schema = z.object({ checkout: dynamicSchema(() => z.object({ type: z.literal('full') }).strict()) }).strict();
    const result = schema.safeParse({ checkout: { type: 'other' } });
    expect(result.success).toBe(false);
    expect(result.success ? null : result.error.issues[0].path).toEqual(['checkout', 'type']);
  });

  // Every case below goes through checkSchema (not a plain safeParse), on a field wrapped in dynamicSchema, the
  // way business.ts, manifest.ts and remote-config.ts use it; each is checked against the zod 3 output for the
  // same schema and input, so a bug in dynamicSchema's own `reportInput`/`error` plumbing (the received value or
  // a custom message silently turning into the whole field's value) would show up here as a wrong issue.
  describe('issues of the built schema, through checkSchema', () => {
    const inner = () => z.object({
      type: z.literal('full'),
      kind: z.enum(['a', 'b']),
      extra: z.string().min(3, 'custom min')
    }).strict().refine((value) => value.extra !== 'bad', 'extra must not be "bad"');
    const outer = () => z.object({ checkout: dynamicSchema(inner) }).strict();

    it('a missing literal field inside the dynamic schema is still invalid_literal, as a literal (unlike an enum) is in zod 3', () => {
      const result = checkSchema(outer(), { checkout: { kind: 'a', extra: 'xyz' } });
      expect(result).toEqual({
        success: false,
        issues: [{ code: 'invalid_literal', expected: 'full', path: ['checkout', 'type'], message: 'Invalid literal value, expected "full"' }]
      });
    });

    it('a missing enum field inside the dynamic schema is invalid_type/Required, with the field\'s own (not the whole object\'s) input', () => {
      const result = checkSchema(outer(), { checkout: { type: 'full', extra: 'xyz' } });
      expect(result).toEqual({
        success: false,
        issues: [{ code: 'invalid_type', expected: "'a' | 'b'", received: 'undefined', path: ['checkout', 'kind'], message: 'Required' }]
      });
    });

    it('a wrong-type field inside the dynamic schema carries only its own value as "received"', () => {
      const result = checkSchema(outer(), { checkout: { type: 123, kind: 'a', extra: 'xyz' } });
      expect(result).toEqual({
        success: false,
        issues: [{ code: 'invalid_literal', expected: 'full', received: 123, path: ['checkout', 'type'], message: 'Invalid literal value, expected "full"' }]
      });
    });

    it('an enum value inside the dynamic schema, classified by the inner schema\'s own .type', () => {
      const result = checkSchema(outer(), { checkout: { type: 'full', kind: 'z', extra: 'xyz' } });
      expect(result).toEqual({
        success: false,
        issues: [{ code: 'invalid_enum_value', options: ['a', 'b'], received: 'z', path: ['checkout', 'kind'], message: "Invalid enum value. Expected 'a' | 'b', received 'z'" }]
      });
    });

    it('a custom rule inside the dynamic schema keeps its own message', () => {
      const result = checkSchema(outer(), { checkout: { type: 'full', kind: 'a', extra: 'bad' } });
      expect(result).toEqual({
        success: false,
        issues: [{ code: 'custom', path: ['checkout'], message: 'extra must not be "bad"' }]
      });
    });

    it('a custom min message inside the dynamic schema is not overwritten', () => {
      const result = checkSchema(outer(), { checkout: { type: 'full', kind: 'a', extra: 'x' } });
      expect(result).toEqual({
        success: false,
        issues: [{ code: 'too_small', minimum: 3, type: 'string', inclusive: true, exact: false, path: ['checkout', 'extra'], message: 'custom min' }]
      });
    });

    it('the dynamic field itself missing (the whole "checkout" key absent): invalid_type/Required, as a required object field missing is in zod 3, not the zod 4 "nonoptional" shape a bare z.unknown() field gets', () => {
      const result = checkSchema(outer(), {});
      expect(result).toEqual({
        success: false,
        issues: [{ code: 'invalid_type', expected: 'object', received: 'undefined', path: ['checkout'], message: 'Required' }]
      });
    });

    it('a missing key reaches a dynamic inner schema that itself accepts undefined, instead of stopping at zod 4\'s own required-field check', () => {
      const acceptsUndefined = () => z.object({ type: z.literal('full') }).strict().optional();
      const schema = z.object({ checkout: dynamicSchema(acceptsUndefined) }).strict();
      const result = checkSchema(schema, {});
      expect(result).toEqual({ success: true, data: {} });
    });
  });
});

// adoptSchema wraps a plugin's zod 3 schema (the `z` a plugin built for core 0.2.0 still has after a background
// update, since the update never replaces the npm-installed bootstrap package) so the core's zod 4 union or object
// can carry it as one arm or field. Every case below checks that the conversion loses nothing by comparing against
// a real `zod/v3` install: the same zod 3 schema, run directly, must behave exactly as it does through
// `adoptSchema` + `checkSchema`, nested one level deep in an object (so a wrong or missing full path would show up)
// and, in the union cases, next to a core arm built with the current `z` (zod 4) that always fails for the tested
// value, so only the wrapped plugin arm can be picked.
describe('adoptSchema: fidelity with a real zod 3 schema', () => {
  type Zod3Type = z3.ZodTypeAny;

  /** `value`, nested one level under an `outer` key, through the real zod 3 schema and through adoptSchema + checkSchema; both must agree. */
  function expectFidelity(z3Schema: Zod3Type, value: unknown): void {
    const z3Outer = z3.object({ outer: z3Schema }).strict();
    const z4Outer = z.object({ outer: adoptSchema(z3Schema as unknown as object) as unknown as z.ZodTypeAny }).strict();
    const expected = z3Outer.safeParse({ outer: value });
    const actual = checkSchema(z4Outer, { outer: value });
    if (expected.success) {
      expect(actual).toEqual({ success: true, data: expected.data });
    } else {
      expect(actual.success).toBe(false);
      expect(JSON.stringify(actual.success ? null : actual.issues)).toBe(JSON.stringify(expected.error.issues));
    }
  }

  /** `value` through a real zod 3 union of `z3Core` and `z3Plugin`, and through a zod 4 union of `z4Core` (built with the current `z`) and `adoptSchema(z3Plugin)`; both must agree, including which arm (if any) is picked. */
  function expectUnionFidelity(z3Core: Zod3Type, z3Plugin: Zod3Type, z4Core: z.ZodTypeAny, value: unknown): void {
    const expected = z3.union([z3Core, z3Plugin] as [Zod3Type, Zod3Type]).safeParse(value);
    const actual = checkSchema(z.union([z4Core, adoptSchema(z3Plugin as unknown as object) as unknown as z.ZodTypeAny]), value);
    if (expected.success) {
      expect(actual).toEqual({ success: true, data: expected.data });
    } else {
      expect(actual.success).toBe(false);
      expect(JSON.stringify(actual.success ? null : actual.issues)).toBe(JSON.stringify(expected.error.issues));
    }
  }

  it('matches a field type error', () => expectFidelity(z3.object({ a: z3.string() }), { a: 1 }));
  it('matches a missing (required) field', () => expectFidelity(z3.object({ a: z3.string() }), {}));
  it('matches an extra field on a strict object', () => expectFidelity(z3.object({ a: z3.string() }).strict(), { a: 'x', b: 1 }));
  it('matches a string length bound', () => expectFidelity(z3.object({ a: z3.string().min(2).max(4) }), { a: 'z' }));
  it('matches a number range bound', () => expectFidelity(z3.object({ a: z3.number().min(1).max(5) }), { a: 9 }));
  it('matches an enum mismatch', () => expectFidelity(z3.object({ a: z3.enum(['x', 'y']) }), { a: 'z' }));
  it('matches a literal mismatch', () => expectFidelity(z3.object({ a: z3.literal('full') }), { a: 'other' }));
  it('matches a nested union mismatch, with the full path', () => expectFidelity(z3.object({ a: z3.union([z3.string(), z3.number()]) }), { a: true }));
  it('matches a discriminatedUnion mismatch', () => expectFidelity(
    z3.object({ a: z3.discriminatedUnion('k', [z3.object({ k: z3.literal('a') }), z3.object({ k: z3.literal('b') })]) }),
    { a: { k: 'z' } }
  ));

  it('gives a field-level errorMap the full path (including the outer key), not just its own', () => {
    const field = z3.string({ errorMap: (issue) => ({ message: `bad at ${JSON.stringify(issue.path)}` }) });
    expectFidelity(z3.object({ y: field }), { y: 5 });
    const result = checkSchema(
      z.object({ outer: adoptSchema(z3.object({ y: field }) as unknown as object) as unknown as z.ZodTypeAny }).strict(),
      { outer: { y: 5 } }
    );
    expect(result).toEqual({ success: false, issues: [{ code: 'invalid_type', expected: 'string', received: 'number', path: ['outer', 'y'], message: 'bad at ["outer","y"]' }] });
  });

  it('matches a transform (success changes the value, failure still reports the field)', () => {
    expectFidelity(z3.object({ a: z3.string().transform((value) => value.toUpperCase()) }), { a: 'x' });
    expectFidelity(z3.object({ a: z3.string().transform((value) => value.toUpperCase()) }), { a: 1 });
  });

  it('matches a preprocess (success after coercion, failure when coercion does not help)', () => {
    const schema = z3.object({ a: z3.preprocess((value) => (typeof value === 'number' ? String(value) : value), z3.string().min(2)) });
    expectFidelity(schema, { a: 42 });
    expectFidelity(schema, { a: true });
  });

  it('matches a catch (always succeeds with the fallback on a failing inner schema)', () => expectFidelity(z3.object({ a: z3.number().catch(42) }), { a: 'not a number' }));
  it('matches a default on a missing field', () => expectFidelity(z3.object({ a: z3.string().default('d') }), {}));
  it.each([
    ['required', z3.object({ a: z3.string() })],
    ['optional', z3.object({ a: z3.string() }).optional()],
    ['defaulted', z3.object({ a: z3.string() }).default({ a: 'd' })]
  ])('decides about its own missing key as zod 3 did when the schema is %s', (_label, schema) => {
    const expected = z3.object({ outer: schema }).strict().safeParse({});
    const actual = checkSchema(z.object({ outer: adoptSchema(schema) as z.ZodTypeAny }).strict(), {});
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected.success ? { success: true, data: expected.data } : { success: false, issues: expected.error.issues }));
  });
  it('matches an optional field that is simply missing (no extra key in the output)', () => expectFidelity(z3.object({ a: z3.string().optional() }), {}));

  it('selects the plugin arm when its only issue is a non-fatal (dirty) superRefine issue, as zod 3\'s own union does', () => {
    const core = z3.object({ type: z3.literal('nope') }).strict();
    const plugin = z3.object({ type: z3.literal('full'), extra: z3.string() }).strict().superRefine((value, ctx) => {
      if (value.extra === 'bad') ctx.addIssue({ code: z3.ZodIssueCode.custom, message: 'soft problem' });
    });
    const z4Core = z.object({ type: z.literal('nope') }).strict();
    expectUnionFidelity(core, plugin, z4Core, { type: 'full', extra: 'bad' });
  });

  it('falls back to invalid_union when the plugin arm\'s superRefine issue is fatal (aborted), as zod 3\'s own union does', () => {
    const core = z3.object({ type: z3.literal('nope') }).strict();
    const plugin = z3.object({ type: z3.literal('full'), extra: z3.string() }).strict().superRefine((value, ctx) => {
      if (value.extra === 'bad') ctx.addIssue({ code: z3.ZodIssueCode.custom, message: 'hard problem', fatal: true });
    });
    const z4Core = z.object({ type: z.literal('nope') }).strict();
    expectUnionFidelity(core, plugin, z4Core, { type: 'full', extra: 'bad' });
  });

  it('matches success, carrying the schema\'s own transformed/defaulted data, inside a union next to a core arm', () => {
    const core = z3.object({ type: z3.literal('nope') }).strict();
    const plugin = z3.object({ type: z3.literal('full'), extra: z3.string().default('d') }).strict();
    const z4Core = z.object({ type: z.literal('nope') }).strict();
    expectUnionFidelity(core, plugin, z4Core, { type: 'full' });
  });

  it('returns a non-zod-3 schema unchanged, the very same object', () => {
    const schema = z.string();
    expect(adoptSchema(schema)).toBe(schema);
    const notASchemaEither = { parse: () => undefined, safeParse: () => undefined };
    expect(adoptSchema(notASchemaEither)).toBe(notASchemaEither);
  });

  it('throws the same error for a plugin\'s async refine as the real zod 3 schema throws from a synchronous parse', () => {
    const z3Schema = z3.string().refine(async () => true);
    let expected: unknown;
    try {
      z3Schema.safeParse('x');
    } catch (error) {
      expected = error;
    }
    expect(expected).toBeInstanceOf(Error);
    let actual: unknown;
    try {
      checkSchema(adoptSchema(z3Schema as unknown as object) as unknown as z.ZodType<unknown>, 'x');
    } catch (error) {
      actual = error;
    }
    expect(actual).toBeInstanceOf(Error);
    expect((actual as Error).message).toBe((expected as Error).message);
  });
});

describe('inputs that differ from the previous validator (listed in the changelog of 0.2.1)', () => {
  it('reports a number that is neither whole nor within its limits once', () => {
    expect(checkSchema(z.number().int().min(1), 0.5)).toMatchObject({ success: false, issues: [{ message: 'Expected integer, received float' }] });
  });

  it('reports an entry with an invalid name and value for its name only', () => {
    const names = z.record(z.string().regex(/^[a-z]+$/, 'bad name'), z.number());
    expect(checkSchema(names, { 'A B': 'x' })).toMatchObject({ success: false, issues: [{ path: ['A B'], message: 'bad name' }] });
    expect(checkSchema(names, { ab: 'x' })).toMatchObject({ success: false, issues: [{ path: ['ab'], message: 'Expected number, received string' }] });
  });

  it('ignores an entry named __proto__', () => {
    const result = checkSchema(z.record(z.string(), z.number()), JSON.parse('{"__proto__": "x", "a": 1}'));
    expect(result).toEqual({ success: true, data: { a: 1 } });
  });
});

describe('checkFileContent', () => {
  const full = z.object({ type: z.literal('full') }).strict();
  const file = (plan: z.ZodType) => z.object({ plan }).strict();
  const value = (plan: Record<string, unknown>) => ({ plan: { type: 'full', ...plan } });

  it('leaves out what no form knows, and says where it was', () => {
    const form = z.object({ type: z.literal('other'), depth: z.number() }).strict();
    const schema = file(z.union([full, form]));
    expect(checkFileContent(schema, value({ x: 1 }), () => [file(full), file(form)])).toEqual({ success: true, data: value({}), unknown: [{ path: ['plan'], key: 'x' }], known: value({}) });
    expect(checkFileContent(schema, value({ x: 1, depth: 1 }), () => [file(full), file(form)])).toMatchObject({ success: false, misplaced: [{ path: ['plan'], key: 'depth' }] });
  });

  it('asks each kind that a form has inside, and a form of a plugin that is built with zod 3', () => {
    const kinds = z.union([z.object({ type: z.string(), a: z.number() }).strict(), z.object({ type: z.string(), b: z.number() }).strict()]);
    const old = adoptSchema(z3.object({ type: z3.literal('old'), c: z3.number() }).strict()) as z.ZodType;
    // The last one takes anything, and does not say what it knows.
    const forms = () => [file(full), file(kinds), file(old), file(z.looseObject({}))];
    for (const known of ['a', 'b', 'c']) {
      expect(checkFileContent(file(full), value({ x: 1, [known]: 'text' }), forms), known).toMatchObject({ success: false, issues: [{ code: 'unrecognized_keys' }], misplaced: [{ path: ['plan'], key: known }] });
    }
    expect(checkFileContent(file(full), value({ x: 1 }), forms)).toMatchObject({ success: true, unknown: [{ key: 'x' }] });
    // What such a schema itself refuses stays refused.
    expect(checkFileContent(file(old), { plan: { type: 'old', c: 1, x: 1 } })).toMatchObject({ success: false, misplaced: [] });
  });

  it('refuses a key that looks like a guarded one which the object does not have, also next to another mistake', () => {
    const schema = guardKeys(z.object({ plans: z.array(z.object({ on: z.boolean(), guard: z.boolean().optional() }).strict()) }).strict(), [{ path: ['plans', '*'], key: 'guard' }]);
    const misspelled = [{ path: ['plans', 1], key: 'gaurd', meant: 'guard', opposite: false }];
    const plans = (...content: unknown[]) => ({ plans: content });
    expect(checkFileContent(schema, plans({ on: true, gaurd: 1, guard: false }, { on: true, other: 1 }))).toMatchObject({ success: true, unknown: [{ key: 'gaurd' }, { key: 'other' }] });
    expect(checkFileContent(schema, plans({ on: true }, { on: true, gaurd: 1 }))).toMatchObject({ success: false, issues: [{ code: 'unrecognized_keys', keys: ['gaurd'] }], misplaced: [], misspelled });
    expect(checkFileContent(schema, plans({ on: true }, { on: 1, gaurd: 1, other: 1 }))).toMatchObject({ success: false, misplaced: [], misspelled });
  });

  it('refuses a value that is wrong without the unknown key, with the issues that it has as it is', () => {
    const odd = z.unknown().superRefine((content, ctx) => {
      if ('x' in (content as object)) ctx.addIssue({ code: 'unrecognized_keys', keys: ['x'] } as never);
      else ctx.addIssue({ code: 'custom', message: 'It needs x.' });
    });
    expect(checkFileContent(odd, { x: 1 })).toMatchObject({ success: false, issues: [{ code: 'unrecognized_keys', keys: ['x'] }], misplaced: [] });
  });
});
