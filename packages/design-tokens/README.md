# design-tokens

The design system as a single CSS custom-property file. Components reference the variables; they never hard-code a hex value or a raw duration. Centralizing the primitives is what keeps a UI feeling like one system as it grows, and what makes light/dark theming and reduced-motion support a property of the tokens rather than a per-component chore.

## Color: semantic roles, one meaning per color

Colors are named by **role**, not by hue — `--accent`, `--warn`, `--ok`, `--danger`, three surface tiers, three ink tiers. Two disciplines make the palette trustworthy:

- **One meaning per color.** `--accent` is for actions and emphasis and nothing else — never decoration. `--warn` is the single "needs attention" signal. When a color means exactly one thing, a user learns it once and reads the interface faster; when it means three things, it means nothing.
- **Contrast is built in.** All three ink tiers, including the low-emphasis `--ink-faint`, clear WCAG AA (≥ 4.5:1) on the surfaces they sit on, in both themes. In light mode `--warn` is darkened specifically so it still clears AA on the lighter surfaces — the role is preserved, the exact hex is adjusted to keep the contrast guarantee.

Theming is a data attribute: the dark palette is the `:root` default, and `[data-theme='light']` overrides the same role variables. Nothing downstream changes.

## Motion: a duration + easing scale

Six motion tokens form a scale where **duration rises with the scope of the change** — `--motion-instant` for press feedback, up through `--motion-screen` for full-screen transitions, with `--motion-settle` reserved for milestone moments. Two rules are baked in: no easing overshoots (everything is ease-out or ease-in-out — no bounce), and the primary confirm action never animates, so the most important interaction is always immediate.

`prefers-reduced-motion: reduce` collapses the whole scale to near-instant linear fades in one place, so honoring the OS setting is automatic for every component that uses the tokens.

## Typography and numerics

A readable floor (16px base, generous touch targets) over a data-dense layout, and a `.money` utility that turns on `tabular-nums` so digits align column-to-column and right-aligns them for scanning — the small detail that makes columns of figures legible. A `.muted` utility renders the low-emphasis "pending" register that clears to full ink on a human action.

## Usage

```css
@import '@portfolio/design-tokens/tokens.css';

.button-primary {
  background: var(--accent);
  color: var(--accent-ink);
  border-radius: var(--radius);
  transition: background var(--motion-instant);
}
```
