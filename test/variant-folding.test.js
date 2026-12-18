'use strict';
/**
 * Product size variants imported from Sources fold into one deal (same store, product title and handle):
 * the deal lists every size and keeps the lowest stated variant price.
 */
const assert = require('assert');
const { boot, check, done, HOUR } = require('./helpers/boot');
const { sourceItem } = require('./helpers/mocks');

(async () => {
    const t = await boot();
    const T0 = t.clock.now();
    const byStore = async (domain) => await t.ctx.store.db.prepare(`SELECT o.* FROM deal_offers o JOIN deal_stores st ON st.id = o.store_id
        WHERE st.domain = ? ORDER BY o.created_at, o.seq`).all(domain);

    await check('four product size variants fold into one deal listing its sizes at the lowest price', async () => {
        const sizes = ['14', '13.5', '13', '12.5'];
        const prices = ['84.00', '79.00', '84.00', '84.00'];
        for (let i = 0; i < sizes.length; i++) {
            const size = sizes[i];
            const url = `https://www.allbirds.com/products/mens-varsity-airy-blizzard?size=${size}`;
            t.sources.put(sourceItem({
                id: `itm_01K5AAAAAAAAAAAAAAAAAAAAB${i}`, kind: 'product',
                title: `Men's Varsity Airy - Blizzard (Blizzard Sole) - Size ${size}`, url, retrievedAt: T0 - HOUR,
                summary: 'Our retro-inspired Varsity gets a breath of fresh air.',
                fields: { brand: 'Allbirds', gtin: '00012345678905', offers: [{ price: prices[i], currency: 'USD', availability: 'InStock', url }] },
            }));
        }
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 1, attached: 3 }, JSON.stringify(s));
        const rows = await byStore('allbirds.com');
        assert.strictEqual(rows.length, 1, 'one deal for the four size variants');
        const offer = rows[0];
        assert.strictEqual(offer.title, "Men's Varsity Airy - Blizzard (Blizzard Sole)");
        assert.strictEqual(offer.url, 'https://www.allbirds.com/products/mens-varsity-airy-blizzard');
        assert.match(offer.description, /Sizes: 12\.5, 13, 13\.5, 14/);
        const json = await t.offerJson(offer.slug);
        assert.strictEqual(json.latest_observation.price, '79.00', 'the lowest price among the variants is kept');
        assert.strictEqual(json.sources.length, 4, 'all four variant sources attach to the one deal');
        assert.strictEqual(json.sources.filter((x) => !x.removed_at).length, 4);
        const product = await t.ctx.catalog.product(offer.product_id);
        assert.strictEqual(product.name, "Men's Varsity Airy - Blizzard (Blizzard Sole)");
        const page = await t.get(`/d/${offer.slug}`);
        assert.strictEqual(page.status, 200);
        assert.match(page.text, /Sizes: 12\.5, 13, 13\.5, 14/);

        // Replaying the same four items changes nothing.
        await t.ctx.store.db.prepare("UPDATE deals_ingest_cursor SET cursor = 0 WHERE name = 'sources.deals.after'").run();
        const replay = await t.ctx.importer.pull();
        assert.deepStrictEqual(replay.outcomes, { unchanged: 4 }, JSON.stringify(replay));
        assert.strictEqual((await byStore('allbirds.com')).length, 1);
    });

    await check('offer-kind size variants fold by the same store, title and handle rules', async () => {
        const sizes = ['8', '8.5', '9', '9.5'];
        for (let i = 0; i < sizes.length; i++) {
            const size = sizes[i];
            const url = `https://shop.example/sneaker?variant=1&size=${size}`;
            t.sources.put(sourceItem({
                id: `itm_01K5AAAAAAAAAAAAAAAAAAAAC${i}`, kind: 'offer',
                title: `Trail Runner - Size ${size}`, url, retrievedAt: T0 - HOUR,
                fields: { price: '120.00', currency: 'USD', availability: 'InStock', seller: 'Shop' },
            }));
        }
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 1, attached: 3 }, JSON.stringify(s));
        const rows = await byStore('shop.example');
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].title, 'Trail Runner');
        assert.match(rows[0].description, /Sizes: 8, 8\.5, 9, 9\.5/);
        assert.strictEqual(rows[0].url, 'https://shop.example/sneaker?variant=1');
    });

    await check('one product item with several size offers also folds into one deal', async () => {
        const sizes = ['9', '9.5', '10', '10.5'];
        t.sources.put(sourceItem({
            id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAD1', kind: 'product', title: 'City Loafer', url: 'https://multi.example/products/city-loafer',
            retrievedAt: T0 - HOUR, fields: { brand: 'Multi', offers: sizes.map((size, i) => ({
                price: ['60.00', '55.00', '60.00', '60.00'][i], currency: 'USD', availability: 'InStock',
                url: `https://multi.example/products/city-loafer?variant=${size}&size=${size}`,
            })) },
        }));
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 1, attached: 3 }, JSON.stringify(s));
        const rows = await byStore('multi.example');
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].title, 'City Loafer');
        assert.match(rows[0].description, /Sizes: 9, 9\.5, 10, 10\.5/);
        const json = await t.offerJson(rows[0].slug);
        assert.strictEqual(json.latest_observation.price, '55.00');
        assert.strictEqual(json.sources.length, 4);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
