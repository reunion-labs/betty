import { afterEach, describe, expect, it } from 'vitest';
import { EXTERNAL_TIMEOUT_SCALE_VARIABLE, externalTimeout, externalTimeoutScale } from './external-timeout.js';
import * as published from './index.js';

const original = process.env[EXTERNAL_TIMEOUT_SCALE_VARIABLE];
afterEach(() => {
  if (original === undefined) {
    delete process.env[EXTERNAL_TIMEOUT_SCALE_VARIABLE];
  } else {
    process.env[EXTERNAL_TIMEOUT_SCALE_VARIABLE] = original;
  }
});

describe('external process time budgets', () => {
  it('keeps the written budget when the variable is unset or empty', () => {
    expect(externalTimeoutScale({})).toBe(1);
    expect(externalTimeoutScale({ [EXTERNAL_TIMEOUT_SCALE_VARIABLE]: '' })).toBe(1);
    expect(externalTimeoutScale({ [EXTERNAL_TIMEOUT_SCALE_VARIABLE]: '  ' })).toBe(1);
    expect(externalTimeout(60_000, {})).toBe(60_000);
  });

  it('multiplies the budget by the variable, rounding up', () => {
    expect(externalTimeoutScale({ [EXTERNAL_TIMEOUT_SCALE_VARIABLE]: '4' })).toBe(4);
    expect(externalTimeoutScale({ [EXTERNAL_TIMEOUT_SCALE_VARIABLE]: ' 1.5 ' })).toBe(1.5);
    expect(externalTimeout(60_000, { [EXTERNAL_TIMEOUT_SCALE_VARIABLE]: '4' })).toBe(240_000);
    expect(externalTimeout(5000, { [EXTERNAL_TIMEOUT_SCALE_VARIABLE]: '1.2345' })).toBe(6173);
  });

  it('rejects a value that is not a finite number of at least 1', () => {
    for (const value of ['abc', '0', '0.5', '-2', 'Infinity', 'NaN']) {
      expect(() => externalTimeoutScale({ [EXTERNAL_TIMEOUT_SCALE_VARIABLE]: value }), value).toThrowError(
        `${EXTERNAL_TIMEOUT_SCALE_VARIABLE} must be a number of at least 1 (got "${value}")`
      );
    }
  });

  it('reads the process environment by default', () => {
    process.env[EXTERNAL_TIMEOUT_SCALE_VARIABLE] = '3';
    expect(externalTimeoutScale()).toBe(3);
    expect(externalTimeout(1000)).toBe(3000);
    delete process.env[EXTERNAL_TIMEOUT_SCALE_VARIABLE];
    expect(externalTimeout(1000)).toBe(1000);
  });

  it('is part of the published test helpers', () => {
    expect(published.externalTimeout).toBe(externalTimeout);
    expect(published.externalTimeoutScale).toBe(externalTimeoutScale);
    expect(published.EXTERNAL_TIMEOUT_SCALE_VARIABLE).toBe(EXTERNAL_TIMEOUT_SCALE_VARIABLE);
  });
});
