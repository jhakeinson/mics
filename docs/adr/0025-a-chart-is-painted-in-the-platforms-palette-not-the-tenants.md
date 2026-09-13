# A chart is painted in the platform's palette, not the tenant's

Phase 3 shipped the token contract (§17.2, §64.1) with `--chart-1` through
`--chart-5` and the `--sidebar-*` family deliberately outside it: declared in
`:root` and exposed to Tailwind through `@theme inline` in
`src/app/globals.css`, never named in `DESIGN_TOKEN_NAMES`, never emitted for a
tenant. The exclusion cost nothing then, because MICS drew no charts and had no
sidebar. Phase 9 draws the first chart, so it stops being theoretical: a
municipal administrator who sets their municipality's three colours and then
opens a dashboard whose bars are in the platform's blue will read that as a bug
unless somebody wrote down that it is a decision.

**It is a decision. `--chart-*` are platform tokens.** They stay out of
`DESIGN_TOKEN_NAMES`, out of `brandingTokenDeclarations`, and out of the style
attribute `tenantThemeStyle` puts on the layout root. A chart on a branded
tenant is painted in exactly the same five colours as a chart on an unbranded
one.

## The two problems are not the same problem

Everything the emitter does today is a contrast problem. §17.2's foreground
pairing, `readableForeground`, `WCAG_AA_CONTRAST`, the refusal that turns a
mid-grey accent into `{ field: "accentColor", message: … readable … }` — all of
it answers one question, asked once per token: *can text be read on this
surface?* The answer is a search over two candidate foregrounds and a
contrast ratio, and a colour that fails is refused rather than emitted, so a
municipality cannot publish a page its own staff cannot read.

A categorical series palette answers a different question: *can the reader tell
series 3 from series 4?* That is discriminability between neighbours, and it is
not implied by, derivable from, or even correlated with contrast against a
background. Five colours can each clear 4.5:1 against `--background` and still
be five shades of the same blue — a chart that passes every check the emitter
knows how to make and conveys nothing. The platform's five are chosen for that
property directly, by hand, spread across hue rather than lightness
(`globals.css`, `:root`).

So extending the contract is not "add five more names to the list". It is:
derive a five-series ramp from three stored colours; keep each series
distinguishable from the one beside it *and* from the other four; and put all
five through the AA refusal against every surface a chart sits on, since a
series colour also carries its own label. Three inputs do not contain five
independent answers, so the derivation has to invent two of them — and the
refusal then has five more ways to reject a palette an administrator has already
seen accepted in the preview.

None of that is free, and none of it is what an administrator is asking for. The
request behind §17.2 and §18 is "our staff should experience this as our
system": the seal, the name, the notices, the buttons and links in the
municipality's colours. It is not "our analytics should be monochrome in our
primary".

## What was rejected

**Mapping the three stored colours onto `--chart-1..3` and leaving 4 and 5 on
the platform theme.** The cheapest version, and the worst outcome: a chart with
mixed provenance, where the first three series move with the branding row and
the last two do not. A municipality that picked a teal accent would get a
four-series chart whose fourth bar is the platform's amber for no reason the
administrator can see, and adding a fifth category would silently change which
colours are theirs.

**Deriving the ramp by rotating hue from the primary.** It produces five
distinguishable colours, which is the easy half. It does not produce five
colours that survive the AA refusal, and the failure mode is the bad one: the
refusal would fire on a *derived* colour, so the editor would have to explain
that the accent colour the administrator typed is fine but the third chart
series it implies is not. A refusal an administrator cannot act on is worse than
no refusal.

**Emitting `--chart-*` unvalidated, as a best effort.** §17.2's third
requirement is validated injection only, and a token that reaches a style
declaration without passing the same validation as its neighbours is the exact
hole that rule exists to close. There is no "best effort" tier in this emitter
and there should not be one.

