'use strict';
/**
 * Public pages below the home say where they sit and name the site's feeds, and a deal's and a product's relatives are in
 * the HTML the server sends (the owner, 12-27: pages say what they belong to; related things link across sites; easy to
 * read for a program).
 *   node test/pages-say-where-they-sit.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const audit = require('openvibe-shared/crawler-readability');
const { RELATED_WAIT_MS } = require('../server/http/pages');

// What the public Search Fabric answers for a deal's title: rows on other sites, one here, one private.
const ROWS = [
    { url: 'https://openvibe.video/watch?v=drone', title: 'A drone on a stream', type: 'vod', snippet: 'The flight, live.' },
    { url: 'https://openvibe.community/p/drone-thread', title: 'A thread about the drone', type: 'thread' },
    { url: 'https://openvibe.wiki/Drone', title: 'Drone', type: 'wiki' },
    { url: 'https://openvibe.deals/d/mini-drone-with-camera', title: 'This deal again', type: 'deal' },
    { url: 'https://openvibe.pics/p/1?token=abc', title: 'A private picture', type: 'pic' },
];

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const asked = [];
    t.ctx.relatedFetch = async (url) => { asked.push(url); return { ok: true, json: async () => ({ results: ROWS }) }; };
    try {
        await check('a deal, filed under a category and a shop', async () => {
            const deal = await t.submit(alice, { url: 'https://gadgets.example/drone', title: 'Mini drone with camera', price: '79.00', currency: 'USD', condition: 'new', availability: 'in_stock', store_name: 'Gadgets Inc' });
            await t.ctx.store.db.prepare('UPDATE deal_offers SET category = ?, seller = ? WHERE id = ?').run('Exercise equipment', 'Gadgets Inc', deal.id);
            t.deal = deal;
            const { product } = await t.ctx.catalog.resolve({ name: 'Mini drone with camera', gtin: '0123456789012' });
            t.product = product;
        });

        const pages = [
            ['/c', ['Deals', 'Categories']],
            ['/c/exercise-equipment', ['Deals', 'Categories', 'Exercise equipment']],
            ['/at', ['Deals', 'Shops']],
            ['/at/gadgets-inc', ['Deals', 'Shops', 'Gadgets Inc']],
            ['/s/gadgets.example', ['Deals', 'Gadgets Inc']],
            ['/updates', ['Deals', 'What shipped']],
        ];
        for (const [path, names] of pages) {
            await check(path + ' carries its trail as BreadcrumbList and names the feeds', async () => {
                const r = await t.get(path);
                assert.strictEqual(r.status, 200, path + ': ' + r.text.slice(0, 300));
                assert.match(r.text, /<nav class="ov-breadcrumbs" aria-label="Breadcrumb">/, path + ' shows its trail');
                assert.match(r.text, /<link rel="alternate" type="application\/rss\+xml"/, path + ' names the RSS feed');
                assert.match(r.text, /<link rel="alternate" type="application\/atom\+xml"/, path + ' names the Atom feed');
                const ld = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
                const nodes = ld.flatMap((n) => (Array.isArray(n['@graph']) ? n['@graph'] : [n]));
                const crumbs = nodes.find((n) => n['@type'] === 'BreadcrumbList');
                assert.ok(crumbs, path + ' carries a BreadcrumbList');
                assert.deepStrictEqual(crumbs.itemListElement.map((i) => i.name), names);
                assert.strictEqual(crumbs.itemListElement[crumbs.itemListElement.length - 1].item, 'https://openvibe.deals' + path);
                const problems = audit.page(r.text, { url: 'https://openvibe.deals' + path, type: 'page' }).problems.map((p) => p.code);
                for (const code of ['no-breadcrumbs', 'no-feed-link', 'no-structured-data']) assert.ok(!problems.includes(code), path + ' is not named for ' + code);
            });
        }

        for (const [kind, path, q] of [['deal', '/d/' + t.deal.slug, 'Mini%20drone%20with%20camera'], ['product', '/p/' + t.product.slug, 'Mini%20drone%20with%20camera']]) {
            await check('a ' + kind + ' links to what else OpenVibe has on it, in the HTML', async () => {
                const r = await t.get(path);
                assert.strictEqual(r.status, 200, r.text.slice(0, 300));
                const section = r.text.match(/<section class="ovrl" data-ov-related data-ov-ssr[\s\S]*?<\/section>/);
                assert.ok(section, 'the relatives are in the HTML the server sends');
                assert.strictEqual((section[0].match(/<li>/g) || []).length, 3, 'three rows on other sites');
                for (const href of ['https://openvibe.video/watch?v=drone', 'https://openvibe.community/p/drone-thread', 'https://openvibe.wiki/Drone']) assert.ok(section[0].includes('href="' + href + '"'), 'links to ' + href);
                assert.ok(!section[0].includes('href="https://openvibe.deals'), 'never a card for this site');
                assert.ok(!section[0].includes('token='), 'never a link carrying a secret');
                assert.ok(!r.text.includes('class="dl-related"'), 'the empty place the browser used to fill is gone');
                assert.strictEqual((r.text.match(/data-ov-related/g) || []).length, 1, 'one place for the relatives, not two');
                assert.match(r.text, /<link id="ov-related-css" rel="stylesheet" href="[^"]*\/shared\/ov-related\.css/);
                assert.ok(asked.some((u) => u.startsWith('https://openvibe.network/api/frame/query?q=' + q)), 'the rows come from the public Search Fabric');
                const problems = audit.page(r.text, { url: 'https://openvibe.deals' + path, type: kind === 'deal' ? 'product' : 'page' }).problems.map((p) => p.code);
                assert.ok(!problems.includes('no-related-links'), 'the main content links to another OpenVibe site');
            });
        }

        await check('a deal with nothing to show prints no empty section and leaves the place to the browser', async () => {
            t.ctx.relatedFetch = async () => ({ ok: true, json: async () => ({ results: [] }) });
            // A second deal, so the answer for the first is not the one kept for a minute.
            const kettle = await t.submit(alice, { url: 'https://gadgets.example/kettle', title: 'Steel kettle', price: '19.00', currency: 'USD', condition: 'new', availability: 'in_stock', store_name: 'Gadgets Inc' });
            const r = await t.get('/d/' + kettle.slug);
            assert.strictEqual(r.status, 200);
            assert.ok(!r.text.includes('data-ov-ssr') && !r.text.includes('class="ovrl"'), 'no empty section');
            assert.match(r.text, /<section class="dl-related" data-ov-related data-q="Steel kettle"/, 'the browser still has its place');
        });

        // A product with one offer, either way Search answers: its heading and its offer stay, and exactly one place for
        // the relatives is printed: the server's rows when there are some, else the empty place the browser fills.
        for (const [answer, results] of [['no rows', []], ['rows', ROWS]]) {
            await check('product-empty-related-browser-place: a product with one offer and ' + answer + ' from Search keeps one place for its relatives', async () => {
                const name = 'Cordless hand vacuum ' + (results.length ? 'with rows' : 'without rows');
                const offer = await t.submit(alice, { url: 'https://gadgets.example/vacuum-' + results.length, title: name + ' deal', price: '59.00', currency: 'USD', seller: 'Gadgets Inc', product_name: name });
                assert.ok(offer.product_id, 'the offer is filed under a product');
                const product = await t.ctx.catalog.product(offer.product_id);
                t.ctx.relatedFetch = async () => ({ ok: true, json: async () => ({ results }) });
                const r = await t.get('/p/' + product.slug);
                assert.strictEqual(r.status, 200, r.text.slice(0, 300));
                assert.ok(r.text.includes('<h1>' + product.name + '</h1>'), 'the heading stays');
                assert.ok(r.text.includes('href="/d/' + offer.slug + '"'), 'the offer stays');
                assert.strictEqual((r.text.match(/data-ov-related/g) || []).length, 1, 'exactly one place for the relatives');
                if (results.length) {
                    assert.match(r.text, /<section class="ovrl" data-ov-related data-ov-ssr/, 'the server\'s rows');
                    assert.ok(!r.text.includes('class="dl-related"'), 'no empty place beside the rows');
                } else {
                    assert.ok(!r.text.includes('data-ov-ssr') && !r.text.includes('class="ovrl"'), 'no empty section');
                    assert.ok(r.text.includes('<section class="dl-related" data-ov-related data-q="' + product.name + '" data-site="openvibe.deals" data-limit="6"></section>'), 'the browser has its place');
                }
            });
        }

        // A slow Network must not make a deal or product page slow: on a cache miss the page gives Search at most
        // RELATED_WAIT_MS (Shared's own default, 800 ms, held an uncached page nearly a second), then leaves the place to
        // the browser. The stand-in never answers; it notes when the page gave up on it.
        for (const [kind, make] of [
            ['deal', async () => '/d/' + (await t.submit(alice, { url: 'https://gadgets.example/lamp', title: 'Desk lamp with clamp', price: '24.00', currency: 'USD', condition: 'new', availability: 'in_stock', store_name: 'Gadgets Inc' })).slug],
            ['product', async () => '/p/' + (await t.ctx.catalog.resolve({ name: 'Folding bike pump', gtin: '0123456789029' })).product.slug],
        ]) {
            await check('a ' + kind + ' page waits at most ' + RELATED_WAIT_MS + ' ms for a Search that does not answer', async () => {
                const path = await make();
                const gaveUp = [];
                t.ctx.relatedFetch = (url, { signal } = {}) => {
                    const asked = Date.now();
                    return new Promise((resolve, reject) => signal.addEventListener('abort', () => { gaveUp.push(Date.now() - asked); reject(new Error('aborted')); }));
                };
                const r = await t.get(path);
                assert.strictEqual(r.status, 200, r.text.slice(0, 300));
                assert.strictEqual(gaveUp.length, 1, 'the page asked Search once and gave up on it');
                assert.ok(gaveUp[0] < 500, 'gave up after ' + gaveUp[0] + ' ms, not Shared\'s 800');
                assert.ok(!r.text.includes('data-ov-ssr'), 'no section from a Search that did not answer');
                assert.match(r.text, new RegExp('<section class="dl-related" data-ov-related data-q="' + (kind === 'deal' ? 'Desk lamp with clamp' : 'Folding bike pump') + '"'), 'the browser still has its place');
            });
        }
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
