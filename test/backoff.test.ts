import { describe, expect, it } from 'vitest';
import { backoffLimitMs, DEFAULT_BACKOFF, retryDelayMs } from '../src/jobs/backoff.js';

// Unit tests: pure math, no database.

describe('backoffLimitMs: the upper limit doubles each try, up to the cap', () => {
  it('1 s, 2 s, 4 s, 8 s, 16 s, 32 s, then stays at 60 s', () => {
    const limits = [1, 2, 3, 4, 5, 6, 7, 8].map((attempt) => backoffLimitMs(attempt));
    expect(limits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
  });

  it('uses the base and cap it is given', () => {
    expect(backoffLimitMs(1, { baseMs: 100, capMs: 500 })).toBe(100);
    expect(backoffLimitMs(3, { baseMs: 100, capMs: 500 })).toBe(400);
    expect(backoffLimitMs(4, { baseMs: 100, capMs: 500 })).toBe(500);
  });

  it('a huge try number still gives the cap (no overflow to Infinity or NaN)', () => {
    expect(backoffLimitMs(5_000)).toBe(DEFAULT_BACKOFF.capMs);
  });

  it('rejects try numbers below 1 or not whole', () => {
    expect(() => backoffLimitMs(0)).toThrow(/≥ 1/);
    expect(() => backoffLimitMs(1.5)).toThrow(/whole number/);
  });
});

describe('retryDelayMs: full jitter = a random wait from 0 up to the limit', () => {
  it('scales the limit by the random number', () => {
    expect(retryDelayMs(3, DEFAULT_BACKOFF, () => 0)).toBe(0);
    expect(retryDelayMs(3, DEFAULT_BACKOFF, () => 0.5)).toBe(2_000);
    expect(retryDelayMs(3, DEFAULT_BACKOFF, () => 0.999_999)).toBe(3_999); // never reaches the limit itself
  });

  it('with real randomness: always within [0, limit), and spread across the whole range', () => {
    const delays = Array.from({ length: 2_000 }, () => retryDelayMs(3)); // limit 4 s
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...delays)).toBeLessThan(4_000);

    // Spread: every quarter of the range gets a fair share (about 500 each).
    // This is what stops a thundering herd: retries don't bunch up at one instant.
    const quarters = [0, 0, 0, 0];
    for (const d of delays) quarters[Math.floor(d / 1_000)]!++;
    for (const count of quarters) expect(count).toBeGreaterThan(350);
  });
});
