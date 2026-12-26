'use strict';
/**
 * The site's own feed list (plan §10c feed coverage v2): GET /api/v1/feed/public serves the newest
 * active canonical offers through openvibe-shared/feed-source, so Network's one reader picks Deals
 * up with no change there. Disabled offers never appear; the list is public, ETag-cached.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { sourceItem } = require('./helpers/mocks');

(async () => {
    const t = await boot();
    try {
        const T0 = t.clock.now();
        // One visible offer, then a newer one the moderators disable before the feed is ever read.
        t.sources.put(sourceItem({
            id: 'itm_01K5FEED00000000000000B1', title: 'Espresso machine', url: 'https://coffee.example/espresso',
            retrievedAt: T0,
            fields: {
                price: '249.00', currency: 'EUR', list_price: '299.00', seller: 'Coffee Shop',
                image: 'https://coffee.example/img/espresso.jpg',
            },
        }));
        await t.ctx.importer.pull();
        t.clock.advance(t.HOUR);
        t.sources.put(sourceItem({
            id: 'itm_01K5FEED00000000000000B2', title: 'Disabled kettle', url: 'https://tea.example/kettle',
            retrievedAt: t.clock.now(),
            fields: { price: '39.99', currency: 'USD', image: 'https://tea.example/img/kettle.jpg' },
        }));
        await t.ctx.importer.pull();
        const listed = (await t.get('/api/v1/offers?sort=new')).json().offers;
        const espresso = listed.find((o) => o.title === 'Espresso machine');
        assert.ok(espresso, 'the espresso machine is a live offer');
        const disabled = listed.find((o) => o.title === 'Disabled kettle');
        assert.ok(disabled, 'the kettle is a live offer before it is disabled');
        await t.ctx.store.db.prepare("UPDATE deal_offers SET status = 'disabled' WHERE slug = ?").run(disabled.slug);

        await check('feed/public: newest active offer listed anonymously; disabled absent; ETag answers 304', async () => {
            const r = await t.get('/api/v1/feed/public');
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            const body = r.json();
            assert.strictEqual(body.site, 'deals');
            assert.strictEqual(body.items.length, 1, JSON.stringify(body.items.map((i) => i.id)));
            const [item] = body.items;
            assert.strictEqual(item.id, espresso.slug);
            assert.strictEqual(item.type, 'deal');
            assert.strictEqual(item.kind, 'deal');
            assert.strictEqual(item.title, 'Espresso machine');
            assert.strictEqual(item.url, `https://openvibe.deals/d/${item.id}`);
            assert.strictEqual(item.picture, 'https://coffee.example/img/espresso.jpg');
            assert.ok(Number.isFinite(Date.parse(item.at)), item.at);
            assert.ok(!r.text.includes('Disabled kettle'), 'disabled offers are not feed items');

            const etag = r.headers.get('etag');
            assert.ok(etag, 'an ETag rides the list (Network re-reads it every pass)');
            const again = await t.get('/api/v1/feed/public', { headers: { 'if-none-match': etag } });
            assert.strictEqual(again.status, 304);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { console.error(err); process.exitCode = 1; });
