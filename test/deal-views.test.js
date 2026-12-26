'use strict';
/**
 * Views on every deal (the owner, 12-25): every deal card (home, lists, shop, seller, search) carries the deal's one ref
 * data-ov-view="deals:offer:<id>" and, in its meta line after the time, the place openvibe-shared ov-views.js fills
 * with the eye and the number; the deal's page shows the number by its posted time and opens a view
 * (OpenVibeViews.open). A deal that is not public (text not passed by a person or the import check, removed,
 * merged into another, an unknown state) carries neither, says nothing and opens nothing.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');
const { offerCounted, viewRef } = require('../server/render/view-ref');

/** The card (deal list or home) whose title link says `title`, or null. */
function cardOf(html, title) {
    const i = html.indexOf(`>${title}</a>`);
    if (i < 0) return null;
    const start = Math.max(html.lastIndexOf('<li class="deal-item"', i), html.lastIndexOf('<li class="hm-card"', i));
    assert.ok(start >= 0, `${title} is inside a card`);
    return html.slice(start, html.indexOf('</li>', i) + 5);
}

/**
 * One browser tab on a fake clock, for the deal page's open: every page load is its own realm running the pinned
 * openvibe-shared ov-views.js (deferred, then DOMContentLoaded) and the page's own inline open; Media's POSTs are kept.
 * A move goes as openvibe-shared boost.js's go() decides it: <main> is swapped in place (the inline scripts run again
 * in the same document) only when the next page has the same ov-boost marker and the same external scripts; anything
 * else is a real load, where the old page gets pagehide and its timers never fire again.
 */
