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
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
