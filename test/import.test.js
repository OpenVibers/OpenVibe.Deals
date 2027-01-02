'use strict';
/**
 * Imports from OpenVibe.Sources (deals category): observations dated by retrieval, idempotent
 * replays, dedupe by link, removal, re-confirmation, the signed event wake-up and failure states.
 */
const assert = require('assert');
const { boot, check, done, robotsOf, HOUR } = require('./helpers/boot');
const { sourceItem } = require('./helpers/mocks');
const { signDelivery, signDeliveryHeaders } = require('openvibe-sdk/events');

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const byUrl = async (u) => await t.ctx.store.db.prepare('SELECT * FROM deal_offers WHERE url = ?').get(u);
    const obsOf = async (id) => await t.ctx.store.db.prepare('SELECT * FROM deal_price_observations WHERE offer_id = ? ORDER BY observed_at, seq').all(id);
    const T0 = t.clock.now();

    await check('offer, product and article items become offers; values exactly as stated; observed_at = retrieved_at', async () => {
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAA1', title: 'Espresso machine', url: 'https://coffee.example/espresso', retrievedAt: T0 - HOUR,
            fields: { price: '249.00', currency: 'EUR', availability: 'InStock', condition: 'RefurbishedCondition', valid_until: '2026-10-01', seller: 'Coffee Shop' } }));
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAA2', kind: 'product', title: 'Acme Kettle 2000', url: 'https://kettles.example/acme-2000', retrievedAt: T0,
            fields: { brand: 'Acme', gtin: '4006381333931', offers: [
                { price: '39.99', currency: 'USD', availability: 'InStock', url: 'https://kettles.example/acme-2000?utm_source=feed', seller: 'Kettles' },
                { price: null, currency: null, availability: 'OutOfStock', url: 'https://market.example/acme-2000', seller: 'Market' },
            ] } }));
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAA3', kind: 'article', title: 'Weekend sale on garden tools', url: 'https://news.example/garden', retrievedAt: T0 }));
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 4 }, JSON.stringify(s));
        assert.strictEqual(s.items, 3);

        const esp = await byUrl('https://coffee.example/espresso');
        assert.strictEqual(esp.origin, 'import');
        assert.strictEqual(esp.review_state, 'pending');
        assert.strictEqual(esp.expires_at, Date.parse('2026-10-01'));
        const o = (await obsOf(esp.id))[0];
        assert.deepStrictEqual([o.price, o.currency, o.availability, o.condition, o.observed_at, o.origin], ['249.00', 'EUR', 'in_stock', 'refurbished', T0 - HOUR, 'import']);
        assert.strictEqual((await t.ctx.catalog.store(esp.store_id)).name, 'Coffee Shop');

        const k1 = await byUrl('https://kettles.example/acme-2000');
        const k2 = await byUrl('https://market.example/acme-2000');
        assert.ok(k1 && k2 && k1.product_id && k1.product_id === k2.product_id, 'one product, two offers (tracking parameter stripped)');
        assert.strictEqual((await obsOf(k2.id))[0].price, null);
        assert.strictEqual((await obsOf(k2.id))[0].availability, 'out_of_stock');
        const product = await t.ctx.catalog.product(k1.product_id);
        assert.strictEqual(product.brand, 'Acme', 'the brand the source stated');
        const p = (await t.get(`/p/${product.slug}.json`)).json();
        assert.strictEqual(p.offers.length, 2);
        assert.ok(p.product.aliases.some((a) => a.kind === 'gtin'));
    });

    await check('imported text is noindex until a person reviews it; review is recorded and re-indexes', async () => {
        const esp = await byUrl('https://coffee.example/espresso');
        const page = await t.get(`/d/${esp.slug}`);
        assert.strictEqual(robotsOf(page.text), 'noindex, follow');
        assert.match(page.text, /imported from a source and has not been reviewed/);
        const json = await t.offerJson(esp.slug);
        const reason = json.indexability.reasons.find((r) => r.code === 'noindex_requested');
        assert.match(reason.detail, /review_pending/);
        const r = await t.get(`/mod/offers/${esp.slug}/review`, { as: t.mod, form: {} });
        assert.strictEqual(r.status, 303);
        const after = await t.offerJson(esp.slug);
        assert.strictEqual(after.review_state, 'reviewed');
        assert.strictEqual(after.indexability.indexable, true);
        const doc = (await t.events('deals.index_document.upserted')).filter((e) => e.payload.id === esp.id).pop().payload;
        assert.strictEqual(doc.indexability.decision, 'index');
        assert.strictEqual(doc.authorship, 'imported');
        assert.deepStrictEqual(doc.provenance.map((x) => [x.service, x.type, x.id]), [['sources', 'item', 'itm_01K5AAAAAAAAAAAAAAAAAAAAA1']]);
    });

    await check('replaying the feed changes nothing (same revision, same retrieval)', async () => {
        const count = (await t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM deal_price_observations').get()).n;
        const events = (await t.events()).length;
        await t.ctx.store.db.prepare("UPDATE deals_ingest_cursor SET cursor = 0 WHERE name = 'sources.deals.after'").run();
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { unchanged: 4 });
        assert.strictEqual((await t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM deal_price_observations').get()).n, count);
        assert.strictEqual((await t.events()).length, events);
    });

    await check('a new revision is a new observation; the history keeps the old price with its time', async () => {
        t.clock.advance(2 * HOUR);
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAA1', title: 'Espresso machine', url: 'https://coffee.example/espresso', retrievedAt: t.clock.now(), revision: 2,
            fields: { price: '229.00', currency: 'EUR', availability: 'LimitedAvailability', seller: 'Coffee Shop' } }));
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { updated: 1 });
        const esp = await byUrl('https://coffee.example/espresso');
        assert.deepStrictEqual((await obsOf(esp.id)).map((o) => [o.price, o.source_revision]), [['249.00', 1], ['229.00', 2]]);
        assert.strictEqual((await t.offerJson(esp.slug)).latest_observation.price, '229.00');
    });

    await check('the same link from a person or another item attaches to the existing offer', async () => {
        const dup = await t.get('/submit', { as: alice, form: { url: 'https://coffee.example/espresso?utm_campaign=x#top', title: 'Espresso machine!', price: '229', currency: 'EUR' } });
        assert.strictEqual(dup.status, 303);
        assert.match(dup.headers.get('location'), /\?duplicate=1&price=229&currency=EUR#report$/);
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAA4', sourceKey: 'other-feed', kind: 'article', title: 'Espresso deal', url: 'http://www.coffee.example/espresso', retrievedAt: t.clock.now() }));
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { attached: 1 });
        const esp = await byUrl('https://coffee.example/espresso');
        const json = await t.offerJson(esp.slug);
        assert.deepStrictEqual(json.sources.map((x) => x.key).sort(), ['other-feed', 'shop-jsonld']);
    });

    await check('an imported offer is re-confirmed when Sources fetched the unchanged item again', async () => {
        t.clock.advance(30 * HOUR);
        const it = t.sources.items.find((i) => i.id === 'itm_01K5AAAAAAAAAAAAAAAAAAAAA3');
        it.provenance = { ...it.provenance, retrieved_at: new Date(t.clock.now() - HOUR).toISOString() };
        const r = await t.ctx.importer.refresh();
        assert.ok(r.outcomes.refreshed >= 1, JSON.stringify(r));
        const garden = await byUrl('https://news.example/garden');
        const obs = await obsOf(garden.id);
        assert.strictEqual(obs.length, 2);
        assert.strictEqual(obs[1].origin, 'import_refresh');
        assert.strictEqual(obs[1].observed_at, t.clock.now() - HOUR);
    });

    await check('a removed item removes its source; an imported offer with no source left is disabled (410, Search tombstone)', async () => {
        t.sources.put({ ...t.sources.items.find((i) => i.id === 'itm_01K5AAAAAAAAAAAAAAAAAAAAA3'), removed: { at: new Date(t.clock.now()).toISOString(), reason: 'licence withdrawn' } });
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { removed: 1 });
        const garden = await byUrl('https://news.example/garden');
        assert.strictEqual(garden.status, 'disabled');
        assert.match(garden.disabled_reason, /licence withdrawn/);
        assert.strictEqual((await t.get(`/d/${garden.slug}`)).status, 410);
        assert.ok((await t.events('deals.index_document.deleted')).some((e) => e.payload.id === garden.id));
        assert.ok(!(await t.get('/feed.xml')).text.includes(garden.slug));
    });

    await check('the signed event wake-up: bad signature, v1-only and stale v2 401, deals items scheduled once, others ignored', async () => {
        const env = (id, category) => ({ event: { event_id: id, event_type: 'sources.item.updated', source: 'sources', version: 1, timestamp: new Date().toISOString(), actor: { type: 'service', id: 'sources' }, subject: { type: 'item', id: 'itm_x' }, visibility: 'internal', payload: { category } }, seq: 1 });
        const post = (body, sig) => t.get('/internal/events', { body, headers: { 'content-type': 'application/json', ...(typeof sig === 'string' ? { 'x-openvibe-signature': sig } : sig) } });
        const good = JSON.stringify(env('evt_01K5AAAAAAAAAAAAAAAAAAAAA1', 'deals'));
        assert.strictEqual((await post(good, 'sha256=00')).status, 401);
        assert.strictEqual((await post(good, signDelivery(good, 'whsec-test'))).status, 401, 'v1 only: refused');
        assert.strictEqual((await post(good, signDeliveryHeaders(good, 'whsec-test', { now: Date.now() - 301000 }))).status, 401, 'stale v2: refused');
        const r1 = await post(good, signDeliveryHeaders(good, 'whsec-test'));
        assert.deepStrictEqual([r1.status, r1.json().outcome, r1.json().duplicate], [200, 'import_scheduled', false]);
        const r2 = await post(good, signDeliveryHeaders(good, 'whsec-test'));
        assert.strictEqual(r2.json().duplicate, true);
        const news = JSON.stringify(env('evt_01K5AAAAAAAAAAAAAAAAAAAAA2', 'news'));
        assert.strictEqual((await post(news, signDeliveryHeaders(news, 'whsec-test'))).json().outcome, 'ignored');
    });

    await check('a verbatim source keeps its link byte-for-byte and is attributed on the card, page and JSON', async () => {
        // A source policy (source-policy.js, keyed by the Sources source_key) can require its links
        // kept exactly as received and name an attribution — DealNews' feed terms. Everything else
        // keeps today's normalisation (the kettles item above still stripped its utm_source).
        const raw = 'https://www.dealnews.com/deals/acme-espresso/?utm_source=rss&utm_medium=feed&ref=dealnews#top';
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAA5', sourceKey: 'dealnews-daily', kind: 'article',
            title: 'Acme espresso machine, $199 (DealNews)', url: raw, retrievedAt: t.clock.now() }));
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 1 }, JSON.stringify(s));

        const offer = await byUrl(raw);
        assert.ok(offer, 'the link is stored exactly as received');
        assert.strictEqual(offer.url, raw, 'no fragment or utm_/ref parameters stripped');

        // The card and the page both carry the attribution line and the link as received.
        const escaped = raw.replace(/&/g, '&amp;');
        const page = await t.get(`/d/${offer.slug}`);
        assert.match(page.text, /Deal via <a href="https:\/\/www\.dealnews\.com\/" rel="nofollow noopener">DealNews<\/a>/);
        assert.ok(page.text.includes(`href="${escaped}"`), 'the offer page links to the link as received');
        const card = await t.get('/new');
        assert.match(card.text, /Deal via <a href="https:\/\/www\.dealnews\.com\/" rel="nofollow noopener">DealNews<\/a>/);

        // ...and the offer's JSON and the feeds.
        const json = await t.offerJson(offer.slug);
        assert.strictEqual(json.link, raw);
        assert.deepStrictEqual(json.attribution, { text: 'DealNews', url: 'https://www.dealnews.com/' });
        assert.match((await t.get('/feed.xml')).text, /Deal via DealNews/);
        assert.match((await t.get('/feed.json')).text, /Deal via DealNews/);

        // A browser extension is served by the API without it; an ordinary caller still gets it.
        const ext = { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } };
        const list = await t.get('/api/v1/offers?sort=new', ext);
        assert.ok(!list.text.includes('dealnews.com'), 'the extension list omits the verbatim source');
        assert.strictEqual((await t.get(`/api/v1/offers/${offer.id}`, ext)).status, 404);
        const normal = await t.get(`/api/v1/offers/${offer.id}`);
        assert.strictEqual(normal.status, 200);
        assert.deepStrictEqual(normal.json().offer.attribution, { text: 'DealNews', url: 'https://www.dealnews.com/' });
    });

    await check('feed.json leaves DealNews deals out for a browser extension origin and keeps them for ordinary callers', async () => {
        const ext = { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } };
        const extFeed = await t.get('/feed.json', ext);
        assert.strictEqual(extFeed.status, 200);
        assert.ok(!extFeed.text.includes('dealnews.com') && !extFeed.text.includes('Deal via DealNews'), 'the extension feed omits the DealNews deal');
        assert.ok(extFeed.text.includes('Espresso machine'), 'deals a source policy allows stay in the extension feed');
        assert.match(extFeed.headers.get('vary') || '', /Origin/i, 'the public cache is told the feed varies by origin');
        assert.match((await t.get('/feed.json')).text, /Deal via DealNews/, 'an ordinary caller still gets the DealNews deal');
    });

    await check('a reader with no Origin is told which offers a source policy keeps out of browser extensions', async () => {
        // Network's feed reader (server/feed/sources.js dealOffers) polls GET /api/v1/offers with no
        // Origin, so Deals cannot filter for it by Origin as it does a browser extension. The JSON
        // itself must say which offers may not be republished inside one, or DealNews deals slip
        // into a feed an extension can show.
        const list = (await t.get('/api/v1/offers?sort=new')).json().offers;
        const dealnews = list.find((o) => o.title.startsWith('Acme espresso machine'));
        assert.ok(dealnews, 'the DealNews offer is in the list a no-Origin reader gets');
        assert.strictEqual(dealnews.extension_excluded, true, 'its source policy states it may not reach a browser extension');
        const espresso = list.find((o) => o.title === 'Espresso machine');
        assert.ok(espresso, 'an ordinary offer is in the same list');
        assert.strictEqual(espresso.extension_excluded, false, 'an offer no policy hides is not flagged');
        assert.strictEqual((await t.offerJson(dealnews.slug)).extension_excluded, true, 'the single-offer JSON states it too');
    });

    await check('a deal feed\'s stated price, retailer and end date (Sources feed@2): on the offer; the retailer never names the aggregator\'s store', async () => {
        const link = 'https://www.dealnews.com/products/Vosser/Air-Mattress/508347.html?iref=rss';
        const ends = t.clock.now() + 30 * 86400000;
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAB1', sourceKey: 'dealnews-daily', kind: 'article', title: 'Vosser Queen Air Mattress for $67 + free shipping', url: link,
            fields: { categories: [], price: '67.00', currency: 'USD', seller: 'Amazon', valid_until: new Date(ends).toISOString() }, retrievedAt: t.clock.now() }));
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAB2', sourceKey: 'dealnews-daily', kind: 'article', title: 'Target sale', url: 'https://www.dealnews.com/target-sale/1.html',
            fields: { seller: 'Target' }, retrievedAt: t.clock.now() }));
        const s = await t.ctx.importer.pull();
        assert.deepStrictEqual(s.outcomes, { created: 2 }, JSON.stringify(s));
        const offer = await byUrl(link);
        assert.strictEqual(offer.seller, 'Amazon');
        assert.strictEqual(offer.expires_at, ends, 'the stated end date');
        const json = await t.offerJson(offer.slug);
        assert.deepStrictEqual([json.latest_observation.price, json.latest_observation.currency, json.seller, json.store.domain, json.store.name], ['67.00', 'USD', 'Amazon', 'dealnews.com', null],
            'the price as stated; the store stays dealnews.com, unnamed (a retailer must not become the aggregator\'s name)');
        const target = await byUrl('https://www.dealnews.com/target-sale/1.html');
        assert.deepStrictEqual([target.seller, (await t.offerJson(target.slug)).latest_observation.price], ['Target', null], 'no stated price stays not stated');
        const page = await t.get(`/d/${offer.slug}`);
        assert.ok(page.text.includes('<dt>Sold by</dt><dd><a href="/at/amazon">Amazon</a>') && page.text.includes('<dt>Link goes to</dt>'), 'the page says who sells it and where the link goes');
        assert.ok((await t.get('/new')).text.includes('>at Amazon</a>'), 'the card names the seller');
        assert.match((await t.get('/feed.xml')).text, /at Amazon\./);
        // A later revision naming another retailer updates the offer's seller.
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAB2', sourceKey: 'dealnews-daily', kind: 'article', title: 'Target sale', url: 'https://www.dealnews.com/target-sale/1.html',
            fields: { seller: 'Target.com', price: '10.00', currency: 'USD' }, revision: 2, retrievedAt: t.clock.now() + 1000 }));
        await t.ctx.importer.pull();
        const again = await byUrl('https://www.dealnews.com/target-sale/1.html');
        assert.deepStrictEqual([again.seller, (await t.offerJson(again.slug)).latest_observation.price], ['Target.com', '10.00']);
    });

    await check('shops: /at lists every seller with its count, /at/<seller> its deals; cards and pages link there', async () => {
        const all = await t.get('/at');
        assert.strictEqual(all.status, 200);
        assert.ok(all.text.includes('<a href="/at/amazon">Amazon</a>') && all.text.includes('<a href="/at/target-com">Target.com</a>'));
        const amazon = await t.get('/at/amazon');
        assert.strictEqual(amazon.status, 200);
        assert.ok(amazon.text.includes('<h1>Deals at Amazon</h1>') && amazon.text.includes('Vosser Queen Air Mattress'));
        assert.ok(!amazon.text.includes('Target sale'), 'only that seller');
        assert.ok((await t.get('/new')).text.includes('<a class="seller" href="/at/amazon">at Amazon</a>'), 'the card links the shop');
        assert.strictEqual((await t.get('/at/nobody')).status, 404);
        assert.strictEqual((await t.get('/at/..%2Fadmin')).status, 404);
    });

    await check('a deal feed\'s category and editors\' pick (Sources feed@3): on the offer, /c, /picks and the front page', async () => {
        const link = 'https://www.dealnews.com/TCL-65-4K-TV/22300001.html?iref=rss';
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAC1', sourceKey: 'dealnews-daily', kind: 'article', title: 'TCL 65" 4K TV for $398 + free shipping', url: link,
            fields: { categories: ['TVs'], staff_pick: true, price: '398.00', currency: 'USD', seller: 'Best Buy', valid_until: new Date(t.clock.now() + 2 * 86400000).toISOString() }, retrievedAt: t.clock.now() }));
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAC2', sourceKey: 'dealnews-daily', kind: 'article', title: 'Scrub sponges 12-pack for $9 + free shipping w/ Prime', url: 'https://www.dealnews.com/sponges/22300002.html?iref=rss',
            fields: { categories: ['Cleaning Supplies'], staff_pick: false, price: '9.00', currency: 'USD', seller: 'Amazon', valid_until: new Date(t.clock.now() + 3 * 86400000).toISOString() }, retrievedAt: t.clock.now() }));
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAC3', sourceKey: 'dealnews-daily', kind: 'article', title: 'Phone charger for $12', url: 'https://www.dealnews.com/charger/22300003.html?iref=rss',
            fields: { categories: ['Cell Phones'], price: '12.00', currency: 'USD', seller: 'Walmart' }, retrievedAt: t.clock.now() }));
        await t.ctx.importer.pull();
        const tv = await byUrl(link);
        assert.deepStrictEqual([tv.category, tv.staff_pick], ['TVs', true], 'the stated category and pick');
        assert.strictEqual((await byUrl('https://www.dealnews.com/sponges/22300002.html?iref=rss')).staff_pick, false);
        assert.strictEqual((await t.offerJson(tv.slug)).category, 'TVs');
        const cats = await t.get('/c');
        assert.ok(cats.text.includes('<a href="/c/tvs">TVs</a>') && cats.text.includes('<a href="/c/cleaning-supplies">Cleaning Supplies</a>'));
        const tvs = await t.get('/c/tvs');
        assert.ok(tvs.status === 200 && tvs.text.includes('<h1>TVs deals</h1>') && tvs.text.includes('TCL 65') && !tvs.text.includes('Scrub sponges'));
        assert.strictEqual((await t.get('/c/nothing-here')).status, 404);
        const picks = await t.get('/picks');
        assert.ok(picks.text.includes('TCL 65') && !picks.text.includes('Scrub sponges'), 'only picks');
        const home = await t.get('/');
        const at = (id) => home.text.indexOf(`id="${id}"`);
        const body = home.text.slice(home.text.indexOf('<main'));
        assert.ok(at('hm-picks') > 0 && body.split('TCL 65').length === 2 && home.text.indexOf('TCL 65', at('hm-picks')) < at('hm-new'), 'the pick leads the page, once');
        assert.ok(home.text.includes('href="/c/tvs">TVs'), 'categories on the front page');
        assert.ok(home.text.includes('via <a href="https://www.dealnews.com/" rel="nofollow noopener">DealNews</a>'), 'every DealNews card says so');
        assert.ok(at('hm-ending') > 0 && home.text.includes('Ends <time'), 'the stated end, in Ending soon');
        assert.ok(home.text.slice(at('hm-ending'), at('hm-under')).includes('Scrub sponges'), 'a new deal that ends this week is in Ending soon too');
        assert.ok(!home.text.slice(at('hm-under'), at('hm-categories')).includes('$398.00'), 'nothing above the limit under it');
        // A later revision filing it elsewhere moves it.
        t.sources.put(sourceItem({ id: 'itm_01K5AAAAAAAAAAAAAAAAAAAAC1', sourceKey: 'dealnews-daily', kind: 'article', title: 'TCL 65" 4K TV for $398 + free shipping', url: link,
            fields: { categories: ['Electronics'], staff_pick: false, price: '398.00', currency: 'USD', seller: 'Best Buy' }, revision: 2, retrievedAt: t.clock.now() + 1000 }));
        await t.ctx.importer.pull();
        assert.deepStrictEqual([(await byUrl(link)).category, (await byUrl(link)).staff_pick], ['Electronics', false]);
        assert.strictEqual((await t.get('/c/tvs')).status, 404, 'an empty category is gone');
        const sm = await t.get('/sitemap-pages.xml');
        assert.ok(sm.text.includes('<loc>https://openvibe.deals/c/electronics</loc>') && sm.text.includes('<loc>https://openvibe.deals/at/amazon</loc>'));
    });

    await check('Sources down: the pull fails honestly (readiness says so), keeps its cursor, invents nothing', async () => {
        const cursor = await t.ctx.importer.cursor();
        const offers = (await t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM deal_offers').get()).n;
        t.sources.setDown(true);
        await t.ctx.importer.pull();
        assert.strictEqual(await t.ctx.importer.cursor(), cursor);
        assert.strictEqual((await t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM deal_offers').get()).n, offers);
        const ready = (await t.get('/api/ready')).json();
        assert.strictEqual(ready.checks.sources_import.status, 'fail');
        assert.match(ready.checks.sources_import.reason || JSON.stringify(ready.checks.sources_import), /Sources answered 503/);
        t.sources.setDown(false);
        await t.ctx.importer.pull();
        assert.strictEqual((await t.get('/api/ready')).json().checks.sources_import.status, 'ok');
    });

    await t.close();
    done();
})();