function browserTab(origin = 'https://openvibe.deals') {
    const vm = require('vm');
    const viewsJs = fs.readFileSync(require.resolve('openvibe-shared/ov-views'), 'utf8');
    const tab = { now: Date.UTC(2026, 11, 26), seq: 0, timers: [], posts: [], session: null, page: null, swaps: 0, loads: 0 };
    const inlineOpen = (html) => [...html.matchAll(/<script>(\(function \(\) \{ function go\(\)[\s\S]*?)<\/script>/g)].map((m) => m[1]);
    const marker = (html) => { const m = /<meta name="ov-boost" content="([^"]*)">/.exec(html); return m ? m[1].replace(/&amp;/g, '&') : null; };
    const scripts = (html) => [...html.matchAll(/<script\b[^>]*\ssrc="([^"]+)"/g)]
        .map((m) => { const u = new URL(m[1].replace(/&amp;/g, '&'), origin); return u.origin + u.pathname; }).sort().join('\n');
    function load(html) {
        const winL = {}, docL = {};
        const on = (m) => (type, fn) => { (m[type] = m[type] || []).push(fn); };
        const off = (m) => (type, fn) => { m[type] = (m[type] || []).filter((f) => f !== fn); };
        const page = { html, marker: marker(html), scripts: scripts(html), winL, docL };
        const document = { readyState: 'loading', hidden: false, currentScript: null, addEventListener: on(docL), removeEventListener: off(docL), querySelectorAll: () => [], querySelector: () => null, getElementById: () => null };
        const sandbox = {
            document, navigator: {}, location: { hostname: new URL(origin).hostname, origin, href: origin + '/' },
            __clock: () => tab.now,
            sessionStorage: { getItem: () => tab.session, setItem: (k, v) => { tab.session = v; } },
            fetch: (url, init) => { tab.posts.push({ url, at: tab.now, events: JSON.parse(init.body).events }); return Promise.resolve({ ok: true, json: async () => ({}) }); },
            setTimeout: (fn, ms) => { const id = ++tab.seq; tab.timers.push({ id, page, at: tab.now + Math.max(0, Number(ms) || 0), fn }); return id; },
            clearTimeout: (id) => { tab.timers = tab.timers.filter((x) => x.id !== id); },
            addEventListener: on(winL), removeEventListener: off(winL),
        };
        sandbox.window = sandbox;
        page.ctx = vm.createContext(sandbox);
        vm.runInContext('Date.now = function () { return __clock(); };', page.ctx);   // the realm's own Date, on the tab's clock
        page.document = document;
        for (const js of inlineOpen(html)) vm.runInContext(js, page.ctx);    // parsed: the inline open waits
        document.readyState = 'interactive';
        vm.runInContext(viewsJs, page.ctx);                                // the deferred ov-views.js
        for (const fn of docL.DOMContentLoaded || []) fn();
        document.readyState = 'complete';
        tab.page = page; tab.loads++;
    }
    function leave(persisted = false) {
        const old = tab.page;
        if (!old) return;
        for (const fn of [...(old.winL.pagehide || [])]) fn({ type: 'pagehide', persisted });
        tab.timers = tab.timers.filter((x) => x.page !== old);              // an unloaded page runs nothing more
        tab.page = null;
    }
    tab.open = load;
    tab.go = (html) => {
        const here = tab.page;
        if (here && marker(html) === here.marker && scripts(html) === here.scripts) {
            for (const js of inlineOpen(html)) vm.runInContext(js, here.ctx);    // swapped: runInlineScripts, document loaded
            tab.swaps++;
            return 'swap';
        }
        leave();
        load(html);
        return 'load';
    };
    tab.advance = (ms) => {
        const end = tab.now + ms;
        for (;;) {
            const next = tab.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
            if (!next) break;
            tab.timers = tab.timers.filter((x) => x !== next);
            tab.now = next.at;
            next.fn();
        }
        tab.now = end;
    };
    tab.close = () => leave();
    /** Every open Media was sent for one deal id: [seconds, …] in order. */
    tab.opens = (id) => tab.posts.flatMap((p) => p.events).filter((e) => e.how === 'open' && e.ref.id === id).map((e) => e.seconds);
    return tab;
}

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const db = t.ctx.store.db;
    let pub, pending, removed;

    await check('a public deal: every card carries its ref and the count place after the time; no number of its own', async () => {
        pub = await t.submit(alice, { url: 'https://shop.example/blender', title: 'Countertop blender', price: '39.00', currency: 'USD', seller: 'Corner Shop' });
        assert.strictEqual(pub.review_state, 'not_required');
        await db.prepare("UPDATE deal_offers SET seller = 'Corner Shop', category = 'Kitchen' WHERE id = ?").run(pub.id);
        const ref = `deals:offer:${pub.id}`;
        for (const page of ['/', '/new', '/hot', '/s/shop.example', '/at/corner-shop', '/c/kitchen', '/search?q=blender']) {
            const r = await t.get(page);
            assert.strictEqual(r.status, 200, `${page} answered ${r.status}`);
            const c = cardOf(r.text, 'Countertop blender');
            assert.ok(c, `${page} shows the deal's card`);
            assert.ok(c.includes(` data-ov-view="${ref}"`), `${page}: the card carries ${ref}: ${c.slice(0, 120)}`);
            assert.strictEqual((c.match(/data-ov-view-count/g) || []).length, 1, `${page}: one count place`);
            assert.match(c, /<p class="meta[^"]*">(?:(?!<\/p>).)*<span class="dl-views"> · <span data-ov-view-count><\/span><\/span>(?:(?!<\/p>).)*<\/p>/s, `${page}: the place is in the meta line`);
            if (c.startsWith('<li class="deal-item"')) assert.match(c, /posted <time [^>]+>[^<]+<\/time><span class="dl-views">/, `${page}: right after the time`);
            assert.doesNotMatch(c, /data-ov-views=/, `${page}: Deals keeps no counter, so it writes no number`);
        }
    });

    await check('the public deal\'s page: the number by its posted time, and one open of its own ref', async () => {
        const r = await t.get(`/d/${pub.slug}`);
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /<dt>Posted<\/dt><dd><time [^>]+>[^<]+<\/time> \(by a member\)<span class="dl-views"> · <span data-ov-view-count="deals:offer:([^"]+)"><\/span><\/span><\/dd>/);
        assert.strictEqual(/data-ov-view-count="deals:offer:([^"]+)"/.exec(r.text)[1], pub.id, 'the same ref as its cards');
        assert.match(r.text, /<script src="\/shared\/ov-views\.js[^"]*" defer><\/script>/, 'loads the shared views script');
        const opens = [...r.text.matchAll(/V\.open\((\{[^)]*\})\)/g)].map((m) => JSON.parse(m[1]));
        assert.deepStrictEqual(opens, [{ service: 'deals', kind: 'offer', id: pub.id }], 'opened once, as deals:offer:<id>');
        assert.doesNotMatch(r.text, /<article class="deal"[^>]*data-ov-view=/, 'the page is an open, not an impression');
    });

    await check('the open waits for the deferred script while the page loads, and runs at once in a loaded document', async () => {
        const vm = require('vm');
        const inline = /<script>(\(function \(\) \{ function go\(\)[\s\S]*?)<\/script>/.exec((await t.get(`/d/${pub.slug}`)).text)[1];
        for (const readyState of ['complete', 'loading']) {
            const opened = [], waiting = [];
            const document = { readyState, addEventListener: (type, fn) => waiting.push([type, fn]) };
            vm.runInNewContext(inline, { document, window: { OpenVibeViews: { open: (ref) => opened.push(ref) } } });
            if (readyState === 'loading') {
                assert.deepStrictEqual(opened, [], 'not before the deferred ov-views.js ran');
                assert.strictEqual(waiting.length, 1); assert.strictEqual(waiting[0][0], 'DOMContentLoaded');
                waiting[0][1]();
            }
            assert.deepStrictEqual(JSON.parse(JSON.stringify(opened)), [{ service: 'deals', kind: 'offer', id: pub.id }], `${readyState}: one open`);
        }
    });

    await check('an expired deal is still public: its page and cards keep the ref', async () => {
        const old = await t.submit(alice, { url: 'https://shop.example/toaster', title: 'Two-slot toaster', price: '19.00', currency: 'USD' });
        await db.prepare("UPDATE deal_offers SET status = 'expired', expired_at = ? WHERE id = ?").run(t.clock.now(), old.id);
        const r = await t.get(`/d/${old.slug}`);
        assert.ok(r.text.includes(`data-ov-view-count="deals:offer:${old.id}"`));
        assert.ok(r.text.includes(`"id":"${old.id}"`));
    });

    await check('a deal whose text nobody has passed yet (review pending): no ref, no place, no open, on cards and page', async () => {
        pending = await t.submit(alice, { url: 'https://shop.example/kettle', title: 'Glass kettle', price: '25.00', currency: 'USD', seller: 'Corner Shop' });
        await db.prepare("UPDATE deal_offers SET review_state = 'pending', seller = 'Corner Shop', category = 'Kitchen' WHERE id = ?").run(pending.id);
        for (const page of ['/', '/new', '/s/shop.example', '/at/corner-shop', '/c/kitchen', '/search?q=kettle']) {
            const c = cardOf((await t.get(page)).text, 'Glass kettle');
            assert.ok(c, `${page} still lists it`);
            assert.doesNotMatch(c, /data-ov-view/, `${page}: nothing counted or shown for it`);
        }
        const r = await t.get(`/d/${pending.slug}`);
        assert.strictEqual(r.status, 200);
        assert.doesNotMatch(r.text, /data-ov-view|V\.open\(/);
    });

    await check('a removed deal: no open on its 410 page, no card anywhere', async () => {
        removed = await t.submit(alice, { url: 'https://shop.example/grill', title: 'Electric grill', price: '60.00', currency: 'USD' });
        await db.prepare("UPDATE deal_offers SET status = 'disabled', disabled_reason = 'spam' WHERE id = ?").run(removed.id);
        const r = await t.get(`/d/${removed.slug}`);
        assert.strictEqual(r.status, 410);
        assert.doesNotMatch(r.text, /data-ov-view|V\.open\(/);
        assert.ok(!(await t.get('/new')).text.includes(`deals:offer:${removed.id}`));
    });

    await check('boost-next-deal-ends-previous-reading: deal A for 1 s, a boosted move to deal B, B shown to 5 s: A ends at the move', async () => {
        const other = await t.submit(alice, { url: 'https://shop.example/mixer', title: 'Stand mixer', price: '89.00', currency: 'USD' });
        const pageA = (await t.get(`/d/${pub.slug}`)).text;
        const pageB = (await t.get(`/d/${other.slug}`)).text;
        const tab = browserTab();
        tab.open(pageA);
        tab.advance(1000);
        const move = tab.go(pageB);
        tab.advance(4000);                                                  // t = 5 s, B still shown
        tab.close();
        assert.deepStrictEqual(tab.opens(pub.id), [0, 1], 'A: opened, then ended at the move with the one second it was seen; no 5 s while B was shown');
        assert.deepStrictEqual(tab.opens(other.id), [0, 4], 'B: opened at the move, 4 s seen when the tab closed');
        assert.strictEqual(move, 'load', 'one counted deal page is not swapped for another: the move is a page load');

        // The marker that makes it so: a counted deal page names its own ref; every other page keeps the plain one.
        const m = (html) => /<meta name="ov-boost" content="([^"]*)">/.exec(html)[1];
        const plain = m((await t.get('/new')).text);
        assert.match(plain, /^deals@[^~]+$/);
        assert.strictEqual(m(pageA), `${plain}~deals:offer:${pub.id}`);
        assert.strictEqual(m(pageB), `${plain}~deals:offer:${other.id}`);
        assert.strictEqual(m((await t.get(`/d/${pending.slug}`)).text), plain, 'a deal page that opens nothing still swaps as before');

        // A move from a list to deal A and on to another page is a load each way too, so A's time stops when it is left.
        const list = (await t.get('/new')).text;
        const tab2 = browserTab();
        tab2.open(list);
        assert.strictEqual(tab2.go(pageA), 'load');
        tab2.advance(2000);
        assert.strictEqual(tab2.go(list), 'load');
        tab2.advance(10000);
        tab2.close();
        assert.deepStrictEqual(tab2.opens(pub.id), [0, 2]);

        // The one swap left is to the same deal: it is still what is shown, so it is not opened a second time.
        const tab3 = browserTab();
        tab3.open(pageA);
        tab3.advance(1000);
        assert.strictEqual(tab3.go(pageA), 'swap');
        tab3.advance(5000);
        tab3.close();
        assert.deepStrictEqual(tab3.opens(pub.id), [0, 5, 6], 'one open of A: at once, at 5 s, and 6 s when the tab closed');
    });

    await check('the rule itself: a merged listing, an unknown status or review state is not counted', async () => {
        const row = { id: 'dof_x', status: 'active', review_state: 'not_required', merged_into: null };
        assert.strictEqual(viewRef(row), 'deals:offer:dof_x');
        assert.strictEqual(offerCounted({ ...row, review_state: 'auto_approved' }), true);
        assert.strictEqual(offerCounted({ ...row, review_state: 'reviewed' }), true);
        assert.strictEqual(offerCounted({ ...row, merged_into: 'dof_y' }), false);
        assert.strictEqual(offerCounted({ ...row, status: 'hidden' }), false);
        assert.strictEqual(offerCounted({ ...row, review_state: undefined }), false, 'a row without a review state is not taken as passed');
        assert.strictEqual(offerCounted({ ...row, id: '' }), false);
    });

    await check('an empty place and its separator take no room; beside a price it is in the meta size and colour', async () => {
        const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'deals.css'), 'utf8');
        assert.ok(css.includes('.dl-views:has(> [data-ov-view-count]:empty) { display: none; }'));
        assert.ok(css.includes('.hm-price .dl-views { font-size: .82rem; color: var(--text-muted, #7386a3); }'));
    });

    await t.close();
    done();
})();
