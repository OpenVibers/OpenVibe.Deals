'use strict';
/**
 * The site's own list for the one feed (plan feed coverage v2; the draft #538 carried over): GET /api/v1/feed/public
 * serves the newest public deals through openvibe-shared/feed-source, which Network's site-feeds reader polls on
 * every open site. Only what everyone may see (active, reviewed or not needing review, not disabled), newest first,
 * a link and the stated picture each, keyed as Network already keys a deal (offer:<id>), paged by ?limit.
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
        assert.deepStrictEqual(body.items.map((i) => i.title), ['TCL 65 inch TV for $398', 'Reading lamp', 'Espresso machine'],
            'newest first; the import pending review and the disabled deal are left out');
        assert.ok(!r.text.includes('Unchecked import') && !r.text.includes('Disabled kettle'));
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
        const d = items.find((i) => i.id === tv.id);
        assert.ok(/^Deal via DealNews\./.test(d.text || ''), `the source its terms name is attributed: ${d.text}`);
    });

    await check('a browser extension calling feed/public gets no DealNews deal, an ordinary caller still does', async () => {
        const ext = { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } };
        const fromExt = await t.get('/api/v1/feed/public', ext);
        assert.strictEqual(fromExt.status, 200, fromExt.text.slice(0, 300));
        assert.deepStrictEqual(fromExt.json().items.map((i) => i.title), ['Reading lamp', 'Espresso machine'],
            'the DealNews deal a source policy hides from extensions is left out, as in api.js');
        assert.ok(!fromExt.text.includes('DealNews'), 'no DealNews content reaches the extension');
        const first = await t.get('/api/v1/feed/public?limit=1', ext);
        assert.deepStrictEqual(first.json().items.map((i) => i.title), ['Reading lamp'],
            'a filtered-out deal does not consume the limit: the next public deal fills the place');
        const moz = await t.get('/api/v1/feed/public', { headers: { origin: 'moz-extension://abcdefghijklmnopabcdefghijklmnop' } });
        assert.ok(!moz.text.includes('TCL 65 inch TV'), 'a moz-extension caller is an extension too');
        const web = await t.get('/api/v1/feed/public', { headers: { origin: 'https://example.com' } });
        assert.strictEqual(web.json().items[0].title, 'TCL 65 inch TV for $398', 'an ordinary web caller still gets it');
        const plain = await t.get('/api/v1/feed/public');
        assert.strictEqual(plain.json().items[0].title, 'TCL 65 inch TV for $398', 'a caller with no Origin still gets it');
    });

    await check('?limit pages the list from the newest; an ETag answers 304', async () => {
        const one = await t.get('/api/v1/feed/public?limit=1');
        assert.deepStrictEqual(one.json().items.map((i) => i.title), ['TCL 65 inch TV for $398'],
            'limit 1 is the newest public deal, past the newer ones that are not public');
        const two = await t.get('/api/v1/feed/public?limit=2');
        assert.deepStrictEqual(two.json().items.map((i) => i.title), ['TCL 65 inch TV for $398', 'Reading lamp']);
        const r = await t.get('/api/v1/feed/public');
        const etag = r.headers.get('etag');
        assert.ok(etag, 'an ETag rides the list (Network re-reads it every pass)');
        const again = await t.get('/api/v1/feed/public', { headers: { 'if-none-match': etag } });
        assert.strictEqual(again.status, 304);
    });

    await check('four excluded before lamp: an extension still gets the lamp at limit=1, an ordinary caller the newest deal', async () => {
        // Newer than everything above: a person's desk chair with a reviewed DealNews import merged into it (its group
        // carries the DealNews source), then three more reviewed DealNews deals. An extension's newest list is now
        // DN3, DN2, DN1, the chair, the pending import, the TV, then the lamp: four DealNews deals (and one group)
        // before the lamp, more than READ_PAGES one-row reads could pass when they were filtered after the read.
        t.clock.advance(t.HOUR);
        const bob = t.network.addUser('bob');
        const chair = await t.submit(bob, { url: 'https://shop.example/desk-chair', title: 'Desk chair', price: '89.00', currency: 'GBP' });
        t.clock.advance(t.HOUR);
        const member = await imported('itm_01K5FEEDPUB0000000000000B0', {
            sourceKey: 'dealnews-daily', kind: 'article', title: 'Desk chair for $99',
            url: 'https://www.dealnews.com/desk-chair/5.html', fields: { price: '99.00', currency: 'USD' },
        });
        await reviewed(member);
        const merged = await t.get(`/mod/offers/${member.slug}/merge`, { as: t.mod, form: { into: chair.slug, reason: 'same chair' } });
        assert.strictEqual(merged.status, 303, merged.text.slice(0, 300));
        const newer = [];
        for (const n of [1, 2, 3]) {
            t.clock.advance(t.HOUR);
            const o = await imported(`itm_01K5FEEDPUB0000000000000B${n}`, {
                sourceKey: 'dealnews-daily', kind: 'article', title: `DealNews deal ${n} for $${n}0`,
                url: `https://www.dealnews.com/deal-${n}/${n}.html`, fields: { price: `${n}0.00`, currency: 'USD' },
            });
            await reviewed(o);
            newer.push(o);
        }
        const ext = { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } };
        const one = await t.get('/api/v1/feed/public?limit=1', ext);
        assert.strictEqual(one.status, 200, one.text.slice(0, 300));
        assert.deepStrictEqual(one.json().items.map((i) => i.title), ['Reading lamp'],
            'the DealNews deals are left out before the page is cut, so they do not use up the reads');
        const all = await t.get('/api/v1/feed/public', ext);
        assert.deepStrictEqual(all.json().items.map((i) => i.title), ['Reading lamp', 'Espresso machine'],
            'a deal whose merge group holds a DealNews source is left out too');
        assert.ok(!all.text.includes('DealNews') && !all.text.includes('Desk chair'));
        const moz = await t.get('/api/v1/feed/public?limit=1', { headers: { origin: 'moz-extension://abcdefghijklmnopabcdefghijklmnop' } });
        assert.deepStrictEqual(moz.json().items.map((i) => i.title), ['Reading lamp']);
        const web = await t.get('/api/v1/feed/public?limit=1', { headers: { origin: 'https://example.com' } });
        assert.deepStrictEqual(web.json().items.map((i) => i.id), [newer[2].id], 'an ordinary caller still gets the newest deal');
        const plain = await t.get('/api/v1/feed/public');
        assert.deepStrictEqual(plain.json().items.map((i) => i.title),
            ['DealNews deal 3 for $30', 'DealNews deal 2 for $20', 'DealNews deal 1 for $10', 'Desk chair', 'TCL 65 inch TV for $398', 'Reading lamp', 'Espresso machine'],
            'nothing changes for a caller that is not an extension');
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exitCode = 1; });
