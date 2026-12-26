'use strict';
// The real product renderer, Deals CSS and pinned Shared count renderer in Chrome. Counts are synthetic; no external
// reads or impression writes leave this fixture. Test both the actual compact label and a six-digit unabridged number.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { productPage } = require('../server/render/views');
let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('comparison-views-chrome: skipped (no Chrome)'); process.exit(0); }

// Both stylesheets, in the order the product page loads them (server/render/layout.js): the comparison's rules sit in
// deal-cards.css, which every page but the home loads after deals.css, so the home's size budget does not carry them.
const css = ['deals.css', 'deal-cards.css'].map(f => fs.readFileSync(path.join(__dirname, '..', 'public', 'css', f), 'utf8')).join('\n');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const now = Date.parse('2026-12-26T12:00:00Z');
const offer = (id, title, seller, review_state = 'not_required') => ({
    root: { id, slug: id, title, seller, status: 'active', review_state },
    latest: { price: '399.00', currency: 'USD', shipping: '19.99', observed_at: now - 60000 },
    freshness: { state: 'fresh', observed_at: new Date(now - 60000).toISOString() },
    now,
});
const pv = { product: { name: 'Synthetic comparison' }, aliases: [], offers: [
    offer('dof_fixture_one', 'Fixture extra-long product name with a long_unbroken_model_identifier1234567890', 'A Very Long Fixture Store Name'),
    offer('dof_fixture_two', 'Fixture second offer', 'Other Shop'),
    offer('dof_fixture_three', 'Fixture unreviewed offer', 'Third Shop', 'pending'),
] };
const body = String(productPage({ pv, urls: { offerPath: r => '/d/' + r.slug, productPath: () => '/p/fixture' } }));

// Intercept the Shared counts read locally in the page. Other requests return an empty synthetic response. CSP is a
// second guard against contacting any external endpoint. No production item, account or network write is involved.
const mock = `
window.fetch = async function(input) {
    const u = new URL(String(input), location.href);
    const refs = JSON.parse(u.searchParams.get('refs') || '[]');
    const counts = {};
    for (const r of refs) if (r.id === 'dof_fixture_one') counts[r.service + ':' + r.kind + ':' + r.id] = { views: 123456 };
    return { ok: true, json: async () => ({ counts }) };
};
Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: () => true });
`;
const theme = ':root[data-fixture-theme="light"] { color-scheme: light; --bg-primary:#fff; --text-primary:#151b25; --text-secondary:#505b6d; --text-muted:#536071; --border:#cbd5e1; --accent-light:#174c9a; }';
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const assets = {
        '/deals.css': ['text/css', css + '\n' + theme],
        '/shared/ov-views.css': ['text/css', fs.readFileSync(path.join(shared, 'ov-views.css'))],
        '/shared/ov-views.js': ['text/javascript', fs.readFileSync(path.join(shared, 'ov-views.js'))],
        '/fixture.js': ['text/javascript', mock],
    };
    if (assets[u.pathname]) {
        res.writeHead(200, { 'content-type': assets[u.pathname][0] });
        return res.end(assets[u.pathname][1]);
    }
    if (u.pathname !== '/') { res.writeHead(404); return res.end(); }
    res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'none'; img-src 'none'",
    });
    return res.end(`<!doctype html><html lang="en" data-fixture-theme="${u.searchParams.get('theme') === 'light' ? 'light' : 'dark'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Comparison layout test</title>
<link rel="stylesheet" href="/deals.css"><link rel="stylesheet" href="/shared/ov-views.css">
<script src="/fixture.js" defer></script><script src="/shared/ov-views.js" defer></script></head>
<body><main class="page">${body}</main></body></html>`);
});

const measurements = `(() => {
    const table = document.querySelector('table.compare');
    const first = table.querySelector('[data-ov-view="deals:offer:dof_fixture_one"]');
    const store = first.querySelector('.compare-store'), views = first.querySelector('.compare-views');
    const count = views.querySelector('[data-ov-view-count]');
    const number = count.querySelector('.ov-view-num');
    const spoken = count.getAttribute('aria-label');
    const compact = number.textContent;
    const eye = !!count.querySelector('.ov-view-eye');
    // Stress the layout with all six digits instead of Shared's normal compact form; use the exact same count element.
    number.textContent = '123456';
    const box = e => { const r = e.getBoundingClientRect(); return { x:r.x, y:r.y, right:r.right, bottom:r.bottom }; };
    const unknown = table.querySelector('[data-ov-view="deals:offer:dof_fixture_two"] .dl-views');
    return {
        width: innerWidth, pageWidth: document.documentElement.scrollWidth, tableWidth: table.clientWidth,
        tableScroll: table.scrollWidth, store: box(store), views: box(views), count: box(count),
        spoken, compact, eye, six: number.textContent, unknownHidden: getComputedStyle(unknown).display === 'none',
        pendingMarker: !!table.querySelector('tr:has(a[href="/d/dof_fixture_three"])[data-ov-view]')
    };
})()`;

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port + '/';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deals-comparison-'));
    let browser;
    try {
        browser = await h.launch({ tmpDir });
        for (const theme of ['dark', 'light']) {
            for (const width of [390, 700, 1280]) {
                const p = await h.openPage(browser, await browser.newContext(), { width, height: 844 });
                await p.goto(base + '?theme=' + theme, { maxMs: 6000 });
                await h.eventually(async () => assert.ok(await p.evaluate("document.querySelector('.compare-views [data-ov-view-count] .ov-view-num')")));
                const m = await p.evaluate(measurements);
                const context = `${theme} ${width}: ${JSON.stringify(m)}`;
                assert.strictEqual(m.width, width, context);
                assert.ok(m.pageWidth <= width + 1 && m.tableScroll <= m.tableWidth + 1, context);
                assert.strictEqual(m.six, '123456', context);
                assert.ok(m.count.right <= m.views.right + 1, context);
                assert.ok(m.eye && m.spoken === '123.5k views' && m.compact === '123.5k', context);
                assert.ok(m.unknownHidden && !m.pendingMarker, context);
                if (width < 700) {
                    assert.ok(Math.abs(m.views.x - m.store.x) < 2 && m.views.y >= m.store.bottom - 1, 'views below store: ' + context);
                } else {
                    assert.ok(m.views.x >= m.store.right - 1 && Math.abs(m.views.y - m.store.y) < 2, 'views in own column: ' + context);
                }
                console.log(`comparison-views-chrome: ${theme} ${width}px: no overflow, six digits fit, labelled count`);
            }
        }
    } finally {
        if (browser) await browser.close();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exit(1); });
