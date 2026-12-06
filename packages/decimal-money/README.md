# decimal-money

Half-up decimal rounding that corrects the most common IEEE-754 boundary error. One tiny function. It makes a money field held in a float less likely to round a cent low. It does not make float money exact, and the section on limits below says where it stops.

## The floating-point rounding-bias problem

Some decimal values that *should* land exactly on a rounding boundary cannot be represented exactly in float64, and the nearest representable value is a hair **below** the boundary. The textbook example:

```
10 * 1.13 * 0.05                // mathematically 0.565, should round up to 0.57
                                // in float64 this is 0.5649999999999999
Math.round(0.565 * 100) / 100   // 0.56, rounded DOWN
```

The plain "scale, round, unscale" approach sees a value just under the boundary and rounds down. On its own that is one cent. The trouble is the direction: a miss is always a cent short and never a cent over, so across a document with many computed money fields the misses add up, and a column no longer agrees with an independently computed total. In money code, "off by a cent, always in the same direction" is a reconciliation failure.

Not every boundary value is hit. On the grid of products in the test suite (quantity times unit price times tax, 8,376 of which land exactly on a half cent), the plain round is a cent low 726 times, about 1 in 12.

## The fix

Nudge the scaled value up by one unit-in-the-last-place before rounding:

```ts
Math.round(n * f * (1 + Number.EPSILON)) / f
```

`Number.EPSILON` is the gap between `1` and the next representable float64. Multiplying the scaled value by `(1 + Number.EPSILON)` lifts a boundary value that landed one step low back onto (or just past) the line, so it rounds up as intended. The correction is:

- **proportional**: it scales with the magnitude of the value, so it works for large amounts as well as cents. There is a ceiling: past roughly ten trillion at two decimals a float64 runs out of room for cents, and the nudge itself can move a result by one;
- **far smaller than the quantum**: it is orders of magnitude below a cent, so a value that is clearly under the boundary (0.5649) stays under it.

On the same grid, the nudge brings the 726 misses down to 7.

Negative amounts are rounded by magnitude and the sign is put back, so `-x` always rounds to exactly minus the round of `x`. That step matters: `Math.round` on its own sends an exact negative half toward zero (`-56.5` becomes `-56`), which cancels the nudge whenever a negative value lands right on the boundary. An earlier version of this function passed the negative value straight to `Math.round` and got 366 of the grid's 8,376 values wrong on the negative side only.

## The limit

Seven is not zero. The nudge is worth about one float step, and a value that has picked up more error than that still rounds down:

```ts
25 * 4.02 * 1.13          // mathematically 113.565, should round to 113.57
                          // in float64 this is 113.56499999999997, two steps low
round2(25 * 4.02 * 1.13)  // 113.56, a cent low
```

The test suite pins this case and the counts above, so the limit is on record and a change to the function has to move the numbers on purpose.

No function that takes a float and returns a float can close the gap fully, because the digits it would need are lost before it is called. If a cent must never be wrong, do not let money sit in a float between steps: keep integer cents (or use a decimal type) through the arithmetic and round once, from exact values. This function is for code that already holds money as floats and wants far fewer low cents.

## API

```ts
import { round2, round3, roundHalfUp } from '@portfolio/decimal-money';

round2(10 * 1.13 * 0.05); // 0.57  (plain round: 0.56)
round2(-0.565);           // -0.57
round3(0.6665);           // 0.667
roundHalfUp(1.2345, 3);   // 1.235
```

`round2` (cents) is the workhorse for money. `round3` suits rates that feed a later money calculation. `roundHalfUp(n, decimals)` is the general form both delegate to.

A companion discipline for callers: money is always rounded to the cent for display and reconciliation, never to a coarser "clean" figure. Rounding a real 12,345.67 down to a tidy 12,000 both loses money and makes a computed total read like a rough guess.

## Tests

`test/round.test.ts` pins the bug itself (plain round gives 0.56 for 0.565, this gives 0.57), the boundary products from the description, sign symmetry, large magnitudes, a value just under the boundary staying under it, and the column-level bias (three boundary lines come out three cents short under the plain round). Two tests cover the limit: the `25 * 4.02 * 1.13` case, and the grid count of 726 misses for the plain round against 7 for this one. Two more cover negative amounts: one boundary that used to round toward zero, and the whole grid negated.
