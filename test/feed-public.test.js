'use strict';
/**
 * The site's own list for the one feed (plan feed coverage v2; the draft #538 carried over): GET /api/v1/feed/public
 * serves the newest public deals through openvibe-shared/feed-source, which Network's site-feeds reader polls on
 * every open site. Only what everyone may see (active, reviewed or not needing review, not disabled, and not a deal
 * a source forbids in a browser extension), newest first, a link and the stated picture each, keyed as Network
 * already keys a deal (offer:<id>), paged by ?limit.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { sourceItem } = require('./helpers/mocks');
const { normaliseItem } = require('openvibe-shared/feed-source');

(async () => {
    const t = await boot();
    const byUrl = async (u) => await t.ctx.store.db.prepare('SELECT * FROM deal_offers WHERE url = ?').get(u);
    const imported = async (id, over) => {
        t.sources.put(sourceItem({ id, retrievedAt: t.clock.now(), ...over }));
        await t.ctx.importer.pull();
        const offer = await byUrl(over.url);
        assert.ok(offer, `${over.title} was imported`);
        return offer;
    };
    const reviewed = async (offer) => {
        const r = await t.get(`/api/v1/offers/${offer.id}/review`, { as: t.mod, json: {} });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    };

    // Oldest first: a reviewed import with a picture, a person's own deal, a DealNews deal (reviewed), an import still
    // pending review, and a reviewed one the moderators then disable.
    const espresso = await imported('itm_01K5FEEDPUB0000000000000A1', {
        title: 'Espresso machine', url: 'https://coffee.example/espresso',
        fields: { price: '249.00', currency: 'EUR', seller: 'Coffee Shop', image: 'https://coffee.example/img/espresso.jpg' },
    });
    await reviewed(espresso);
    t.clock.advance(t.HOUR);
    const alice = t.network.addUser('alice');
    const lamp = await t.submit(alice, { url: 'https://shop.example/lamp', title: 'Reading lamp', price: '24.50', currency: 'GBP' });
    t.clock.advance(t.HOUR);
    const tv = await imported('itm_01K5FEEDPUB0000000000000A2', {
        sourceKey: 'dealnews-daily', kind: 'article', title: 'TCL 65 inch TV for $398',
        url: 'https://www.dealnews.com/tcl-65-tv/1.html', fields: { price: '398.00', currency: 'USD' },
    });
    await reviewed(tv);
    t.clock.advance(t.HOUR);
    await imported('itm_01K5FEEDPUB0000000000000A3', { title: 'Unchecked import', url: 'https://gadgets.example/unchecked' });
    t.clock.advance(t.HOUR);
    const kettle = await imported('itm_01K5FEEDPUB0000000000000A4', { title: 'Disabled kettle', url: 'https://tea.example/kettle' });
    await reviewed(kettle);
    const off = await t.get(`/mod/offers/${kettle.slug}/disable`, { as: t.mod, form: { reason: 'spam listing' } });
    assert.strictEqual(off.status, 303, off.text.slice(0, 300));

    await check('feed/public answers anyone: only public deals, newest first, each with a link', async () => {
        const r = await t.get('/api/v1/feed/public');
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(r.headers.get('set-cookie'), null, 'a public list starts no session');
        const body = r.json();
        assert.strictEqual(body.site, 'deals');
        assert.strictEqual(body.site_name, 'Deals');
        assert.deepStrictEqual(body.items.map((i) => i.title), ['Reading lamp', 'Espresso machine'],
            'newest first; the import pending review, the disabled deal and the extension-excluded DealNews deal are left out');
        assert.ok(!r.text.includes('Unchecked import') && !r.text.includes('Disabled kettle') && !r.text.includes('TCL 65 inch TV'));
        for (const item of body.items) {
            assert.deepStrictEqual(normaliseItem(item, { origin: 'https://openvibe.deals' }), item, 'each item is what Network takes, whole');
            assert.strictEqual(item.type, 'offer');
            assert.strictEqual(item.kind, 'deal');
            assert.ok(item.url.startsWith('https://openvibe.deals/d/'), item.url);
            assert.strictEqual(item.view_ref, `deals:offer:${item.id}`);
            assert.ok(!('price' in item), 'no price without the time it was seen');
        }
    });

    await check('an item is keyed, linked and pictured as the deal itself', async () => {
        const items = (await t.get('/api/v1/feed/public')).json().items;
        const e = items.find((i) => i.title === 'Espresso machine');
        assert.strictEqual(e.id, espresso.id, 'the canonical offer id: the one Network already keys a deal card by');
        assert.strictEqual(e.url, `https://openvibe.deals/d/${espresso.slug}`);
        assert.strictEqual(e.picture, 'https://coffee.example/img/espresso.jpg', 'the picture the listing stated');
        assert.strictEqual(e.at, new Date(espresso.created_at).toISOString());
        const l = items.find((i) => i.title === 'Reading lamp');
        assert.strictEqual(l.id, lamp.id);
        assert.ok(!('picture' in l), 'a deal that stated no picture gets none made up');
    });

    await check('feed/public leaves out a deal whose source forbids browser extensions, so the one feed never shows it in one', async () => {
        const r = await t.get('/api/v1/feed/public');
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        const items = r.json().items;
        assert.ok(!items.some((i) => i.id === tv.id), 'the DealNews deal is not in the public feed');
        assert.ok(!r.text.includes('Deal via DealNews') && !r.text.includes('dealnews.com'), 'no DealNews deal rides the feed an extension may show');
        assert.deepStrictEqual(items.map((i) => i.title), ['Reading lamp', 'Espresso machine'], 'deals a source allows still ride the feed');
    });

    await check('?limit pages the list from the newest; an ETag answers 304', async () => {
        const one = await t.get('/api/v1/feed/public?limit=1');
        assert.deepStrictEqual(one.json().items.map((i) => i.title), ['Reading lamp'],
            'limit 1 is the newest public deal, past the newer ones that are not public');
        const two = await t.get('/api/v1/feed/public?limit=2');
        assert.deepStrictEqual(two.json().items.map((i) => i.title), ['Reading lamp', 'Espresso machine']);
        const r = await t.get('/api/v1/feed/public');
        const etag = r.headers.get('etag');
        assert.ok(etag, 'an ETag rides the list (Network re-reads it every pass)');
        const again = await t.get('/api/v1/feed/public', { headers: { 'if-none-match': etag } });
        assert.strictEqual(again.status, 304);
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exitCode = 1; });
