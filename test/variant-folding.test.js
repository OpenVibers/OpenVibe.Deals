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


    await check('stale revisions cannot remove current sizes; a newer restock restores dropped ones and keeps moderation removals', async () => {
        const base = 'https://restock.example/products/jacket';
        const item = (rev, offers, retrievedAt) => sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAN1', kind: 'product', title: 'Restock Jacket', url: base,
            revision: rev, retrievedAt, fields: { offers } });
        const M = { price: '100.00', currency: 'USD', availability: 'InStock', url: `${base}?size=M` };
        const S = { price: '40.00', currency: 'USD', availability: 'InStock', url: `${base}?size=S` };
        t.sources.put(item(5, [M, S], T0 - HOUR));
        let out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { created: 1, attached: 1 }, JSON.stringify(out));
        let deal = (await byStore('restock.example'))[0];
        assert.match(deal.description, /Sizes: M, S/);

        // Revision 6 drops S.
        t.sources.put(item(6, [M], T0 - HOUR + 1000));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { updated: 1 }, JSON.stringify(out));
        let rows = await t.ctx.store.db.prepare('SELECT ref_part, removed_at, removed_reason, ref_revision FROM deal_offer_sources WHERE offer_id = ? ORDER BY ref_part').all(deal.id);
        assert.ok(rows.some((r) => /size=S$/.test(r.ref_part) && r.removed_at != null && r.removed_reason === 'no longer stated by the source item'));
        const activeAfterDrop = rows.filter((r) => r.removed_at == null).length;
        assert.strictEqual(activeAfterDrop, 1);
        deal = await t.ctx.reads.get(deal.id);
        assert.match(deal.description, /Sizes: M$/);

        // A stale replay of revision 5 (still naming S) must neither remove M nor resurrect or remove anything.
        t.sources.put(item(5, [M, S], T0 - HOUR - 1000));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { unchanged: 2 }, JSON.stringify(out));
        rows = await t.ctx.store.db.prepare('SELECT ref_part, removed_at FROM deal_offer_sources WHERE offer_id = ? ORDER BY ref_part').all(deal.id);
        assert.strictEqual(rows.filter((r) => r.removed_at == null).length, 1, 'the current size is still active after the stale replay');
        deal = (await byStore('restock.example'))[0];
        assert.match(deal.description, /Sizes: M$/);

        // Revision 7 restores S: the auto-dropped row comes back and the price uses it again.
        t.sources.put(item(7, [M, S], T0 - HOUR + 2000));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { updated: 2 }, JSON.stringify(out));
        rows = await t.ctx.store.db.prepare('SELECT ref_part, removed_at FROM deal_offer_sources WHERE offer_id = ? ORDER BY ref_part').all(deal.id);
        assert.strictEqual(rows.filter((r) => r.removed_at == null).length, 2, 'the restocked size is active again');
        deal = (await byStore('restock.example'))[0];
        assert.match(deal.description, /Sizes: M, S/);
        assert.strictEqual((await t.offerJson(deal.slug)).latest_observation.price, '40.00');

        // An independently removed source (moderation/takedown) is never restored by a later revision.
        await t.ctx.store.db.prepare("UPDATE deal_offer_sources SET removed_at = ?, removed_reason = 'moderation removal' WHERE offer_id = ? AND ref_part LIKE '%size=S'").run(T0, deal.id);
        t.sources.put(item(8, [M, S], T0 - HOUR + 3000));
        out = await t.ctx.importer.pull();
        assert.ok(out.outcomes.updated === 1, JSON.stringify(out));
        const mRow = await t.ctx.store.db.prepare("SELECT removed_at FROM deal_offer_sources WHERE offer_id = ? AND ref_part LIKE '%size=S'").get(deal.id);
        assert.ok(mRow.removed_at != null, 'a moderation removal stays removed');
    });

    await check('merged detail and batch/feed reads pick the same eligible comparable offer', async () => {
        const source = (id, title, url, price, availability, retrievedAt) => sourceItem({ id, kind: 'product', title, url, retrievedAt,
            fields: { offers: [{ price, currency: 'USD', availability, url: `${url}?size=M` }] } });
        const dom = 'mergefeed.example';
        t.sources.put(source('itm_01K5AAAAAAAAAAAAAAAAAAAAP1', 'Soldout Jacket', `https://${dom}/products/a`, '50.00', 'SoldOut', T0));
        t.sources.put(source('itm_01K5AAAAAAAAAAAAAAAAAAAAP2', 'Available Jacket', `https://${dom}/products/b`, '80.00', 'InStock', T0 - HOUR));
        const out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { created: 2 }, JSON.stringify(out));
        const rows = await byStore(dom);
        const a = rows.find((r) => r.title === 'Soldout Jacket');
        const b = rows.find((r) => r.title === 'Available Jacket');
        assert.ok(a && b);
        await t.ctx.store.db.prepare('UPDATE deal_offers SET merged_into = ? WHERE id = ?').run(a.id, b.id);
        const detail = await t.offerJson(a.slug);
        assert.deepStrictEqual([detail.latest_observation.price, detail.latest_observation.currency], ['80.00', 'USD'], 'detail read picks the eligible offer');
        const batch = await t.ctx.reads.latestObservations([[a.id, b.id]]);
        assert.deepStrictEqual([batch[0].price, batch[0].currency], ['80.00', 'USD'], 'batched feed read picks the same eligible offer');
        const [view] = await t.ctx.publication.offerViews([a]);
        assert.deepStrictEqual([view.latest.price, view.latest.currency], ['80.00', 'USD'], 'a card/feed view uses the batched read');
        const [card] = await t.ctx.publication.cardViews([a]);
        assert.deepStrictEqual([card.latest.price, card.latest.currency], ['80.00', 'USD']);
    });

    await check('sold-out observations stay in raw history but do not drive badges or alerts', async () => {
        const watcher = t.network.addUser('signalswatcher');
        await t.get('/watches', { as: watcher, form: { kind: 'keyword', query: 'Signals Gadget' } });
        await t.get('/watches', { as: watcher, form: { kind: 'price_below', query: 'Signals Gadget', max_price: '60', currency: 'USD' } });
        const before = (await t.events('deals.watch.matched')).length;
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAQ1', title: 'Signals Gadget', url: 'https://signals.example/gadget',
            retrievedAt: T0 - HOUR, fields: { price: '40.00', currency: 'USD', availability: 'SoldOut', list_price: '80.00' } }));
        await t.ctx.importer.pull();
        const offer = await t.ctx.store.db.prepare("SELECT * FROM deal_offers WHERE url = 'https://signals.example/gadget'").get();
        assert.ok(offer);
        assert.strictEqual(offer.deal_reason, null, 'a sold-out price does not create a list-price or price-drop badge');
        assert.strictEqual((await t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM deal_price_observations WHERE offer_id = ?').get(offer.id)).n, 1, 'raw history keeps the observation');
        assert.strictEqual((await t.events('deals.watch.matched')).length, before, 'no watcher alert fires for a sold-out observation');

        // A later eligible observation of the same item still alerts and keeps its raw history beside the sold-out one.
        t.clock.advance(HOUR);
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAQ1', title: 'Signals Gadget', url: 'https://signals.example/gadget',
            revision: 2, retrievedAt: t.clock.now(), fields: { price: '40.00', currency: 'USD', availability: 'InStock' } }));
        await t.ctx.importer.pull();
        assert.ok((await t.events('deals.watch.matched')).length > before, 'an eligible observation still alerts');
        assert.strictEqual((await t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM deal_price_observations WHERE offer_id = ?').get(offer.id)).n, 2);
    });

    await check('removing the last in-stock size does not revive a sold-out size’s old saving as a badge', async () => {
        const base = 'https://sold-out-badge.example/products/shoe';
        const mk = (id, size, price, list, rev = 1, availability = 'InStock') => sourceItem({ id, kind: 'offer', title: `Stock Shoe - Size ${size}`,
            url: `${base}?size=${size}`, retrievedAt: T0 - HOUR + rev * 1000, revision: rev,
            fields: { price, currency: 'USD', list_price: list, availability, seller: 'Stock Shop' } });
        const M = 'itm_01K5AAAAAAAAAAAAAAAAAAAAZ1', S = 'itm_01K5AAAAAAAAAAAAAAAAAAAAZ2';
        t.sources.put(mk(S, 'S', '80.00', '160.00'));
        t.sources.put(mk(M, 'M', '100.00', '200.00'));
        let out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { created: 1, attached: 1 }, JSON.stringify(out));
        let deal = (await byStore('sold-out-badge.example'))[0];
        assert.strictEqual(deal.deal_reason, 'list_price');
        // S sells out (its old InStock list-price observation stays in history); M is still the eligible display.
        t.sources.put(mk(S, 'S', '80.00', '160.00', 2, 'SoldOut'));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { updated: 1 }, JSON.stringify(out));
        deal = (await byStore('sold-out-badge.example'))[0];
        assert.strictEqual(deal.deal_reason, 'list_price', 'M still carries its eligible saving');
        // Remove the last in-stock size M: the fallback display is sold-out S and must not revive its old saving.
        const mItem = t.sources.items.find((i) => i.id === M);
        t.sources.put({ ...mItem, removed: { at: new Date(t.clock.now()).toISOString(), reason: 'last one gone' } });
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { removed: 1 }, JSON.stringify(out));
        deal = (await byStore('sold-out-badge.example'))[0];
        assert.strictEqual(deal.deal_reason, null, 'a sold-out fallback never badges the deal from its older savings');
        assert.strictEqual((await t.offerJson(deal.slug)).latest_observation.availability, 'sold_out');
    });

    await check('a base-URL collision keeps each row on its priced source link instead of attaching a variant mismatch', async () => {
        const base = 'https://collision.example/products/jacket';
        // Another offer (different seller) already owns the common base URL.
        await t.submit(t.network.addUser('collisionposter'), { url: base, title: 'Collision Jacket elsewhere', price: '99', currency: 'USD' });
        const mk = (id, size, price) => sourceItem({ id, kind: 'product', title: 'Collision Jacket', url: base, retrievedAt: T0 - HOUR,
            fields: { offers: [{ price, currency: 'USD', availability: 'InStock', url: `${base}?size=${size}`, seller: 'Collision Shop' }] } });
        t.sources.put(mk('itm_01K5AAAAAAAAAAAAAAAAAAAAR1', 'L', '30.00'));
        let out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { created: 1 }, JSON.stringify(out));
        t.sources.put(mk('itm_01K5AAAAAAAAAAAAAAAAAAAAR2', 'S', '20.00'));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { created: 1 }, JSON.stringify(out), 'the second variant does not fold onto a SKU link that cannot move to the base URL');
        const rows = await t.ctx.store.db.prepare("SELECT o.* FROM deal_offers o JOIN deal_stores st ON st.id = o.store_id WHERE st.domain = 'collision.example' AND o.seller = 'Collision Shop' ORDER BY o.url").all();
        assert.strictEqual(rows.length, 2);
        assert.deepStrictEqual(rows.map((r) => r.url).sort(), [`${base}?size=L`, `${base}?size=S`].sort());
        for (const row of rows) {
            const json = await t.offerJson(row.slug);
            assert.match(row.url, /size=[LS]$/);
            assert.ok(json.sources.every((s) => /size=[LS]$/.test(s.url)), 'the displayed source link matches the priced variant');
        }
    });


    await check('a delayed older revision cannot restore a dropped size, but a same-revision refresh still updates', async () => {
        const base = 'https://delayed.example/products/boot';
        const mk = (rev, offers, retrievedAt) => sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAT1', kind: 'product', title: 'Delayed Boot', url: base,
            revision: rev, retrievedAt, fields: { offers } });
        const M = { price: '100.00', currency: 'USD', availability: 'InStock', url: `${base}?size=M` };
        const S = { price: '30.00', currency: 'USD', availability: 'InStock', url: `${base}?size=S` };
        t.sources.put(mk(5, [M, S], T0 - HOUR));
        let out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { created: 1, attached: 1 }, JSON.stringify(out));
        let deal = (await byStore('delayed.example'))[0];
        assert.match(deal.description, /Sizes: M, S/);

        // Revision 7 drops S (its row last seen at r5); the delayed revision 6 must not restore it or overwrite M.
        t.sources.put(mk(7, [M], T0 - HOUR + 1000));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { updated: 1 }, JSON.stringify(out));
        let rows = await t.ctx.store.db.prepare('SELECT ref_part, removed_at FROM deal_offer_sources WHERE offer_id = ? ORDER BY ref_part').all(deal.id);
        assert.strictEqual(rows.filter((r) => r.removed_at == null).length, 1);
        assert.match((await t.ctx.reads.get(deal.id)).description, /Sizes: M$/);

        t.sources.put(mk(6, [M, S], T0 - HOUR + 500));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { unchanged: 2 }, JSON.stringify(out));
        rows = await t.ctx.store.db.prepare('SELECT ref_part, removed_at, ref_revision FROM deal_offer_sources WHERE offer_id = ? ORDER BY ref_part').all(deal.id);
        assert.strictEqual(rows.filter((r) => r.removed_at == null).length, 1, 'delayed revision 6 did not restore S');
        deal = await t.ctx.reads.get(deal.id);
        assert.match(deal.description, /Sizes: M$/);
        assert.strictEqual((await t.offerJson(deal.slug)).latest_observation.price, '100.00', 'stale r6 price did not win');

        // A valid same-revision refresh (newer retrieved_at at r7) still records a fresh observation.
        t.clock.advance(1000);
        t.sources.put(mk(7, [M], t.clock.now()));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { refreshed: 1 }, JSON.stringify(out));
        const obs = await t.ctx.store.db.prepare('SELECT observed_at FROM deal_price_observations WHERE offer_id = ? ORDER BY seq DESC LIMIT 1').get(deal.id);
        assert.strictEqual(Number(obs.observed_at), t.clock.now());
    });

    await check('price badges compare a variant source with itself, not another size of the same deal', async () => {
        const base = 'https://badges.example/products/coat';
        const mk = (id, size, price, rev = 1) => sourceItem({ id, kind: 'offer', title: `Badge Coat - Size ${size}`,
            url: `${base}?size=${size}`, retrievedAt: T0 - HOUR, revision: rev,
            fields: { price, currency: 'USD', availability: 'InStock', seller: 'Badge Shop' } });
        t.sources.put(mk('itm_01K5AAAAAAAAAAAAAAAAAAAAU1', 'M', '80.00'));
        t.sources.put(mk('itm_01K5AAAAAAAAAAAAAAAAAAAAU2', 'S', '50.00'));
        let out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { created: 1, attached: 1 }, JSON.stringify(out));
        let deal = (await byStore('badges.example'))[0];
        assert.strictEqual(deal.deal_reason, null, 'first observations of two sizes are not a price drop');

        // The same variant's own price dropping now is a price_drop badge.
        t.clock.advance(1000);
        t.sources.put(mk('itm_01K5AAAAAAAAAAAAAAAAAAAAU2', 'S', '45.00', 2));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { updated: 1 }, JSON.stringify(out));
        deal = (await byStore('badges.example'))[0];
        assert.strictEqual(deal.deal_reason, 'price_drop');
    });


    await check('badges and price history follow the displayed variant, not whichever size refreshed last', async () => {
        const base = 'https://tied.example/products/boot';
        const mk = (id, size, price, rev = 1, extra = {}) => sourceItem({ id, kind: 'offer', title: `Tied Boot - Size ${size}`,
            url: `${base}?size=${size}`, retrievedAt: T0 - HOUR + rev * 1000, revision: rev,
            fields: { price, currency: 'USD', availability: 'InStock', seller: 'Tied Shop', ...extra } });
        const M = 'itm_01K5AAAAAAAAAAAAAAAAAAAAV1', S = 'itm_01K5AAAAAAAAAAAAAAAAAAAAV2';
        t.sources.put(mk(M, 'M', '100.00'));
        t.sources.put(mk(S, 'S', '50.00'));
        let out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { created: 1, attached: 1 }, JSON.stringify(out));
        // S (displayed, cheapest) drops from 50 to 40: its own history selects the deal.
        t.sources.put(mk(S, 'S', '40.00', 2));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { updated: 1 }, JSON.stringify(out));
        let deal = (await byStore('tied.example'))[0];
        assert.strictEqual(deal.deal_reason, 'price_drop');

        // M (not displayed, 90 > 40) refreshes with a list-price saving; it must not stamp its badge on the deal.
        t.sources.put(mk(M, 'M', '90.00', 2, { list_price: '150.00' }));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { updated: 1 }, JSON.stringify(out));
        deal = (await byStore('tied.example'))[0];
        assert.strictEqual(deal.deal_reason, 'price_drop', 'the displayed S variant still sets the badge');
        const json = await t.offerJson(deal.slug);
        assert.strictEqual(json.latest_observation.price, '40.00');
        assert.strictEqual(json.price_trend.observations, 2, 'the chart carries only the displayed variant history');
        assert.deepStrictEqual([json.price_trend.latest.price, json.price_trend.first.price], ['40.00', '50.00']);
        assert.strictEqual(json.observations.length, 2, 'the displayed history is not mixed with M observations');
        assert.strictEqual((await t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM deal_price_observations WHERE offer_id = ?').get(deal.id)).n, 4,
            'raw history still keeps every variant observation');

        // Removing the displayed S size selects M (its own list-price history) and recomputes the badge at once.
        const sItem = t.sources.items.find((i) => i.id === S);
        t.sources.put({ ...sItem, removed: { at: new Date(t.clock.now()).toISOString(), reason: 'size gone' } });
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { removed: 1 }, JSON.stringify(out));
        deal = (await byStore('tied.example'))[0];
        assert.strictEqual(deal.deal_reason, 'list_price', 'removal of the displayed size recomputes the replacement badge');
        const afterRemoval = await t.offerJson(deal.slug);
        assert.strictEqual(afterRemoval.latest_observation.price, '90.00');
        assert.strictEqual(afterRemoval.price_trend.observations, 2, 'the chart follows the replacement M history');
        assert.deepStrictEqual([afterRemoval.price_trend.latest.price, afterRemoval.price_trend.first.price], ['90.00', '100.00']);
    });

    await check('a selected variant keeps its watch badge when another size refreshes', async () => {
        const base = 'https://watch-tie.example/products/jacket';
        const mk = (id, size, price, rev = 1) => sourceItem({ id, kind: 'offer', title: `Watch Boot - Size ${size}`,
            url: `${base}?size=${size}`, retrievedAt: T0 - HOUR + rev * 1000, revision: rev,
            fields: { price, currency: 'USD', availability: 'InStock', seller: 'Watch Shop' } });
        await t.ctx.watches.create(t.mod.subject, { kind: 'price_below', query: 'Watch Boot', max_price: '60.00', currency: 'USD' });
        t.sources.put(mk('itm_01K5AAAAAAAAAAAAAAAAAAAAX1', 'M', '90.00'));
        t.sources.put(mk('itm_01K5AAAAAAAAAAAAAAAAAAAAX2', 'S', '30.00'));
        let out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { created: 1, attached: 1 }, JSON.stringify(out));
        let deal = (await byStore('watch-tie.example'))[0];
        assert.strictEqual(deal.deal_reason, 'watch', 'the displayed $30 size matches the $60 watch');
        // Refreshing the non-displayed $90 size does not carry its (no watch) result onto the displayed size.
        t.sources.put(mk('itm_01K5AAAAAAAAAAAAAAAAAAAAX1', 'M', '90.00', 2));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { updated: 1 }, JSON.stringify(out));
        deal = (await byStore('watch-tie.example'))[0];
        assert.strictEqual(deal.deal_reason, 'watch', 'the displayed $30 size keeps its watch badge after the $90 refresh');
        assert.strictEqual((await t.offerJson(deal.slug)).latest_observation.price, '30.00');
    });

    await check('dropping the displayed size from a product revision recomputes the remaining badge', async () => {
        const base = 'https://drop-badge.example/products/park';
        const mk = (rev, offers) => sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAY1', kind: 'product', title: 'Drop Park',
            url: base, retrievedAt: T0 - HOUR + rev * 1000, revision: rev, fields: { offers } });
        const M = { price: '100.00', currency: 'USD', availability: 'InStock', url: `${base}?size=M` };
        const S = { price: '40.00', currency: 'USD', availability: 'InStock', url: `${base}?size=S` };
        t.sources.put(mk(1, [M, S]));
        let out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { created: 1, attached: 1 }, JSON.stringify(out));
        let deal = (await byStore('drop-badge.example'))[0];
        assert.strictEqual(deal.deal_reason, null);
        // Revision 2 drops S; M has one observation so no badge should remain from the old selected S.
        t.sources.put(mk(2, [M]));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { updated: 1 }, JSON.stringify(out));
        deal = (await byStore('drop-badge.example'))[0];
        assert.strictEqual(deal.deal_reason, null, 'dropping the displayed part clears its stale badge');
        assert.strictEqual((await t.offerJson(deal.slug)).latest_observation.price, '100.00');
        assert.match(deal.description, /Sizes: M$/);
    });

    await check('a delayed deletion notice cannot remove a newer source revision, and deletions record their revision', async () => {
        const id = 'itm_01K5AAAAAAAAAAAAAAAAAAAAW1';
        const base = 'https://removal.example/products/lamp';
        const item = (rev, removed = null) => sourceItem({ id, kind: 'offer', title: 'Removal Lamp', url: base,
            retrievedAt: T0 - HOUR, revision: rev, removed, fields: { price: '30.00', currency: 'USD', seller: 'Lamp Shop' } });
        t.sources.put(item(3));
        let out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { created: 1 }, JSON.stringify(out));
        const deal = (await byStore('removal.example'))[0];
        const source = async () => await t.ctx.store.db.prepare('SELECT removed_at, ref_revision FROM deal_offer_sources WHERE offer_id = ?').get(deal.id);
        assert.strictEqual((await source()).removed_at, null);
        // A stale removal notice (revision 2 < current 3) is rejected whole.
        t.sources.put(item(2, { at: new Date(T0).toISOString(), reason: 'old notice' }));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { unchanged: 1 }, JSON.stringify(out));
        assert.strictEqual((await source()).removed_at, null, 'the stale deletion notice removed nothing');
        // A current deletion (revision 4) removes the source and records that revision for later writers.
        t.sources.put(item(4, { at: new Date(T0).toISOString(), reason: 'takedown' }));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { removed: 1 }, JSON.stringify(out));
        const after = await source();
        assert.ok(after.removed_at != null);
        assert.strictEqual(Number(after.ref_revision), 4, 'the removal records the revision it acted on');
        // A delayed older snapshot replay after removal cannot bump or restore anything.
        t.sources.put(item(3));
        out = await t.ctx.importer.pull();
        assert.deepStrictEqual(out.outcomes, { unchanged: 1 }, JSON.stringify(out));
        assert.ok((await source()).removed_at != null);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
