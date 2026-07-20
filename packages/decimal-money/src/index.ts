/**
 * Half-up decimal rounding that is immune to IEEE-754 representation error.
 *
 * The problem
 * -----------
 * A product like `10 * 1.13 * 0.05` is mathematically 0.565 — a value that sits
 * exactly on a half-cent boundary and should round UP to 0.57. But in float64 it
 * evaluates to 0.5649999999999999, a hair BELOW the boundary. So the naive
 * `Math.round(n * 100) / 100` sees a sub-boundary value and rounds DOWN to 0.56.
 * Do that on every line of a financial document and every rounded field is biased
 * low by a cent — subtotals stop reconciling with the sum of their parts.
 *
 * The fix
 * -------
 * Nudge the scaled value up by one unit-in-the-last-place before rounding:
 * `n * f * (1 + Number.EPSILON)`. `Number.EPSILON` is the gap between 1 and the
 * next float64, so multiplying by `(1 + EPSILON)` moves a true boundary that
 * landed a hair low back onto (or just past) the boundary, and it rounds up as
 * intended. The nudge is:
 *   - proportional (scales with magnitude), so it works for large values too;
 *   - sign-symmetric (a negative grows slightly more negative, rounding away from
 *     zero at the boundary, matching the positive case in magnitude);
 *   - far smaller than the quantum being rounded to, so it never lifts a genuine
 *     sub-boundary value (0.5649) up across the line.
 *
 * A related discipline the callers of this util follow: money is always rounded
 * to the cent for display and reconciliation — never to a coarser "clean" figure.
 * Rounding a computed 12,345.67 down to a tidy 12,000 both loses money and, worse,
 * makes a real computed total look like a rough guess.
 */

/** Half-up rounding to `decimals` places, corrected for float64 boundary bias. */
export function roundHalfUp(n: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(n * f * (1 + Number.EPSILON)) / f;
}

/** Round to cents (2 dp). The workhorse for money fields. */
export const round2 = (n: number): number => roundHalfUp(n, 2);

/** Round to 3 dp. Useful for rates/ratios that feed a later money calculation. */
export const round3 = (n: number): number => roundHalfUp(n, 3);
