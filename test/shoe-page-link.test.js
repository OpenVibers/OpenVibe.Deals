'use strict';
// Public renderers, with invented metadata only. No app boot, lookups, accounts or outbound requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const views = require('../server/render/views');
const h = require('openvibe-shared/browser-harness');
const shoe = 'https://open.shoes/shoe/fixture-runner';
const name = 'Fixture Runner & Blue';
const product = { name, slug: 'fixture-runner' };
const urls = { productPath: p => `/p/${p.slug}`, offerPath: r => `/d/${r.slug}`, abs: p => `https://openvibe.deals${p}` };
const deal = (url, p = product) => String(views.offerPage({
    v: { root: { id: 'fixture', slug: 'fixture', title: 'A fixture deal', url, status: 'active', review_state: 'not_required', created_at: 0 },
        product: p, store: null, members: [], latest: null, freshness: { state: 'unobserved' },
        sources: [], observations: [], tally: { up: 0, down: 0 }, now: 0 },
    dto: { indexability: { robots: 'index', reasons: [] } }, viewer: { kind: 'anonymous' }, urls,
}));
const comparison = aliases => String(views.productPage({ pv: { product, aliases, offers: [] }, urls }));
const alias = value => ({ kind: 'url', value });
const link = /<a data-ov-site href="https:\/\/open\.shoes\/shoe\/fixture-runner" aria-label="Fixture Runner &amp; Blue on OpenVibe\.Shoes">OpenVibe\.Shoes<\/a>/;
for (const body of [deal(shoe), comparison([alias(shoe)])]) {
    assert.match(body, link, 'an explicit shoe detail page has a named site chip');
    assert.match(body, /<span>Fixture Runner &amp; Blue<\/span>/);
    assert.equal((body.match(/class="shoe-page-link"/g) || []).length, 1);
}
for (const unknown of [undefined, 'https://shop.example/shoes/fixture', 'https://open.shoes/shoes?q=fixture', 'https://open.shoes/', 'not a url']) {
    assert.doesNotMatch(deal(unknown), /class="shoe-page-link"/);
    assert.doesNotMatch(comparison([alias(unknown)]), /class="shoe-page-link"/);
}
assert.doesNotMatch(deal(shoe, null), /class="shoe-page-link"/);
assert.doesNotMatch(comparison([]), /class="shoe-page-link"/);
assert.doesNotMatch(comparison([{ kind: 'name', value: shoe }]), /class="shoe-page-link"/);
assert.doesNotMatch(comparison([alias(shoe), alias('https://open.shoes/shoe/another')]), /class="shoe-page-link"/);
assert.match(comparison([alias(shoe), alias(shoe + '/')]), link);
console.log('shoe-page-link: public renderer known/absent/ambiguous fixtures passed');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('shoe-page-link: browser part skipped (no Chrome)'); process.exit(0);
}
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const bodyCss = fs.readFileSync(path.join(__dirname, '..', 'public/css/deals.css'), 'utf8');
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/navbar.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(shared, 'navbar.js'))); }
    if (u.pathname === '/navbar.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(shared, 'navbar.css'))); }
    if (u.pathname !== '/') { res.writeHead(404); return res.end(); }
    const light = u.searchParams.get('theme') === 'light';
    const tokens = light ? 'color-scheme:light;--bg-primary:#fff;--text-primary:#151b25;--accent-light:#174c9a' : 'color-scheme:dark;--bg-primary:#0a0f1c;--text-primary:#e6edf7;--accent-light:#60a5fa';
    // Use the actual rendered page bodies and Shared's site-chip upgrade without booting either service.
    const content = u.searchParams.get('page') === 'deal' ? deal(shoe) : comparison([alias(shoe)]);
    res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'none'; img-src data:" });
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>:root{${tokens}}${bodyCss}</style><link rel="stylesheet" href="/navbar.css"></head><body><main class="page">${content}</main><script src="/navbar.js"></script><script>OpenVibeNavbar.upgradeSiteLinks(document)</script></body></html>`);
});
(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deals-shoe-page-'));
    let browser;
    try {
        await new Promise(ok => server.listen(0, '127.0.0.1', ok));
        browser = await h.launch({ tmpDir, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server'] });
        for (const page of ['deal', 'product']) for (const width of [390,1280]) for (const theme of ['dark','light']) {
            const c = await browser.newContext();
            const p = await h.openPage(browser, c, { width, height: 844 });
            try {
                await p.goto(`http://127.0.0.1:${server.address().port}/?page=${page}&theme=${theme}`, { maxMs: 6000 });
                const result = await p.evaluate(`(() => {
                    const link = document.querySelector('.shoe-page-link a'); link.focus();
                    const r = link.getBoundingClientRect(), cs = getComputedStyle(link);
                    return { chip:link.classList.contains('ov-site-chip'), name:link.getAttribute('aria-label'), href:link.href,
                        width:r.width, height:r.height, left:r.left, right:r.right, scroll:document.documentElement.scrollWidth,
                        focus:document.activeElement===link, outline:cs.outlineStyle };
                })()`);
                assert.equal(result.chip, true);
                assert.equal(result.name, `${name} on OpenVibe.Shoes`);
                assert.equal(result.href, shoe);
                assert.ok(result.width >= 44 && result.height >= 44 && result.left >= 0 && result.right <= width && result.scroll <= width, JSON.stringify(result));
                assert.equal(result.focus, true);
                assert.notEqual(result.outline, 'none');
                console.log(`${page} ${width} ${theme}: ${Math.round(result.width)} × ${Math.round(result.height)}, named chip and focus, no horizontal scroll`);
            } finally { await c.dispose(); }
        }
    } finally {
        if (browser) await browser.close();
        await new Promise(ok => server.close(ok)); fs.rmSync(tmpDir,{recursive:true,force:true});
    }
})().catch(e => { console.error(e); process.exitCode=1; });
