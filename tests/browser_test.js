// End-to-end test of the web app in headless Chromium.
// usage: node tests/browser_test.js <dir with part1.webm part2.webm> <out dir>
const { chromium, devices } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const [dataDir, outDir] = process.argv.slice(2);
const root = path.join(__dirname, '..', 'docs');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.gz': 'application/gzip' };
const server = http.createServer((req, res) => {
  const f = path.join(root, decodeURIComponent(req.url.split('?')[0]).replace(/\/$/, '/index.html'));
  fs.readFile(f, (e, d) => {
    if (e) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' });
    res.end(d);
  });
});
(async () => {
  await new Promise((r) => server.listen(0, r));
  const browser = await chromium.launch();
  const page = await browser.newPage({ ...devices['Pixel 7'] });
  page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
  page.on('console', (m) => { if (m.type() === 'error') console.log('console error:', m.text()); });
  await page.goto(`http://localhost:${server.address().port}/`);
  await page.setInputFiles('#pick', [path.join(dataDir, 'part2.webm'), path.join(dataDir, 'part1.webm')]);
  await page.waitForSelector('#cropPreview:not([hidden])', { timeout: 15000 }).catch(() => console.log('no crop preview'));
  await page.screenshot({ path: path.join(outDir, 'ui_start.png'), fullPage: true });
  await page.click('#start');
  await page.waitForTimeout(6000);
  await page.screenshot({ path: path.join(outDir, 'ui_running.png'), fullPage: true });
  await page.waitForFunction(() => window.videobook.result || document.querySelector('.err'), null, { timeout: 600000 });
  console.log(await page.textContent('#log'));
  const r = await page.evaluate(() => window.videobook.result && ({ md: window.videobook.result.md, manifest: window.videobook.result.manifest }));
  if (!r) process.exit(1);
  fs.writeFileSync(path.join(outDir, 'book.md'), r.md);
  const { pages, ...m } = r.manifest; console.log(m);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#dlZip')]);
  await dl.saveAs(path.join(outDir, 'book.zip'));
  await page.screenshot({ path: path.join(outDir, 'ui_done.png'), fullPage: true });
  await browser.close(); server.close();
})().catch((e) => { console.error(e); process.exit(1); });
