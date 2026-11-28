// Renders docs/report/figures/*.svg to PNG (Word) and PDF (LaTeX/Overleaf): node docs/report/render-figures.mjs
// Needs Playwright with Chromium (npx playwright install chromium if it is missing).
import { chromium } from 'playwright';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'figures');
const browser = await chromium.launch();
for (const f of readdirSync(dir).filter((n) => n.endsWith('.svg'))) {
  const svg = readFileSync(join(dir, f), 'utf8');
  const [, w, h] = svg.match(/width="(\d+)" height="(\d+)"/);
  const page = await browser.newPage({ viewport: { width: +w, height: +h }, deviceScaleFactor: 3 });
  await page.setContent(`<html><body style="margin:0">${svg}</body></html>`);
  const base = join(dir, f.replace(/\.svg$/, ''));
  await page.screenshot({ path: `${base}.png`, clip: { x: 0, y: 0, width: +w, height: +h } });
  await page.pdf({ path: `${base}.pdf`, width: `${w}px`, height: `${h}px`, printBackground: true, pageRanges: '1' });
  await page.close();
  console.log(`wrote ${base}.png and ${base}.pdf`);
}
await browser.close();
