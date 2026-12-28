'use strict';
// Paint the actual served document with scripts blocked (first paint), then with scripts disabled
// (the native fallback). Only local CSS/fonts and invented page text; no app/API/account activity.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { firstPaint, OWN_LINKS } = require('./helpers/finished-first-paint');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('finished-first-paint-chrome: skipped (no Chrome)'); process.exit(0);
}
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const pub = path.join(__dirname, '..', 'public');
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const match = /^\/(shared|css)\/([a-zA-Z0-9_.-]+\.(?:css|woff2))$/.exec(u.pathname);
    if (match) {
        const file = path.join(match[1] === 'shared' ? shared : path.join(pub, 'css'), match[2]);
        if (fs.existsSync(file)) {
            res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : 'font/woff2' });
            return res.end(fs.readFileSync(file));
        }
    }
    if (u.pathname !== '/hot') { res.writeHead(404); return res.end(); }
    // The eager theme script is also blocked; explicitly provide contrasting first-paint theme tokens.
    const light = u.searchParams.get('theme') === 'light';
    const tokens = light ? 'color-scheme:light;--bg-primary:#fff;--bg-secondary:#f6f8fa;--text-primary:#151b25;--text-secondary:#505b6d;--border:#cbd5e1;--accent-light:#174c9a'
        : 'color-scheme:dark;--bg-primary:#0a0f1c;--bg-secondary:#252530;--text-primary:#e6edf7;--text-secondary:#a8b3c4;--border:#333340;--accent-light:#60a5fa';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; script-src 'none'; connect-src 'none'" });
    res.end(firstPaint('/hot').replace('</head>', '<style>:root{' + tokens + '}</style></head>'));
});
const inspect = `(() => {
    const mount = document.querySelector('#navbar-mount');
    const nav = mount.querySelector('nav[data-ov-hydrate]');
    const fallback = mount.querySelector('noscript nav');
    const box = el => { const r = el?.getBoundingClientRect(); return r ? { w:r.width,h:r.height,x:r.x,right:r.right } : {w:0,h:0,x:0,right:0}; };
    const burger = nav?.querySelector('#openvibe-burger');
    const sign = nav?.querySelector('.openvibe-navbar-login');
    const fallbackLinks = [...(fallback?.querySelectorAll('a') || [])].filter(a => box(a).h > 0).map(a => a.getAttribute('href'));
    return { nav:box(nav), burger:box(burger), sign:box(sign), mark:box(nav?.querySelector('.ov-mark svg')),
        icon:box(document.querySelector('#fixture-main svg')), active:nav?.querySelector('a.active')?.getAttribute('href'),
        fallback:box(fallback), fallbackLinks, width:innerWidth, scroll:document.documentElement.scrollWidth };
})()`;
(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deals-first-paint-'));
    let browser;
    try {
        await new Promise(ok => server.listen(0, '127.0.0.1', ok));
        const base = 'http://127.0.0.1:' + server.address().port + '/hot';
        browser = await h.launch({ tmpDir, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server'] });
        for (const width of [390, 1280, 1600]) for (const theme of ['dark','light']) for (const js of [true,false]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 844, js });
            await p.goto(base + '?theme=' + theme, { maxMs: 7000 });
            const m = await p.evaluate(inspect);
            const label = width + ' ' + theme + ' ' + (js ? 'first paint' : 'no JS') + ': ' + JSON.stringify(m);
            assert.equal(m.width, width, label);
            assert.ok(m.scroll <= width + 1 && m.icon.w > 0 && m.icon.h > 0, label);
            if (js) {
                assert.ok(m.nav.h >= 51 && m.nav.h <= 53 && m.mark.w > 0 && m.burger.w > 0 && m.sign.w >= 44 && m.burger.right <= width && m.sign.right <= width, label);
                assert.equal(m.active, '/hot', label);
                assert.equal(m.fallback.h, 0, label);
                // At wide width, the established fitter can hide More and return every optional place to the row.
                if (width === 1600) {
                    const after = await p.evaluate(`(() => {
                        const box = document.querySelector('.openvibe-navbar-links');
                        const more = box.querySelector('.ovnav-dd');
                        more.classList.add('ovnav-out');
                        return { more: more.getBoundingClientRect().width,
                            inline: [...box.querySelectorAll('.ovnav-mi a')].map(a => a.getBoundingClientRect().width) };
                    })()`);
                    assert.equal(after.more, 0, label);
                    assert.ok(after.inline.every(w => w > 0), label);
                }
                if (width === 390) assert.ok(m.burger.h >= 44 && m.burger.w >= 44 && m.burger.right <= width, label);
            } else {
                assert.equal(m.nav.h, 0, label);
                assert.ok(m.fallback.h > 0 && OWN_LINKS.every(x => m.fallbackLinks.includes(x)), label);
            }
            console.log('finished-first-paint-chrome: ' + label);
            await context.dispose();
        }
    } finally {
        if (browser) await browser.close();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(tmpDir, { recursive:true, force:true });
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
