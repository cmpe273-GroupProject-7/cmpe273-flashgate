# Final report (IEEE conference format, #78)

Due on Canvas **Sun Nov 30, 11:59 pm**, as one PDF with all four names.

| Section | Owner | Source |
|---|---|---|
| Abstract, keywords, I. Introduction | everyone (draft: Juilee) | [`introduction.md`](introduction.md) |
| II. Related work | everyone (draft: Juilee) | [`related-work.md`](related-work.md) |
| **III. System architecture** | Thanzeel | [`architecture-integration.md`](architecture-integration.md), Fig. 1 in `figures/` |
| **IV. Integration** (I1–I4, X5, drills) | Thanzeel | same file |
| V. Implementation, one subsection per slice | each owner | A. waiting room and admission: Thanzeel, [`implementation-waiting-room.md`](implementation-waiting-room.md). B. booking path (gateway, booking, inventory) and drill D4: Juilee, [`implementation-booking-path.md`](implementation-booking-path.md). C. events, outbox and saga: Sukruti, [`implementation-events-saga.md`](implementation-events-saga.md). D. read side and frontend: Ushasri, [`implementation-read-side.md`](implementation-read-side.md) |
| **VI. Evaluation** (U8 load test, U7 checks, drills D1–D4) | Ushasri | [`evaluation.md`](evaluation.md), Fig. 2 in `figures/`; numbers from `docs/U8-LOAD-TEST-RESULTS.md` and `drills/*/README.md` |
| VII. Challenges, limitations, future work | everyone (draft: Juilee) | [`challenges-future-work.md`](challenges-future-work.md) |

## Building the PDF

`report.tex` is the one file to compile. It has the title and the four authors, `\input`s every section in order,
and ends with the single reference list.

1. Zip this folder (`docs/report`), then in Overleaf choose **New Project > Upload Project** and upload the zip.
2. Set the main document to `report.tex` (Menu > Main document) and compile. Overleaf has `IEEEtran`.
3. Download the PDF and submit it on Canvas.

Locally, with a TeX distribution that includes IEEEtran: `latexmk -pdf report.tex` in this folder. On Debian/Ubuntu,
`apt-get install texlive-latex-extra texlive-publishers texlive-fonts-recommended latexmk` is enough (checked Dec 7:
14 pages, no errors).

Each section file keeps its own `thebibliography` so it can be written and reviewed on its own; `report.tex` drops
those lists and prints one merged list, numbered in order of first citation as IEEE style requires. No TeX is needed
to check it:

```bash
node docs/report/check-refs.mjs          # inputs and figures exist, every \cite resolves, order and text match
node docs/report/check-refs.mjs --write  # after adding or changing a \cite or \bibitem: rebuild the list
```

**Adding your section V subsection:** write `implementation-<slice>.md` and `.tex` like the booking path one (a
`\subsection`, then your own `thebibliography` with new keys), replace your `% TODO` line in `report.tex` with
`\input{implementation-<slice>}`, then run `check-refs.mjs --write`.

## Files

- `report.tex`: the main file (see above). `check-refs.mjs`: its reference checker and list builder.
- `introduction.md` / `.tex`: abstract, keywords and section I. New reference `i1`.
- `related-work.md` / `.tex`: section II. New references `i2`..`i7`; also cites `r*` and `j*`.
- `architecture-integration.md`: sections III and IV, written to paste into the Word template.
- `architecture-integration.tex`: the same text in LaTeX for the Overleaf **IEEE Conference Template** (`IEEEtran`).
  References `r1`..`r9`.
- `implementation-waiting-room.md` / `.tex`: Thanzeel's subsection of section V (ingress, admission, leases,
  backpressure) with Table V-1 (backpressure thresholds). Cites `q1` (SSE), `r6`, `r9` and `i5`.
- `implementation-booking-path.md` / `.tex`: Juilee's subsection of section V (gateway, booking, inventory) with
  Table "Hold states" and drill D4, which the evaluation's drill table points to. References `j1`..`j3`.
- `implementation-read-side.md` / `.tex`: Ushasri's subsection of section V (projector, query service, React app).
  References `q1`..`q2`; also cites `r4` and `r7`.
- `evaluation.md` / `.tex`: section VI (U8 load test, U7 checks, AWS runs, drills D1–D4, limitations) with Tables VI-1 to
  VI-4 and Fig. 2 (`figures/u8-grafana.png`, the Grafana screenshot from the 5,000-user run). References `u1`..`u2`.
- `challenges-future-work.md` / `.tex`: section VII. No new references.
- `figures/architecture.svg`: the source of Fig. 1. `.pdf` (for LaTeX) and `.png` (for Word) are rendered from it
  with `node docs/report/render-figures.mjs` (needs Playwright with Chromium installed).

The `.md` files are the same text for anyone using the Word template; keep each pair in sync.
