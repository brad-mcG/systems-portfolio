# design-tokens

The design system as a single CSS custom-property file. Components reference the variables and never hard-code a hex value or a raw duration. Centralizing the primitives is what keeps a UI feeling like one system as it grows, and it makes light/dark theming and reduced-motion support a property of the tokens, so no component has to handle them on its own.

## Color: semantic roles, one meaning per color

Colors are named by **role**: `--accent`, `--warn`, `--ok`, `--danger`, three surface tiers, three ink tiers. Two disciplines make the palette trustworthy:

- **One meaning per color.** `--accent` is for actions and emphasis and nothing else, never decoration. `--warn` is the single "needs attention" signal. When a color means exactly one thing, a user learns it once and reads the interface faster. When it means three things, it means nothing.
- **Contrast is built in.** All three ink tiers, including the low-emphasis `--ink-faint`, clear WCAG AA (at least 4.5:1) on `--bg` and `--bg-raised` in both themes. On the third surface, `--bg-inset`, `--ink` and `--ink-dim` still clear it and `--ink-faint` falls just short (about 4.4:1 dark, 4.2:1 light), so faint text does not belong on an inset surface. In light mode `--warn` is darkened so that it still clears AA on the lighter surfaces: the role is kept and the exact hex is adjusted.

Theming is a data attribute: the dark palette is the `:root` default, and `[data-theme='light']` overrides the same role variables. Nothing downstream changes.

## Motion: a duration + easing scale

Six motion tokens form a scale where **duration rises with the scope of the change**: `--motion-instant` for press feedback, up through `--motion-screen` for full-screen transitions, with `--motion-settle` reserved for milestone moments. Two rules are baked in: no easing overshoots (every curve stays between its start and end values, so nothing bounces), and the primary confirm action never animates, so the most important interaction is always immediate.

`prefers-reduced-motion: reduce` collapses the whole scale to near-instant linear fades in one place, so honoring the OS setting is automatic for every component that uses the tokens.

## Typography and numerics

A readable floor (16px base, generous touch targets) over a data-dense layout, and a `.money` utility that turns on `tabular-nums` so digits align column-to-column and right-aligns them for scanning. It is the small detail that makes columns of figures legible. A `.muted` utility renders the low-emphasis "pending" register that clears to full ink on a human action.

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

## Tests

None. This package is one CSS file. The contrast figures above were computed from the hex values with the WCAG relative-luminance formula. Nothing checks them automatically, so re-compute them if a color changes.
