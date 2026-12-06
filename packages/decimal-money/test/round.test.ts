import { describe, it, expect } from 'vitest';
import { roundHalfUp, round2, round3 } from '../src/index';

describe('round2: half-up, corrected for one step of float64 boundary error', () => {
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
    expect(naiveTotal).toBe(1.68); // 0.56 * 3, a cent low on every line
    expect(correctTotal).toBe(1.71); // 0.57 * 3
    expect(correctTotal - naiveTotal).toBeCloseTo(0.03, 10);
  });
});

describe('the limit: less likely to round low, not never', () => {
  it('KNOWN LIMIT: a value two float steps under the boundary still rounds down', () => {
    // 25 * 4.02 * 1.13 is exactly 113.565 on paper, so half-up gives 113.57.
    // In float64 the product is 113.56499999999997, two steps low, and the nudge
    // is only worth about one step.
    expect(25 * 4.02 * 1.13).toBe(113.56499999999997);
    expect(round2(25 * 4.02 * 1.13)).toBe(113.56); // the exact answer is 113.57
  });

  it('measured: on a grid of exact half-cent products it fixes most naive misses, but not all', () => {
    // quantity x unit price x (1 + tax rate). The expected value is worked out in
    // integers, so no float is involved in deciding what "right" is.
    let boundaries = 0;
    let naiveWrong = 0;
    let nudgedWrong = 0;
    for (let qty = 1; qty <= 200; qty++) {
      for (let priceCents = 1; priceCents <= 999; priceCents += 7) {
        for (const taxPct of [105, 106, 107, 108, 109, 110, 113]) {
          const exact = qty * priceCents * taxPct; // in 1/10,000ths of a dollar
          if (exact % 100 !== 50) continue; // keep only exact half-cent boundaries
          boundaries++;
          const want = (Math.floor(exact / 100) + 1) / 100; // half-up, from integers
          const value = qty * (priceCents / 100) * (taxPct / 100);
          if (Math.round(value * 100) / 100 !== want) naiveWrong++;
          if (round2(value) !== want) nudgedWrong++;
        }
      }
    }
    expect(boundaries).toBe(8376);
    expect(naiveWrong).toBe(726); // the plain round is a cent low about 1 time in 12
    expect(nudgedWrong).toBe(7); // the nudge leaves about 1 in 1,200
  });
});

describe('negative amounts', () => {
  it('rounds a negative boundary away from zero, like its positive twin', () => {
    // 2 * 2.25 * 1.13 is exactly 5.085. The positive side gives 5.09. Before the
    // magnitude was rounded separately from the sign, the negative side gave
    // -5.08: the nudge landed exactly on -508.5 and Math.round sent it toward zero.
    expect(round2(2 * 2.25 * 1.13)).toBe(5.09);
    expect(round2(-(2 * 2.25 * 1.13))).toBe(-5.09);
  });

  it('is sign-symmetric over the whole grid: -x always rounds to minus the round of x', () => {
    let checked = 0;
    let asymmetric = 0;
    for (let qty = 1; qty <= 200; qty++) {
      for (let priceCents = 1; priceCents <= 999; priceCents += 7) {
        for (const taxPct of [105, 106, 107, 108, 109, 110, 113]) {
          if ((qty * priceCents * taxPct) % 100 !== 50) continue;
          checked++;
          const value = qty * (priceCents / 100) * (taxPct / 100);
          if (round2(-value) !== -round2(value)) asymmetric++;
        }
      }
    }
    expect(checked).toBe(8376);
    expect(asymmetric).toBe(0); // it was 366 when Math.round saw the negative value directly
  });
});
