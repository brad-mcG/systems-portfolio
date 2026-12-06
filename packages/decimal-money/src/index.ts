/**
 * Half-up decimal rounding that corrects the most common IEEE-754 boundary error.
 * It makes a float-based money field less likely to round a cent low. It does not
 * make float money exact (see "The limit" below).
 *
 * The problem
 * -----------
 * A product like `10 * 1.13 * 0.05` is mathematically 0.565, a value that sits
 * exactly on a half-cent boundary and should round UP to 0.57. But in float64 it
 * evaluates to 0.5649999999999999, a hair BELOW the boundary. So the naive
 * `Math.round(n * 100) / 100` sees a sub-boundary value and rounds DOWN to 0.56.
 * The miss is always in the same direction (a cent short, never a cent over), so
 * across a financial document the boundary values that land low each lose a cent
 * and nothing gains one back. Subtotals stop reconciling with the sum of their
 * parts.
 *
 * The fix
 * -------
 * Nudge the scaled value up by one unit-in-the-last-place before rounding:
 * `n * f * (1 + Number.EPSILON)`. `Number.EPSILON` is the gap between 1 and the
 * next float64, so multiplying by `(1 + EPSILON)` moves a true boundary that
 * landed one step low back onto (or just past) the boundary, and it rounds up as
 * intended. The nudge is:
 *   - proportional (scales with magnitude), so it works for large values too, up
 *     to roughly ten trillion at two decimals, where float64 runs out of room
 *     for cents and the nudge itself can move a result by one;
 *   - far smaller than the quantum being rounded to, so a value that is clearly
 *     under the boundary (0.5649) stays under it.
 *
 * Negative values are rounded by magnitude with the sign put back, so -x always
 * rounds to exactly -(round of x). Left to itself `Math.round` sends an exact
 * negative half toward zero (-56.5 becomes -56), which would cancel the nudge for
 * a negative amount whenever the nudged value lands right on the boundary.
 *
 * The limit
 * ---------
 * The nudge is worth about one float step. A value that has picked up more error
 * than that still rounds down: `25 * 4.02 * 1.13` is mathematically 113.565 but
 * evaluates to 113.56499999999997, two steps low, and rounds to 113.56. The
 * tests pin that case and count how often it happens on a grid of products. No
 * function that takes a float and returns a float can close this fully, because
 * the lost digits are gone before it is called. Where a cent must never be
 * wrong, keep money in integer cents (or a decimal type) through the arithmetic
 * and round once from exact values.
 *
 * A related discipline the callers of this util follow: money is always rounded
 * to the cent for display and reconciliation, never to a coarser "clean" figure.
 * Rounding a computed 12,345.67 down to a tidy 12,000 both loses money and, worse,
 * makes a real computed total look like a rough guess.
 */

/** Half-up rounding to `decimals` places, corrected for one step of float64 boundary error. */
export function roundHalfUp(n: number, decimals: number): number {
  const f = 10 ** decimals;
  return (Math.sign(n) * Math.round(Math.abs(n) * f * (1 + Number.EPSILON))) / f;
}

/** Round to cents (2 dp). The workhorse for money fields. */
export const round2 = (n: number): number => roundHalfUp(n, 2);

/** Round to 3 dp. Useful for rates/ratios that feed a later money calculation. */
export const round3 = (n: number): number => roundHalfUp(n, 3);
