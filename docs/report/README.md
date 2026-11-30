# Final report (IEEE conference format, #78)

Due on Canvas **Sun Nov 30, 11:59 pm**, as one PDF with all four names.

| Section | Owner | Source |
|---|---|---|
| I. Introduction, problem statement | (unassigned) | |
| II. Related work / background | (unassigned) | |
| **III. System architecture** | Thanzeel | [`architecture-integration.md`](architecture-integration.md), Fig. 1 in `figures/` |
| **IV. Integration** (I1–I4, X5, drills) | Thanzeel | same file |
| V. Implementation, one subsection per slice | each owner | booking path (gateway, booking, inventory): Juilee, [`implementation-booking-path.md`](implementation-booking-path.md) |
| VI. Evaluation (U8 load test, U7 checks, drills D1–D4) | Ushasri + drill owners | `docs/U8-LOAD-TEST-RESULTS.md`, `drills/*/README.md`; D4 paragraph ready to paste at the end of `implementation-booking-path.md` |
| VII. Challenges, limitations, future work | all | |

## Files

- `architecture-integration.md`: sections III and IV, written to paste into the Word template.
- `architecture-integration.tex`: the same text in LaTeX for the Overleaf **IEEE Conference Template** (`IEEEtran`).
  Add `\usepackage{graphicx,booktabs,url}` to the preamble, copy `figures/architecture.pdf` into the project, then
  `\input{architecture-integration}`. Move its `\bibitem`s (`r1`..`r9`) into the report's one bibliography.
  Not compiled here (no TeX in our sandbox); compile it once in Overleaf.
- `implementation-booking-path.md` / `.tex`: Juilee's subsection of section V (gateway, booking, inventory) with
  Table "Hold states", plus the D4 paragraph for the evaluation. In LaTeX, `\input{implementation-booking-path}`
  inside section V and move its `\bibitem`s (`j1`..`j3`) into the one bibliography after `r9`. Not compiled here.
- `figures/architecture.svg`: the source of Fig. 1. `.pdf` (for LaTeX) and `.png` (for Word) are rendered from it
  with `node docs/report/render-figures.mjs` (needs Playwright with Chromium installed).
