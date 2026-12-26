'use strict';
/**
 * Views on every deal (the owner, 12-25): every deal card (home, lists, shop, seller, search) carries the deal's one ref
 * data-ov-view="deals:offer:<id>" and, in its meta line after the time, the place openvibe-shared ov-views.js fills
 * with the eye and the number; the deal's page shows the number by its posted time and says which deal it shows with
 * data-ov-view-open="deals:offer:<id>" on its <main> (openvibe-shared 4.532.0+ opens it once, also after a boost swap,
 * and stops it when the page is left), with no script of its own that calls OpenVibeViews.open. A deal that is not
 * public (text not passed by a person or the import check, removed, merged into another, an unknown state) carries
 * neither, says nothing and opens nothing.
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

/** The <main> start tag of a page. */
const mainTag = (html) => { const m = html.match(/<main\b[^>]*>/g) || []; assert.strictEqual(m.length, 1, 'one <main>'); return m[0]; };
/** The ov-boost marker of a page. */
const marker = (html) => /<meta name="ov-boost" content="([^"]*)">/.exec(html)[1];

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

    await check('page-open-on-main: the public deal\'s page shows the number by its posted time and names its deal on <main>', async () => {
        const r = await t.get(`/d/${pub.slug}`);
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /<dt>Posted<\/dt><dd><time [^>]+>[^<]+<\/time> \(by a member\)<span class="dl-views"> · <span data-ov-view-count="deals:offer:([^"]+)"><\/span><\/span><\/dd>/);
        assert.strictEqual(/data-ov-view-count="deals:offer:([^"]+)"/.exec(r.text)[1], pub.id, 'the same ref as its cards');
        const main = mainTag(r.text);
        assert.ok(main.includes(` data-ov-view-open="deals:offer:${pub.id}"`), `the page's <main> names the deal: ${main}`);
        assert.match(main, / id="main"/, 'it is the <main> boost.js swaps (it copies the attributes of the next page\'s <main>)');
        assert.strictEqual((r.text.match(/data-ov-view-open=/g) || []).length, 1, 'one open on the page');
        assert.doesNotMatch(r.text, /OpenVibeViews\.open|V\.open\(|__dealsOpened/, 'no script of its own opens the view (the owner, 12-25)');
        assert.doesNotMatch(r.text, /<article class="deal"[^>]*data-ov-view=/, 'the page is an open, not an impression');
    });

    await check('page-open-boosts-as-any-page: a deal page keeps the plain boost marker, and a list page opens nothing', async () => {
        const list = (await t.get('/new')).text;
        assert.match(marker(list), /^deals@[^~]+$/);
        assert.strictEqual(marker((await t.get(`/d/${pub.slug}`)).text), marker(list), 'Shared stops the open on a boost swap, so the deal page swaps like any other');
        assert.doesNotMatch(mainTag(list), /data-ov-view-open/, 'a list shows many deals: its cards count impressions, it opens none');
        assert.doesNotMatch(mainTag((await t.get('/')).text), /data-ov-view-open/);
    });

    await check('comparison rows carry each public offer\'s canonical ref and one count place, never a heading or unreviewed offer', async () => {
        const productName = 'Fixture comparison kettle';
        const first = await t.submit(alice, { url: 'https://shop.example/compare-one', title: 'Fixture kettle one', price: '39.00', currency: 'USD', seller: 'Corner Shop', product_name: productName });
        const second = await t.submit(alice, { url: 'https://other.example/compare-two', title: 'Fixture kettle two', price: '29.00', currency: 'USD', seller: 'Other Shop', product_name: productName });
        const unreviewed = await t.submit(alice, { url: 'https://third.example/compare-three', title: 'Fixture kettle three', price: '19.00', currency: 'USD', seller: 'Third Shop', product_name: productName });
        assert.strictEqual(second.product_id, first.product_id);
        assert.strictEqual(unreviewed.product_id, first.product_id);
        await db.prepare("UPDATE deal_offers SET status = 'expired', expired_at = ? WHERE id = ?").run(t.clock.now(), second.id);
        await db.prepare("UPDATE deal_offers SET review_state = 'pending' WHERE id = ?").run(unreviewed.id);
        const product = await t.ctx.catalog.product(first.product_id);
        const r = await t.get(`/p/${product.slug}`);
        assert.strictEqual(r.status, 200);
        const table = /<table class="compare"[^>]*>[\s\S]*?<\/table>/.exec(r.text)?.[0];
        assert.ok(table, 'the rendered comparison');
        const heading = /<thead[^>]*>[\s\S]*?<\/thead>/.exec(table)[0];
        assert.doesNotMatch(heading, /data-ov-view/);
        assert.match(heading, />Views<\/th>/);
        const rows = [...table.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/g)].map(m => m[0]);
        for (const offer of [first, second]) {
            const row = rows.find(x => x.includes(`>${offer.title}</a>`));
            assert.ok(row, offer.title);
            assert.ok(row.slice(0, row.indexOf('>')).includes(` data-ov-view="deals:offer:${offer.id}"`), row);
            assert.strictEqual((row.match(/data-ov-view-count/g) || []).length, 1);
            assert.match(row, /<td[^>]*class="compare-views"[^>]*><span class="dl-views"><span data-ov-view-count><\/span><\/span><\/td>/);
            assert.doesNotMatch(row, /data-ov-views=/);
        }
        const excluded = rows.find(x => x.includes(`>${unreviewed.title}</a>`));
        assert.ok(excluded, 'unreviewed row still displays without tracking');
        assert.doesNotMatch(excluded, /data-ov-view/);
        assert.doesNotMatch(mainTag(r.text), /data-ov-view-open/, 'a product is not one offer');
        // The comparison's layout comes with the product page (deal-cards.css), not with the home's budgeted deals.css.
        assert.match(r.text, /<link rel="stylesheet" href="[^"]*css\/deal-cards\.css[^"]*">/);
        const cssOf = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'css', f), 'utf8');
        assert.ok(cssOf('deal-cards.css').includes('table.compare tbody tr { display: grid;'));
        assert.ok(!cssOf('deals.css').includes('.compare-views'), 'the home page does not carry the comparison rules');
    });

    await check('an expired deal is still public: its page and cards keep the ref', async () => {
        const old = await t.submit(alice, { url: 'https://shop.example/toaster', title: 'Two-slot toaster', price: '19.00', currency: 'USD' });
        await db.prepare("UPDATE deal_offers SET status = 'expired', expired_at = ? WHERE id = ?").run(t.clock.now(), old.id);
        const r = await t.get(`/d/${old.slug}`);
        assert.ok(r.text.includes(`data-ov-view-count="deals:offer:${old.id}"`));
        assert.ok(mainTag(r.text).includes(` data-ov-view-open="deals:offer:${old.id}"`), 'its page still names it');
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
        assert.doesNotMatch(mainTag(r.text), /data-ov-view-open/, 'its <main> names nothing');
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
