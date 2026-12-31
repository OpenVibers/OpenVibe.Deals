'use strict';
// Offline rendering of the actual form markup, without any account, provider or submission.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { submitForm } = require('../server/render/views');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('submit-photo-chrome: skipped (no Chrome)'); process.exit(0); }
const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/deals.css'), 'utf8');
const body = String(submitForm({ csrf: 'fixture', fill: { input: {}, result: null, error: null } }));
const server = http.createServer((req,res) => {
    if (req.url === '/deals.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    if (!req.url.startsWith('/submit?')) { res.writeHead(404); return res.end(); }
    const light = req.url.endsWith('light');
    const theme = light ? 'color-scheme:light;--bg-primary:#fff;--bg-card:#f2f4f8;--bg-input:#fff;--text-primary:#111827;--text-muted:#374151;--border:#9ca3af;--border-light:#9ca3af' : 'color-scheme:dark;--bg-primary:#121826;--bg-card:#182235;--bg-input:#101827;--text-primary:#fff;--text-muted:#e5e7eb;--border:#64748b;--border-light:#64748b';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; form-action 'none'" });
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/deals.css"><style>:root{${theme}}</style></head><body><main class="page">${body}</main></body></html>`);
});
(async () => {
    await new Promise(ok => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server'] });
    try {
        for (const width of [390, 1280]) for (const theme of ['dark','light']) {
            const c = await browser.newContext();
            try {
                const p = await h.openPage(browser, c, { width, height: 844, block: ['https://*'] });
                if (width === 390) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                await p.goto(`http://127.0.0.1:${server.address().port}/submit?theme=${theme}`, { maxMs: 7000 });
                const fact = await p.evaluate(`(() => {const e=document.getElementById('f-file'), b=e.getBoundingClientRect(), parent=e.form.getBoundingClientRect();return {height:b.height,right:b.right,formRight:parent.right,width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,form:e.form.enctype,label:e.labels[0].textContent};})()`);
                assert.ok(fact.height >= 44 && fact.right <= fact.formRight && fact.scroll <= fact.width + 1, JSON.stringify(fact));
                assert.equal(fact.form, 'multipart/form-data'); assert.match(fact.label, /Photo from your device/);
                await p.evaluate("document.getElementById('f-photo').focus()");
                await p.send('Input.dispatchKeyEvent', { type:'keyDown', key:'Tab', code:'Tab', windowsVirtualKeyCode:9 });
                await p.send('Input.dispatchKeyEvent', { type:'keyUp', key:'Tab', code:'Tab', windowsVirtualKeyCode:9 });
                assert.equal(await p.evaluate('document.activeElement.id'), 'f-file');
                console.log(`submit-photo-chrome ${width} ${theme}: ${JSON.stringify(fact)}`);
            } finally { await c.dispose(); }
        }
    } finally { await browser.close(); await new Promise(ok => server.close(ok)); }
})().catch(e => { console.error(e); process.exitCode = 1; });
