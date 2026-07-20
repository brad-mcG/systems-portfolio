# decimal-money

Half-up decimal rounding that is immune to IEEE-754 representation error. One tiny function, but it fixes a bug that silently biases every rounded money field low.

## The floating-point rounding-bias problem

Some decimal values that *should* land exactly on a rounding boundary cannot be represented exactly in float64, and the nearest representable value is a hair **below** the boundary. The textbook example:

```
10 * 1.13 * 0.05   // mathematically 0.565 — should round up to 0.57
                   // in float64 this is 0.5649999999999999
Math.round(0.565 * 100) / 100   // → 0.56   ← rounds DOWN
```

The naive "scale, round, unscale" approach sees a value just under the boundary and rounds down. On its own that's one cent. Across a document with many computed money fields, **every** boundary value drops a cent, so the fields are systematically biased low and a column of them no longer agrees with an independently computed total. In money code, "off by a cent, always in the same direction" is not a rounding artifact you can wave off — it's a reconciliation failure.

## The fix

Nudge the scaled value up by one unit-in-the-last-place before rounding:

```ts
Math.round(n * f * (1 + Number.EPSILON)) / f
```

`Number.EPSILON` is the gap between `1` and the next representable float64. Multiplying the scaled value by `(1 + Number.EPSILON)` lifts a boundary value that landed a hair low back onto (or just past) the line, so it rounds up as intended. The correction is:

- **proportional** — it scales with the magnitude of the value, so it works for large amounts, not just cents;
- **sign-symmetric** — a negative value grows slightly more negative, rounding away from zero at the boundary, mirroring the positive case;
- **far smaller than the quantum** — it is orders of magnitude below a cent, so it never lifts a genuine sub-boundary value (0.5649) up across the line.

## API

```ts
import { round2, round3, roundHalfUp } from '@portfolio/decimal-money';

round2(10 * 1.13 * 0.05); // 0.57  (naive: 0.56)
round2(-0.565);           // -0.57
round3(0.6665);           // 0.667
roundHalfUp(1.2345, 3);   // 1.235
```

`round2` (cents) is the workhorse for money; `round3` suits rates that feed a later money calculation; `roundHalfUp(n, decimals)` is the general form both delegate to.

A companion discipline for callers: money is always rounded to the cent for display and reconciliation, never to a coarser "clean" figure — rounding a real 12,345.67 down to a tidy 12,000 both loses money and makes a computed total read like a rough guess.

## Tests

`test/round.test.ts` pins the exact bug (naive `0.565 → 0.56`, corrected `→ 0.57`), the boundary products from the description, sign symmetry, large magnitudes, the no-over-round guarantee, and the column-level bias (three boundary lines come out three cents short under the naive round).
