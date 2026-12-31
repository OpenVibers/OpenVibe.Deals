'use strict';
/**
 * Searched titles (M6-1): the fallback description leads with today's deals and sourced prices; a long
 * deal or product title keeps its full text in the title fields instead of losing the site suffix to the
 * 60-char clip; the llms.txt Start here links carry searched notes. Short titles keep the suffix exactly
 * as before (also pinned by layout.test.js on the served deal page).
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { renderPage } = require('../server/render/layout');
const { formula } = require('../server/domain/hotness');
const { sellerSlug } = require('../server/domain/listings');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

const config = { baseUrl: 'https://openvibe.deals' };
const decision = { indexable: true, index: true };
const page = (o) => String(renderPage({ decision, config, viewer: { kind: 'anonymous' }, path: '/hot', body: '<p>x</p>', ...o }));

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    try {
        await check('the fallback description leads with today\'s deals and sourced prices', () => {
            const desc = metaOf(page({ title: 'Hot deals' }), 'description');
            assert.ok(desc.startsWith('Today\'s best deals, coupons and price drops'), desc);
            assert.ok(desc.length <= 160, `fallback description too long (${desc.length})`);
        });

        await check('a short title still carries the site suffix in HTML, OG and Twitter', () => {
            const html = page({ title: 'Hot deals' });
            assert.strictEqual(titleOf(html), 'Hot deals · OpenVibe.Deals');
            assert.strictEqual(metaOf(html, 'og:title'), titleOf(html));
            assert.strictEqual(metaOf(html, 'twitter:title'), titleOf(html));
        });

        const LONG_DEAL = 'Mini drone with camera and two spare batteries included';
        assert.ok(LONG_DEAL.length > 43 && LONG_DEAL.length <= 60, `fixture deal title ${LONG_DEAL.length} chars: suffix cannot fit but the title itself can`);
        await check('a long deal title keeps its full text on the served page', async () => {
            const deal = await t.submit(alice, { url: 'https://gadgets.example/long-drone', title: LONG_DEAL, price: '79.00', currency: 'USD', availability: 'in_stock' });
            const r = await t.get(`/d/${deal.slug}`);
            assert.strictEqual(r.status, 200);
            assert.strictEqual(titleOf(r.text), LONG_DEAL);
            assert.strictEqual(metaOf(r.text, 'og:title'), LONG_DEAL);
            assert.strictEqual(metaOf(r.text, 'twitter:title'), LONG_DEAL);
            assert.ok(titleOf(r.text).length <= 60, 'served long title within 60 chars');
        });

        await check('llms.txt Start here links carry searched notes', async () => {
            const llms = await t.get('/llms.txt');
            assert.strictEqual(llms.status, 200);
            assert.ok(llms.text.includes('- [Editors\' picks](https://openvibe.deals/picks.md): deals the editors picked, seen in the last three days, newest first'), 'Editors picks note makes no today claim');
            assert.ok(!llms.text.includes('editors picked today'), 'no today claim on picks');
        });

        // Review of 5043239 (1): Hot ranks by the vote score divided by the deal's age, not by when the votes arrived.
        await check('Hot is described as score against the deal\'s age, never as newer votes counting more', async () => {
            const llms = await t.get('/llms.txt');
            assert.ok(llms.text.includes('- [Hot deals](https://openvibe.deals/hot.md): active deals ranked by signed vote score adjusted for the deal\'s age (hot@1); vote recency adds no bonus'), 'Hot note');
            const hot = await t.get('/hot');
            const hotMd = await t.get('/hot.md');
            for (const [where, body] of [['llms.txt', llms.text], ['/hot', hot.text], ['/hot.md', hotMd.text]]) {
                assert.ok(!/newer votes? (counting|counts|moves)/i.test(body), `${where} claims newer votes count more`);
            }
            assert.ok(hot.text.includes('Ranked by community vote score and how long ago each deal was first seen.'), '/hot intro');
            assert.ok(hotMd.text.includes('Vote recency adds no bonus.'), '/hot.md explains the order');
            // A signed score is adjusted by age; positive and negative rankings differ.
            const t0 = Date.UTC(2026, 11, 1);
            const byAge = (upWeight, downWeight, hours) => formula({ upWeight, downWeight, firstSeenAt: t0 + (10-hours) * 3600000, t: t0 + 10 * 3600000 }).hot;
            assert.ok(byAge(3, 0, 2) > byAge(3, 0, 10), 'positive score: newer ranks higher');
            assert.strictEqual(byAge(3, 3, 2), byAge(3, 3, 10), 'zero score: tied');
            assert.ok(byAge(0, 3, 2) < byAge(0, 3, 10), 'negative score: older ranks higher');
            assert.ok(!/with the same (votes|score)[^<\n]*newer deal ranks higher/i.test(hotMd.text));
        });

        // Review of 5043239 (2): Ending soon lists every active deal with a stated end within seven days, price or not.
        await check('Ending soon is described by its stated end, and lists a deal with no stated price', async () => {
            const llms = await t.get('/llms.txt');
            assert.ok(llms.text.includes('- [Ending soon](https://openvibe.deals/ending.md): active deals whose source states an end in the next seven days, soonest first, with or without a stated price or code'), 'Ending soon note');
            assert.ok(!llms.text.includes('price or code is about to expire'), 'no claim that only prices or codes are listed');
            const ends = new Date(t.clock.now() + 2 * 86400000).toISOString();
            const plain = await t.submit(alice, { url: 'https://shop.example/no-price-sale', title: 'Weekend sale, no price stated', expires_at: ends });
            const json = await t.offerJson(plain.slug);
            assert.strictEqual(json.latest_observation && json.latest_observation.price != null ? json.latest_observation.price : null, null, 'fixture states no price');
            const expected = 'Deals whose source states an end in the next seven days, soonest first. Price and observation time are shown when available.';
            const html = await t.get('/ending');
            for (const name of ['description', 'og:description', 'twitter:description']) assert.strictEqual(metaOf(html.text, name), expected, name);
            for (const [path, options] of [['/ending', {}], ['/ending.md', {}], ['/ending?format=markdown', {}], ['/ending', {headers:{Accept:'text/markdown'}}]]) {
                const r = await t.get(path, options);
                assert.strictEqual(r.status, 200, path);
                assert.ok(r.text.includes('Weekend sale, no price stated'), `${path} lists the deal with a stated end and no price`);
            }
        });

        // Review of 5043239 (3): the title is measured as it is served (whitespace collapsed), so a double space does not
        // strip the brand from a title that fits in 60 with it. 59 and 60 keep the suffix; 61 cannot fit it.
        const SUFFIX = ' · OpenVibe.Deals';
        const spaced = (lead, n) => `${lead}  ${'x'.repeat(n - lead.length - 1)}`;   // n chars once the double space is one
        const expect = (shown) => (shown.length + SUFFIX.length <= 60 ? `${shown}${SUFFIX}` : shown);
        const tagsOf = (html) => ({ title: titleOf(html), og: metaOf(html, 'og:title'), x: metaOf(html, 'twitter:title') });

        await check('renderPage: a double space keeps the suffix at 59 and 60, and 61 goes without it', () => {
            for (const total of [59, 60, 61]) {
                const raw = spaced('Deals at Corner', total - SUFFIX.length);
                assert.notStrictEqual(raw.replace(/\s+/g, ' '), raw, 'fixture has a double space');
                const want = expect(raw.replace(/\s+/g, ' '));
                assert.strictEqual(want.endsWith(SUFFIX), total <= 60, `${total}: suffix expected ${total <= 60}`);
                assert.deepStrictEqual(tagsOf(page({ title: raw })), { title: want, og: want, x: want }, `${total} chars`);
                assert.ok(want.length <= 60, `${total}: served title within 60`);
            }
            assert.strictEqual(titleOf(page({ title: '  \t ' })), 'OpenVibe.Deals', 'a blank title is the site name');
        });

        await check('search: a double space in the query keeps the suffix at 59 and 60 in HTML, OG and X', async () => {
            for (const total of [59, 60, 61]) {
                const q = spaced('usb', total - SUFFIX.length - 'Search: '.length);
                const r = await t.get(`/search?q=${encodeURIComponent(q)}`);
                assert.strictEqual(r.status, 200);
                const want = expect(`Search: ${q.replace(/\s+/g, ' ')}`);
                assert.strictEqual(want.length, total <= 60 ? total : total - SUFFIX.length);
                assert.deepStrictEqual(tagsOf(r.text), { title: want, og: want, x: want }, `search ${total}`);
            }
        });

        await check('seller pages: a double space keeps the suffix at 59 and 60 in HTML, OG, X and the Markdown twin', async () => {
            for (const total of [59, 60, 61]) {
                const seller = spaced('Corner', total - SUFFIX.length - 'Deals at '.length);
                const offer = await t.submit(alice, { url: `https://corner.example/item-${total}`, title: `Corner item ${total}`, price: '5.00', currency: 'USD' });
                await t.ctx.store.db.prepare('UPDATE deal_offers SET seller = ? WHERE id = ?').run(seller, offer.id);
                const slug = sellerSlug(seller);
                const want = expect(`Deals at ${seller.replace(/\s+/g, ' ')}`);
                const html = await t.get(`/at/${slug}`);
                assert.strictEqual(html.status, 200, `/at/${slug}`);
                assert.deepStrictEqual(tagsOf(html.text), { title: want, og: want, x: want }, `seller ${total}`);
                const md = await t.get(`/at/${slug}.md`);
                assert.strictEqual(md.status, 200, `/at/${slug}.md`);
                assert.match(md.headers.get('content-type'), /^text\/markdown/);
                assert.ok(md.text.includes(`\ntitle: ${JSON.stringify(want)}\n`), `Markdown front matter title ${total}: ${md.text.slice(0, 200)}`);
                assert.ok(md.text.includes(`\n# ${want}\n`), `Markdown heading ${total}`);
            }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
