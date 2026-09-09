# A branding foreground pairs against the theme's ink, not pure black and white

§17.2 and CODING_STANDARDS 6.3 require that a municipality cannot publish a
colour that will not carry readable text, and Phase 3's story 7 states the rule
as "neither black nor white clears WCAG AA against it". Taken literally that
rule can never fire. Contrast against pure black is `(L + 0.05) / 0.05` and
against pure white is `1.05 / (L + 0.05)`; the better of the two is weakest
where they meet, at `L + 0.05 = √0.0525`, which is a ratio of **4.58**. Every
opaque colour therefore clears 4.5:1 against black or white by construction, so
a validator written to the letter of the criterion would accept every palette
an administrator could type, and story 7's unreadable system would be
publishable.

The two candidates are the theme's own neutrals instead: `oklch(0.985 0 0)` and
`oklch(0.21 0 0)`, whose relative luminances are 0.9557 and 0.0093. These are
the colours this interface actually sets text in — pure black on a
municipality's primary appears nowhere in the design system, so measuring
against it would be measuring a rendering that never happens. Against them the
rule bites: on the greyscale ramp alone the band from `#747474` to `#808080` is
refused, bottoming out at 4.13. Nothing is stored for a foreground (§19 fixes
the branding row at three colours); it is derived from the surface's relative
luminance every time tokens are emitted, so a palette edit cannot leave a stale
pairing behind.

This is deliberately narrower than the criterion's wording, and the narrowing
is the point — but it means MICS refuses colours that a contrast checker set to
black-and-white would pass, `#7a7a7a` among them. The refusal message has to
explain itself, or an administrator will believe the system is wrong and be
holding evidence that it is. Unlike a duplicate resident, which is warned and
never blocked (ADR-0006) because a constraint there would make an honest record
unregistrable, there is no honest palette this blocks: the colours it rejects
are the ones no text this application renders can sit on.

The consequence to remember is the coupling. The validator's verdict now
depends on two values from the platform theme, so changing the ink in
`globals.css` silently changes which palettes are publishable. Both constants
live in `src/modules/branding/colour.ts` — the one module the colour-literal
guard exempts, precisely because it is where every spelled-out colour belongs —
and `tests/unit/branding-colour.test.ts` reads `--foreground` and
`--primary-foreground` out of `globals.css` and asserts the constants match,
so the two cannot drift. The same maximum-contrast pairing is wrong for
`--muted-foreground`, which wants a secondary-text step rather than the
strongest legible one; that is #46, not a reason to weaken this rule where
fills are concerned.
