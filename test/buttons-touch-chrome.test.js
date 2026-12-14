'use strict';
// On a touch screen a Deals button is at least a field's height (12-13, Codex's UI note #768, Submit at 390 px: the
// Condition and Availability pickers and Submit deal were 42 px beside 44 px fields). deals.css is loaded in real Chrome
// with touch emulation: the submit button, a picker button and a small inline button are 44 px or taller, and the
// fields keep their own height; with a mouse the buttons keep their size.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('buttons-touch-chrome: skipped (no Chrome)'); process.exit(0); }

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'deals.css'), 'utf8');
const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/deals.css"></head><body><main class="page"><form>
<label for="t">Title</label><input id="t" name="title">
<label>Condition</label><button type="button" id="pick" aria-haspopup="listbox">not stated</button>
<button type="submit" id="submit">Submit deal</button></form>
<form class="inline"><button id="small" type="submit">Remove</button></form></main></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/deals.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page);
});
const heights = `Object.fromEntries(['t', 'pick', 'submit', 'small'].map((id) => [id, Math.round(document.getElementById(id).getBoundingClientRect().height * 10) / 10]))`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'deals-btn-')) });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
        await p.goto(base, { maxMs: 6000 });
        await h.eventually(async () => assert.ok(await p.evaluate("matchMedia('(pointer: coarse)').matches"), 'a touch screen'));
        const t = await p.evaluate(heights);
        for (const id of ['pick', 'submit', 'small']) assert.ok(t[id] >= 44, `${id} is at least 44 px on a touch screen: ${JSON.stringify(t)}`);

        const d = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
        await d.goto(base, { maxMs: 6000 });
        const m = await d.evaluate(heights);
        assert.ok(m.small < 44, `with a mouse the small button keeps its size: ${JSON.stringify(m)}`);
        console.log(`buttons-touch-chrome: touch ${JSON.stringify(t)}; mouse ${JSON.stringify(m)}: passed`);
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