**Widening `DESIGN_TOKEN_NAMES` "for later".** A name in that list is a promise
the emitter has to keep, and every test in
`tests/unit/branding-token-declarations.test.ts`,
`tests/unit/branding-theme.test.ts` and `tests/unit/design-tokens.test.ts`
enforces it: declare every token in the contract and nothing else. A name added
ahead of an emitter is not a placeholder, it is a failing suite.

## What reversing this would require

A later phase is free to reopen it. It starts from the problem, not from the
preference, and the problem is all of the following at once:

- **A five-series ramp derived from the three stored colours**, deterministic
  and stable — the same branding row produces the same five colours on every
  render, as `brandingTokenDeclarations` already guarantees for the eight pairs.
- **Each series distinguishable from its neighbours**, with the threshold
  written down and tested rather than eyeballed. Neighbouring in the legend and
  neighbouring in the chart are both cases; a stacked bar puts series 2 against
  series 3 with no gap between them.
- **Every one of the five passing the AA refusal against the surface it sits
  on**, through `readableForeground` and `WCAG_AA_CONTRAST` like every other
  emitted colour — including its own label, if the label sits on the series
  rather than beside it.
- **A refusal an administrator can act on.** Whatever the derivation cannot
  satisfy has to be reported against a field they typed, in the branding editor,
  before save — not as a chart that renders wrong.

Meet those four and this decision should be reversed. Meet three of them and it
should not.

## `--sidebar-*` is excluded for a different reason

The two families are excluded by the same line of code and not by the same
argument, and conflating them would make a later phase think this ADR has
decided something it has not.

A sidebar is surfaces and foregrounds — `--sidebar`, `--sidebar-foreground`,
`--sidebar-primary` and its foreground, `--sidebar-accent` and its foreground,
`--sidebar-border`, `--sidebar-ring`. That is exactly the shape
`DESIGN_TOKEN_PAIRS` and `DESIGN_TOKEN_LINES` already describe, and exactly the
problem `readableForeground` already solves. Its exclusion is **provisional**:
MICS has no navigation shell yet (#45 is unscheduled), and the tokens are out of
the contract only because nothing renders them. The phase that builds the shell
may add them to `DESIGN_TOKEN_PAIRS` and `DESIGN_TOKEN_LINES` and to the
emitter, and it does not need to reopen this ADR to do it — a sidebar in the
municipality's colours is squarely what §18 asks for.

The `--chart-*` exclusion is **settled**, for the reasons above.

## Consequences

**A branded tenant's chart is the platform's five colours**, and that is the
answer to give when it is reported as a bug. `src/modules/branding/tokens.ts`
cites this ADR at the exclusion rather than restating it, so the next reader of
that list finds the argument instead of re-deriving it.

**The emitted contract is unchanged by this decision**, which is the point:
nothing shipped, and the tests that pin the contract are the proof.
`tests/unit/branding-token-declarations.test.ts` names both families as absent
from a tenant's emitted set explicitly, and it names them with the asymmetry
above. The five `--chart-*` assertions are a lock: they fail if the family is
added to `DESIGN_TOKEN_NAMES` at all, with or without an emitter behind it, and
a phase that means to reverse this decision expects to argue with them. The
`--sidebar-*` assertion is a statement of today's emitted set and nothing more;
the navigation-shell phase rewrites it alongside the emitter, and that is not a
finding.

**The branding editor's preview does not claim otherwise.** It previously told
the administrator that "every surface a staff member reads is painted from these
three colours", which was a promise the emitter does not keep. It now says what
is painted and names the exception, because the cheapest place to answer "why is
my chart blue" is before the question is asked (stories 6, 7).

**The chart component this phase is about to build takes no palette.** There is
none in this branch yet — #115 and #116 draw the first charts, and this decision
lands ahead of them deliberately, so that they are built against a settled
answer rather than discovering the question. What it buys them: a chart reads
`--chart-1..5` and nothing tenant-scoped, so it needs no branding lookup, no
colour props and no test against a branded tenant, and a chart rendered inside
the branding preview would look exactly like a chart rendered anywhere else.
Nothing here enforces that — it is a consequence to build to, and the phase that
builds it owns pinning it.
