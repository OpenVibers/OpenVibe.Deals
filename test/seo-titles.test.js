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
            assert.ok(llms.text.includes('- [Hot deals](https://openvibe.deals/hot.md): all active deals ranked by votes, newer votes counting more'), 'Hot deals note describes the ranking accurately');
            assert.ok(!llms.text.includes('voting up right now'), 'no claim that Hot shows only deals being voted up');
            assert.ok(llms.text.includes('- [Ending soon](https://openvibe.deals/ending.md): deals whose price or code is about to expire'), 'Ending soon note');
            assert.ok(llms.text.includes('- [Editors\' picks](https://openvibe.deals/picks.md): deals the editors picked, newest first'), 'Editors picks note makes no today claim');
            assert.ok(!llms.text.includes('editors picked today'), 'no today claim on picks');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
