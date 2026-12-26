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

    await check('the open also runs when boost.js swaps one deal page for another (the document has loaded), once', async () => {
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
