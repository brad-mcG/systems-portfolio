import { describe, it, expect } from 'vitest';
import { roundHalfUp, round2, round3 } from '../src/index';

describe('round2 — half-up, immune to float64 boundary bias', () => {
  it('the exact bug: naive rounds a true .xx5 boundary DOWN, this rounds it UP', () => {
    // 0.565 is 0.5649999999999999 in float64.
    expect(Math.round(0.565 * 100) / 100).toBe(0.56); // the naive bug
    expect(round2(0.565)).toBe(0.57); // corrected
  });

  it('10 * 1.13 * 0.05 (= 0.565) rounds to 0.57', () => {
    expect(round2(10 * 1.13 * 0.05)).toBe(0.57);
  });

  it('1.05 * 50 * 0.09 (= 4.725) rounds to 4.73', () => {
    expect(round2(1.05 * 50 * 0.09)).toBe(4.73);
  });

  it('does not lift a genuine sub-boundary value across the line', () => {
    expect(round2(0.5649)).toBe(0.56);
  });

  it('is sign-symmetric at the boundary (rounds away from zero)', () => {
    expect(round2(-0.565)).toBe(-0.57);
  });

  it('holds at large magnitudes', () => {
    expect(round2(12345.675)).toBe(12345.68);
  });

  it('leaves already-round values alone', () => {
    expect(round2(1000)).toBe(1000);
    expect(round2(0)).toBe(0);
  });
});

describe('round3 and roundHalfUp', () => {
  it('round3 keeps three places', () => {
    expect(round3(0.6665)).toBe(0.667);
  });

  it('roundHalfUp respects the requested precision', () => {
    expect(roundHalfUp(1.2345, 3)).toBe(1.235);
    expect(roundHalfUp(1.5, 0)).toBe(2);
  });

  it('the whole point: the naive round biases a column of boundary values low', () => {
    // Three lines that each individually land on a half-cent boundary. Each naive
    // round drops a cent, so the column comes out three cents short.
    const lines = [0.565, 0.565, 0.565];
    const naiveTotal = round2(lines.map((n) => Math.round(n * 100) / 100).reduce((a, b) => a + b, 0));
    const correctTotal = round2(lines.map(round2).reduce((a, b) => a + b, 0));
    expect(naiveTotal).toBe(1.68); // 0.56 * 3 — a cent low on every line
    expect(correctTotal).toBe(1.71); // 0.57 * 3
    expect(correctTotal - naiveTotal).toBeCloseTo(0.03, 10);
  });
});
