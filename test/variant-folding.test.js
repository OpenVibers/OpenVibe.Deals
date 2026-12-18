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

        // Every variant has its own current observation; removing the $79 size leaves the $84 size's recorded price.
        const low = t.sources.items.find((i) => i.id === 'itm_01K5AAAAAAAAAAAAAAAAAAAAB1');
        t.sources.put({ ...low, removed: { at: new Date(T0).toISOString(), reason: 'size sold out' } });
        const removed = await t.ctx.importer.pull();
        assert.deepStrictEqual(removed.outcomes, { removed: 1 }, JSON.stringify(removed));
        const remaining = (await byStore('allbirds.com'))[0];
        assert.strictEqual(remaining.status, 'active');
        const afterRemove = await t.offerJson(remaining.slug);
        assert.strictEqual(afterRemove.latest_observation.price, '84.00', 'the still-available $84 size keeps its own observation');
        assert.match(remaining.description, /Sizes: 12\.5, 13, 14/);
        assert.doesNotMatch(remaining.description, /13\.5/);
        assert.strictEqual(afterRemove.sources.filter((x) => !x.removed_at).length, 3);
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
                url: `https://multi.example/products/city-loafer?size=${size}`,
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

    await check('different products sharing a title or a URL with another seller never merge', async () => {
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAE1', kind: 'offer', title: 'Classic Tee - Size M',
            url: 'https://distinct.example/product-one?size=M', retrievedAt: T0 - HOUR, fields: { price: '20.00', currency: 'USD', seller: 'Shop' } }));
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAE2', kind: 'offer', title: 'Classic Tee - Size M',
            url: 'https://distinct.example/product-two?size=M', retrievedAt: T0 - HOUR, fields: { price: '25.00', currency: 'USD', seller: 'Shop' } }));
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAE3', kind: 'offer', title: 'Same URL other seller - Size M',
            url: 'https://distinct.example/shared?size=M', retrievedAt: T0 - HOUR, fields: { price: '10.00', currency: 'USD', seller: 'Seller A' } }));
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAE4', kind: 'offer', title: 'Same URL other seller - Size M',
            url: 'https://distinct.example/shared?size=M', retrievedAt: T0 - HOUR, fields: { price: '12.00', currency: 'USD', seller: 'Seller B' } }));
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 4 }, JSON.stringify(s));
        const rows = await byStore('distinct.example');
        assert.strictEqual(rows.length, 4, 'products with different verified URLs or sellers stay distinct deals');
    });

    await check('a size present only in fields.url is persisted per source and recomputed on attach and removal', async () => {
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAF1', kind: 'offer', title: 'Field Gadget',
            url: 'https://field.example/gadget', retrievedAt: T0 - HOUR, fields: { url: 'https://field.example/gadget?size=A', price: '30.00', currency: 'USD', seller: 'Field Shop' } }));
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAF2', kind: 'offer', title: 'Field Gadget',
            url: 'https://field.example/gadget', retrievedAt: T0 - HOUR, fields: { url: 'https://field.example/gadget?size=B', price: '30.00', currency: 'USD', seller: 'Field Shop' } }));
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 1, attached: 1 }, JSON.stringify(s));
        let rows = await byStore('field.example');
        assert.strictEqual(rows.length, 1);
        assert.match(rows[0].description, /Sizes: A, B/);
        const saved = await t.ctx.store.db.prepare('SELECT source_size.variant_size, s.ref_id FROM deal_offer_sources s JOIN deal_offer_sources source_size ON source_size.id = s.id WHERE s.offer_id = ? ORDER BY s.ref_id').all(rows[0].id);
        assert.deepStrictEqual(saved.map((r) => r.variant_size), ['A', 'B'], 'each source persists its size');
        const first = t.sources.items.find((i) => i.id === 'itm_01K5AAAAAAAAAAAAAAAAAAAAF1');
        t.sources.put({ ...first, removed: { at: new Date(T0).toISOString(), reason: 'size gone' } });
        await t.ctx.importer.pull();
        rows = await byStore('field.example');
        assert.match(rows[0].description, /Sizes: B$/);
    });

    await check('verbatim sources keep their titles and links exactly as stated (no folding rewrite)', async () => {
        const raw = 'https://www.dealnews.com/products/buds/1.html?iref=rss&size=10';
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAH1', sourceKey: 'dealnews-daily', kind: 'offer',
            title: 'Noise Cancelling Buds - Size 10', url: raw, retrievedAt: T0 - HOUR,
            fields: { price: '49.00', currency: 'USD', seller: 'Best Buy' } }));
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 1 }, JSON.stringify(s));
        const rows = await t.ctx.store.db.prepare("SELECT o.* FROM deal_offers o JOIN deal_stores st ON st.id = o.store_id WHERE st.domain = 'dealnews.com'").all();
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].title, 'Noise Cancelling Buds - Size 10');
        assert.strictEqual(rows[0].url, raw);
        assert.ok(!/\n\nSizes:/.test(rows[0].description || ''), 'no sizes line is injected into a verbatim source');
    });


    await check('an ordinary variant never folds into or rewrites a protected verbatim deal; size refreshes stay protected', async () => {
        const raw = 'https://www.dealnews.com/products/buds/2.html?iref=rss&size=10';
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAJ1', sourceKey: 'dealnews-daily', kind: 'offer',
            title: 'Noise Cancelling Buds - Size 10', url: raw, retrievedAt: T0 - HOUR,
            fields: { price: '49.00', currency: 'USD', seller: 'Best Buy' } }));
        await t.ctx.importer.pull();
        const protectedDeal = await t.ctx.store.db.prepare("SELECT o.* FROM deal_offers o JOIN deal_stores st ON st.id = o.store_id WHERE st.domain = 'dealnews.com' AND o.url = ?").get(raw);
        assert.ok(protectedDeal);
        assert.ok(!/\n\nSizes:/.test(protectedDeal.description || ''));

        // An ordinary variant with the same product URL (base key) must create its own deal, not attach/rewrite.
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAJ2', kind: 'offer',
            title: 'Noise Cancelling Buds - Size 10', url: raw, retrievedAt: T0 - HOUR,
            fields: { price: '39.00', currency: 'USD', seller: 'Best Buy' } }));
        let s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 1 }, JSON.stringify(s));
        const untouched = await t.ctx.store.db.prepare('SELECT * FROM deal_offers WHERE id = ?').get(protectedDeal.id);
        assert.deepStrictEqual([untouched.title, untouched.url, untouched.description],
            [protectedDeal.title, protectedDeal.url, protectedDeal.description], 'the verbatim deal is untouched');
        assert.ok(!/\n\nSizes:/.test(untouched.description || ''));
        const protectedSources = await t.ctx.store.db.prepare('SELECT * FROM deal_offer_sources WHERE offer_id = ?').all(protectedDeal.id);
        assert.deepStrictEqual(protectedSources.map((x) => x.source_key), ['dealnews-daily']);
        assert.strictEqual((await t.ctx.store.db.prepare("SELECT COUNT(*) AS n FROM deal_price_observations WHERE offer_id = ?").get(protectedDeal.id)).n, 1, 'no ordinary observation lands on it');
        const variantDeal = await t.ctx.store.db.prepare("SELECT o.* FROM deal_offers o JOIN deal_stores st ON st.id = o.store_id WHERE st.domain = 'dealnews.com' AND o.url = ?").get('https://www.dealnews.com/products/buds/2.html?iref=rss');
        assert.ok(variantDeal && variantDeal.id !== protectedDeal.id);
        assert.match(variantDeal.description, /Sizes: 10$/);

        // Even an already-attached ordinary source (legacy) refreshing with a new size must not rewrite the verbatim
        // deal's title, link, size list or stored size.
        const legacyRaw = 'https://www.dealnews.com/products/buds/3.html?iref=rss&size=10';
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAJ3', sourceKey: 'dealnews-daily', kind: 'offer',
            title: 'Buds Three - Size 10', url: legacyRaw, retrievedAt: T0 - HOUR,
            fields: { price: '59.00', currency: 'USD', seller: 'Best Buy' } }));
        await t.ctx.importer.pull();
        const legacyProtected = await t.ctx.store.db.prepare("SELECT o.* FROM deal_offers o JOIN deal_stores st ON st.id = o.store_id WHERE st.domain = 'dealnews.com' AND o.url = ?").get(legacyRaw);
        assert.ok(legacyProtected);
        await t.ctx.store.db.prepare(`INSERT INTO deal_offer_sources (id, offer_id, kind, ref_service, ref_type, ref_id, ref_part, ref_revision, source_key, url, label, retrieved_at, variant_size, created_at, updated_at)
            VALUES (?, ?, 'sources_item', 'sources', 'item', ?, '', 1, 'shop-jsonld', ?, 'Buds Three - Size 10', ?, '10', ?, ?)`)
            .run('dos_01K5AAAAAAAAAAAAAAAAAAAAJ4', legacyProtected.id, 'itm_01K5AAAAAAAAAAAAAAAAAAAAJ4', legacyRaw, T0 - HOUR, T0, T0);
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAJ4', kind: 'offer',
            title: 'Buds Three - Size 10', url: legacyRaw, retrievedAt: T0 - HOUR, revision: 2,
            fields: { price: '55.00', currency: 'USD', seller: 'Best Buy' } }));
        await t.ctx.importer.pull();
        const stillProtected = await t.ctx.store.db.prepare('SELECT * FROM deal_offers WHERE id = ?').get(legacyProtected.id);
        assert.deepStrictEqual([stillProtected.title, stillProtected.url, stillProtected.description],
            [legacyProtected.title, legacyProtected.url, legacyProtected.description]);
        const legacyRow = await t.ctx.store.db.prepare("SELECT variant_size, url FROM deal_offer_sources WHERE ref_id = 'itm_01K5AAAAAAAAAAAAAAAAAAAAJ4'").get();
        assert.deepStrictEqual([legacyRow.variant_size, legacyRow.url], ['10', legacyRaw], 'size and URL are not rewritten on a protected deal');
    });

    await check('a new revision drops removed parts and clears obsolete size/URL fields from the listing and price', async () => {
        const base = 'https://drop.example/products/boot';
        const mk = (rev, offers, retrievedAt) => sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAK1', kind: 'product', title: 'Dropped Size Boot', url: base, revision: rev,
            retrievedAt, fields: { offers } });
        t.sources.put(mk(1, [
            { price: '40.00', currency: 'USD', availability: 'InStock', url: `${base}?size=S` },
            { price: '100.00', currency: 'USD', availability: 'InStock', url: `${base}?size=M` },
        ], T0 - HOUR));
        let s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 1, attached: 1 }, JSON.stringify(s));
        let rows = await byStore('drop.example');
        assert.strictEqual(rows.length, 1);
        assert.match(rows[0].description, /Sizes: M, S/);
        assert.strictEqual((await t.offerJson(rows[0].slug)).latest_observation.price, '40.00');

        t.sources.put(mk(2, [{ price: '100.00', currency: 'USD', availability: 'InStock', url: `${base}?size=M` }], T0 - HOUR + 1000));
        s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { updated: 1 }, JSON.stringify(s));
        rows = await byStore('drop.example');
        const sources = await t.ctx.store.db.prepare('SELECT ref_part, removed_at, variant_size FROM deal_offer_sources WHERE offer_id = ? ORDER BY ref_part').all(rows[0].id);
        assert.strictEqual(sources.filter((x) => x.removed_at == null).length, 1, 'the dropped size source is no longer active');
        assert.ok(sources.some((x) => /size=S$/.test(x.ref_part) && x.removed_at != null), 'the dropped part is marked removed');
        assert.match(rows[0].description, /Sizes: M$/);
        assert.ok(!/Sizes:.*\bS\b/.test(rows[0].description));
        assert.strictEqual((await t.offerJson(rows[0].slug)).latest_observation.price, '100.00', 'the removed size no longer wins the price');

        // Clearing a size on an existing single-offer source clears the stored size and URL and removes the sizes line.
        const clearedUrl = 'https://cleared.example/lamp';
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAK2', kind: 'offer', title: 'Cleared Size Lamp',
            url: clearedUrl, retrievedAt: T0 - HOUR, fields: { url: `${clearedUrl}?size=X`, price: '20.00', currency: 'USD', seller: 'Lamp Shop' } }));
        s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 1 }, JSON.stringify(s));
        let cleared = (await byStore('cleared.example'))[0];
        assert.match(cleared.description, /Sizes: X$/);
        let saved = await t.ctx.store.db.prepare("SELECT variant_size, url FROM deal_offer_sources WHERE ref_id = 'itm_01K5AAAAAAAAAAAAAAAAAAAAK2'").get();
        assert.deepStrictEqual([saved.variant_size, saved.url], ['X', `${clearedUrl}?size=X`]);

        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAK2', kind: 'offer', title: 'Cleared Size Lamp',
            url: clearedUrl, retrievedAt: T0 - HOUR + 2000, revision: 2,
            fields: { price: '21.00', currency: 'USD', seller: 'Lamp Shop' } }));
        s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { updated: 1 }, JSON.stringify(s));
        cleared = (await byStore('cleared.example'))[0];
        saved = await t.ctx.store.db.prepare("SELECT variant_size, url FROM deal_offer_sources WHERE ref_id = 'itm_01K5AAAAAAAAAAAAAAAAAAAAK2'").get();
        assert.deepStrictEqual([saved.variant_size, saved.url], [null, clearedUrl], 'stored size cleared and URL updated');
        assert.ok(!/\n\nSizes:/.test(cleared.description || ''), 'no stale size remains in the listing');
        assert.strictEqual((await t.offerJson(cleared.slug)).latest_observation.price, '21.00');
    });

    await check('variant price reads pick an eligible comparable variant, never a cheaper sold-out or other-currency one', async () => {
        const base = 'https://reads.example/products/coat';
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAL1', kind: 'product', title: 'Reads Coat', url: base, retrievedAt: T0 - HOUR,
            fields: { offers: [
                { price: '10.00', currency: 'EUR', availability: 'InStock', url: `${base}?size=L` },
                { price: '70.00', currency: 'USD', availability: 'InStock', url: `${base}?size=M` },
                { price: '50.00', currency: 'USD', availability: 'SoldOut', url: `${base}?size=S` },
            ] } }));
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 1, attached: 2 }, JSON.stringify(s));
        const offer = (await byStore('reads.example'))[0];
        const single = await t.ctx.reads.latestObservation([offer.id]);
        assert.deepStrictEqual([single.price_num, single.currency], [70, 'USD'], 'one-offer read');
        const batch = await t.ctx.reads.latestObservations([[offer.id]]);
        assert.deepStrictEqual([batch[0].price_num, batch[0].currency], [70, 'USD'], 'batched read');
        const json = await t.offerJson(offer.slug);
        assert.deepStrictEqual([json.latest_observation.price, json.latest_observation.currency], ['70.00', 'USD']);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
