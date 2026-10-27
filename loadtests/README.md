# loadtests (Owner: Ushasri)

k6 scripts for flash-sale simulation. Planned scripts:
- `flash-sale.js` - N virtual users join the queue, wait, reserve, pay.
- `verify.js` (or SQL) - assert no oversell and admission order == join order.
Results go in `loadtests/results/` (git-ignored); keep summary numbers in `docs/`.
