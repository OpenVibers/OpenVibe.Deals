'use strict';
/**
 * An extension fetching /feed.xml, /feed.atom or /atom.xml must not get a deal a source
 * policy hides from extensions (DealNews' feed terms forbid use inside a browser
 * extension), and those feeds must carry `Vary: Origin` beside their ETag so a cache
 * never serves the extension variant to anyone else, or the full variant to an extension.
 * An ordinary caller still gets the DealNews deal, attributed as its terms require.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { sourceItem } = require('./helpers/mocks');

const FEEDS = ['/feed.xml', '/feed.atom', '/atom.xml'];
const EXT = { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } };
const hasVaryOrigin = (headers) => /(?:^|,)\s*origin\s*(?:,|$)/i.test(headers.get('vary') || '');

(async () => {
    const t = await boot();
    const byUrl = async (u) => await t.ctx.store.db.prepare('SELECT * FROM deal_offers WHERE url = ?').get(u);
    const reviewed = async (offer) => {
        const r = await t.get(`/api/v1/offers/${offer.id}/review`, { as: t.mod, json: {} });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    };

    // A person's own deal (always servable everywhere) and a DealNews deal (never inside an extension).
    const alice = t.network.addUser('alice');
    const lamp = await t.submit(alice, { url: 'https://shop.example/lamp', title: 'Reading lamp', price: '24.50', currency: 'GBP' });
    t.clock.advance(t.HOUR);
    t.sources.put(sourceItem({
        id: 'itm_01K5FEEDX0000000000000A1', sourceKey: 'dealnews-daily', kind: 'article',
        title: 'TCL 65 inch TV for $398', url: 'https://www.dealnews.com/tcl-65-tv/1.html',
        fields: { price: '398.00', currency: 'USD' }, retrievedAt: t.clock.now(),
    }));
    await t.ctx.importer.pull();
    const tv = await byUrl('https://www.dealnews.com/tcl-65-tv/1.html');
    assert.ok(tv, 'the DealNews deal was imported');
    await reviewed(tv);
    assert.ok(lamp, 'the person\'s deal was submitted');

    await check('an extension fetching /feed.xml, /feed.atom or /atom.xml gets no DealNews deal, an ordinary caller still does', async () => {
        for (const path of FEEDS) {
            const ext = await t.get(path, EXT);
            assert.strictEqual(ext.status, 200, `${path}: ${ext.text.slice(0, 300)}`);
            assert.ok(!ext.text.includes('TCL 65 inch TV for $398'), `${path} for an extension omits the DealNews deal`);
            assert.ok(!ext.text.includes('Deal via DealNews'), `${path} for an extension carries no DealNews attribution`);
            assert.ok(ext.text.includes('Reading lamp'), `${path} for an extension still carries other deals`);

            const normal = await t.get(path);
            assert.strictEqual(normal.status, 200, `${path}: ${normal.text.slice(0, 300)}`);
            assert.ok(normal.text.includes('TCL 65 inch TV for $398'), `${path} for an ordinary caller keeps the DealNews deal`);
            assert.ok(normal.text.includes('Deal via DealNews'), `${path} for an ordinary caller attributes it as its terms require`);
            assert.ok(normal.text.includes('Reading lamp'), `${path} for an ordinary caller still carries other deals`);
        }
        // Another extension scheme takes the same path (the API's rule, not a Chrome-only one).
        const moz = await t.get('/feed.xml', { headers: { origin: 'moz-extension://abc123' } });
        assert.ok(!moz.text.includes('TCL 65 inch TV for $398'), 'a moz-extension caller is also an extension');
    });

    await check('/feed.xml, /feed.atom and /atom.xml carry Vary: Origin beside their ETag, on 200 and on 304', async () => {
        for (const path of FEEDS) {
            for (const opts of [{}, EXT]) {
                const r = await t.get(path, opts);
                assert.strictEqual(r.status, 200, `${path}: ${r.text.slice(0, 300)}`);
                assert.ok(r.headers.get('etag'), `${path} carries an ETag`);
                assert.ok(hasVaryOrigin(r.headers), `${path} carries Vary: Origin (got ${r.headers.get('vary')})`);
                const again = await t.get(path, { ...opts, headers: { ...(opts.headers || {}), 'if-none-match': r.headers.get('etag') } });
                assert.strictEqual(again.status, 304, `${path} answers 304 to its own ETag`);
                assert.ok(hasVaryOrigin(again.headers), `${path} 304 still carries Vary: Origin (got ${again.headers.get('vary')})`);
            }
        }
        const normal = await t.get('/feed.xml');
        const ext = await t.get('/feed.xml', EXT);
        assert.notStrictEqual(ext.headers.get('etag'), normal.headers.get('etag'),
            'the extension feed is a different variant, so it needs a different ETag behind Vary: Origin');
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exitCode = 1; });
