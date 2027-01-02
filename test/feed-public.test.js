'use strict';
/**
 * The site's own list for the one feed (plan feed coverage v2; the draft #538 carried over): GET /api/v1/feed/public
 * serves the newest public deals through openvibe-shared/feed-source, which Network's site-feeds reader polls on
 * every open site. Only what everyone may see (active, reviewed or not needing review, not disabled) and what may
 * be stored and served inside a browser extension (no DealNews deals: Network polls with no Origin and stores the
 * list), newest first, a link and the stated picture each, keyed as Network already keys a deal (offer:<id>),
 * paged by ?limit.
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

    await check('feed/public leaves DealNews deals out for the no-Origin caller Network polls, so the stored OpenVibe feed never holds them for extension readers', async () => {
        // Network's site-feeds reader calls with no Origin and stores what it gets, then serves the stored feed
        // to extension callers too. Filtering by the caller's Origin cannot help here: Deals leaves a deal a
        // source policy hides from extensions out of this list altogether, whatever the caller sends.
        const plain = await t.get('/api/v1/feed/public');
        assert.strictEqual(plain.status, 200, plain.text.slice(0, 300));
        assert.ok(!plain.json().items.some((i) => i.id === tv.id) && !plain.text.includes('Deal via DealNews'),
            'the no-Origin poll gets no DealNews deal to store');
        assert.deepStrictEqual(plain.json().items.map((i) => i.title), ['Reading lamp', 'Espresso machine'],
            'deals a source policy allows stay in the list Network stores');
        const ext = await t.get('/api/v1/feed/public', { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
        assert.deepStrictEqual(ext.json().items.map((i) => i.title), ['Reading lamp', 'Espresso machine'],
            'an extension caller gets the same DealNews-free list');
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
        assert.ok(!items.some((i) => i.id === tv.id), 'the DealNews deal is not in the list Network stores (attribution stays on its Deals page and API reads)');
    });

    await check('?limit pages the list from the newest; an ETag answers 304', async () => {
        const one = await t.get('/api/v1/feed/public?limit=1');
        assert.deepStrictEqual(one.json().items.map((i) => i.title), ['Reading lamp'],
            'limit 1 is the newest allowed deal, past the newer ones that are not public or not for this feed');
        const two = await t.get('/api/v1/feed/public?limit=2');
        assert.deepStrictEqual(two.json().items.map((i) => i.title), ['Reading lamp', 'Espresso machine']);
        const r = await t.get('/api/v1/feed/public');
        const etag = r.headers.get('etag');
        assert.ok(etag, 'an ETag rides the list (Network re-reads it every pass)');
        const again = await t.get('/api/v1/feed/public', { headers: { 'if-none-match': etag } });
        assert.strictEqual(again.status, 304);
    });

    // A run of imports still pending review, newer than every public deal, must not empty the feed: six of them
    // are six one-row pages at limit=1, past any bounded read-ahead that skips pages of pending imports.
    for (let i = 1; i <= 6; i++) {
        await imported(`itm_01K5FEEDPUB0000000000000B${i}`, { title: `Pending import ${i}`, url: `https://gadgets.example/pending-${i}` });
        t.clock.advance(t.HOUR);
    }

    await check('a run of pending imports longer than the read-ahead cannot empty the feed', async () => {
        const one = await t.get('/api/v1/feed/public?limit=1');
        assert.strictEqual(one.status, 200, one.text.slice(0, 300));
        assert.deepStrictEqual(one.json().items.map((i) => i.title), ['Reading lamp'],
            'the newest public deal still answers, past every pending import');
        const all = (await t.get('/api/v1/feed/public')).json().items;
        assert.deepStrictEqual(all.map((i) => i.title), ['Reading lamp', 'Espresso machine'],
            'no pending import is shown, and no public deal is lost behind them');
    });

    await check('excluded-before-page: 200 newer DealNews deals and a DealNews-merged group never push the eligible deals off the list', async () => {
        // Newer than everything above: a person's desk chair with a reviewed DealNews import merged into it (its group
        // carries the DealNews source, so only the group walk finds it), then 200 DealNews imports the import checks
        // auto-approve. Filtered only after the read, READ_PAGES pages of 50 were all DealNews and the no-Origin poll
        // Network stores came back empty; they are left out in the query now, before LIMIT/OFFSET, for every caller.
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
        t.clock.advance(t.HOUR);
        for (let n = 0; n < 200; n++) {
            t.sources.put(sourceItem({
                id: `itm_01K5FEEDPUBDN000000000${String(n).padStart(4, '0')}`, retrievedAt: t.clock.now(),
                sourceKey: 'dealnews-daily', kind: 'article', title: `DealNews deal ${n} for $10`,
                url: `https://www.dealnews.com/deal-${n}/9.html`, fields: { price: '10.00', currency: 'USD' },
            }));
        }
        // One pull reads a bounded number of pages; pull until nothing new arrives (at most a few passes).
        for (let pass = 0; pass < 5 && (await t.ctx.importer.pull()).items > 0; pass++);
        const dn = await t.ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM deal_offers WHERE url LIKE 'https://www.dealnews.com/deal-%'
                                                   AND status = 'active' AND review_state = 'auto_approved'`).get();
        assert.strictEqual(Number(dn.n), 200, 'the 200 DealNews imports are active and auto-approved');

        const expected = ['Reading lamp', 'Espresso machine'];
        const plain = await t.get('/api/v1/feed/public?limit=50');
        assert.strictEqual(plain.status, 200, plain.text.slice(0, 300));
        assert.deepStrictEqual(plain.json().items.map((i) => i.title), expected,
            'the no-Origin poll Network stores still gets both eligible deals behind 200 newer DealNews ones');
        assert.ok(!plain.text.includes('DealNews') && !plain.text.includes('Desk chair'), 'no DealNews deal and no DealNews-merged group');
        const ext = await t.get('/api/v1/feed/public?limit=50', { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
        assert.deepStrictEqual(ext.json().items.map((i) => i.title), expected, 'an extension caller gets the same list');
        assert.deepStrictEqual((await t.get('/api/v1/feed/public?limit=1')).json().items.map((i) => i.title), ['Reading lamp'],
            'limit=1 is the lamp, not an empty list');
        assert.deepStrictEqual((await t.get('/api/v1/feed/public?limit=2')).json().items.map((i) => i.title), expected);

        const one = await t.ctx.store.db.prepare("SELECT id FROM deal_offers WHERE url = 'https://www.dealnews.com/deal-199/9.html'").get();
        await t.ctx.store.db.prepare("UPDATE deal_offers SET status = 'disabled' WHERE id = ?").run(one.id);
        assert.deepStrictEqual((await t.get('/api/v1/feed/public?limit=50')).json().items.map((i) => i.title), expected,
            '199 newer DealNews deals: still both');
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exitCode = 1; });
