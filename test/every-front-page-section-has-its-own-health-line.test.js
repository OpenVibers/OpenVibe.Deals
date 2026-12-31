'use strict';
/**
 * The health page's `sections` check covers every front-page section, each dated by its own newest entry:
 *
 *   Editors' picks   the newest pick seen                       Just in       the newest deal posted
 *   Hot right now    the newest up-vote on a deal in it         Ending soon   the latest time a deal came into the seven days
 *   Under $20        the newest fresh price at or below the limit
 *
 * A section whose newest entry is older than two days, or that has nothing to show, gets its own line, named as the
 * page names it; the times are read over exactly the rows the page's own lists read. A site with no active deal still
 * skips the check.
 */
const assert = require('assert');
const { boot, check, done, HOUR } = require('./helpers/boot');
const { createDealsReadiness } = require('../server/observability');
const { UNDER_LIMIT, ENDING_WINDOW_MS } = require('../server/domain/listings');

const DAY = 24 * HOUR;
const KEYS = ['ending', 'hot', 'newest', 'picks', 'under'];

(async () => {
    const t = await boot();
    const [alice, bob] = ['alice', 'bob'].map((n) => t.network.addUser(n));
    const db = t.ctx.store.db;
    const freshnessMs = t.ctx.config.freshnessMs;
    // A fresh readiness each time: the app's own keeps a check for a minute of real time.
    const sections = async () => (await createDealsReadiness({ ...t.ctx, jwksUrl: 'http://127.0.0.1:9/jwks' }).run()).checks.sections;
    const sectionNewest = async () => await t.ctx.listings.sectionNewest({ now: t.clock.now(), freshnessMs });
    const vote = async (o, as, value) => {
        const r = await t.get(`/d/${o.slug}/vote`, { as, form: { value } });
        assert.ok([200, 303].includes(r.status), `vote ${r.status}: ${r.text.slice(0, 200)}`);
    };
    const stateEnd = async (o, at) => { await db.prepare('UPDATE deal_offers SET expires_at = ? WHERE id = ?').run(at, o.id); };
    const pick = async (o) => { await db.prepare('UPDATE deal_offers SET staff_pick = true WHERE id = ?').run(o.id); };
    const post = (n, price) => t.submit(alice, { url: `https://shop.example/${n}`, title: n, price, currency: 'USD' });
    let hot, ending, under;

    await check('every front-page section is named with its own newest entry, and none is late while each one is fresh', async () => {
        under = await post('cheap-mug', '8.00');
        await pick(await post('kettle-pick', '30.00'));
        hot = await post('voted-lamp', '40.00');
        await post('just-posted-toaster', '50.00');
        ending = await post('grill-ending-soon', '60.00');
        // Eight newer deals fill "Just in", so the cheap mug stays for "Under $20" and every section has a card.
        for (let i = 1; i <= 8; i++) await post(`filler-${i}`, '90.00');
        await vote(hot, bob, 'up');
        await stateEnd(ending, t.clock.now() + 3 * DAY);
        const now = t.clock.now();
        const newest = await sectionNewest();
        assert.deepStrictEqual(Object.keys(newest).sort(), KEYS, 'one newest-entry time per front-page section');
        for (const k of KEYS) assert.strictEqual(newest[k], now, `${k} is dated now`);
        // The times are read over exactly the rows the page's own lists read.
        assert.deepStrictEqual((await t.ctx.listings.upvoted(10)).map((o) => o.id), [hot.id], 'Hot right now');
        assert.deepStrictEqual((await t.ctx.listings.endingSoon(now, now + ENDING_WINDOW_MS, 10)).map((o) => o.id), [ending.id], 'Ending soon');
        assert.deepStrictEqual((await t.ctx.listings.under(UNDER_LIMIT.amount, UNDER_LIMIT.currency, now - freshnessMs, 10)).map((o) => o.id), [under.id], 'Under $20');
        const ok = await sections();
        assert.strictEqual(ok.status, 'ok', JSON.stringify(ok));
        assert.deepStrictEqual(Object.keys(ok.detail).sort(), KEYS);
        for (const k of KEYS) assert.strictEqual(ok.detail[k], new Date(now).toISOString(), k);
        assert.strictEqual((await t.get('/api/ready')).json().checks.sections.status, 'ok', 'the app runs the check');
        // The page escapes the apostrophe in the HTML it prints; the health line keeps it plain.
        const home = (await t.get('/')).text;
        for (const title of ['Editors&#39; picks', 'Hot right now', 'Just in', 'Ending soon', 'Under $20']) assert.ok(home.includes(title), `the page shows ${title}`);
    });

    await check('two days and an hour later every section has its own line, each on its own clock', async () => {
        t.clock.advance(2 * DAY + HOUR);
        const stale = await sections();
        assert.strictEqual(stale.status, 'fail');
        assert.strictEqual(stale.required, false, 'a line on the health page, never a not-ready service');
        assert.match(stale.error, /Editors' picks: newest seen 2 days ago/);
        assert.match(stale.error, /Hot right now: newest voted up 2 days ago/);
        assert.match(stale.error, /Just in: newest posted 2 days ago/);
        assert.match(stale.error, /Ending soon: newest added 2 days ago/);
        // Under $20's own clock is the freshness window: its price is no longer fresh, so the section has nothing to show.
        assert.match(stale.error, /Under \$20: nothing to show/);
        assert.strictEqual((await sectionNewest()).under, null);
    });

    await check('Ending soon dates a deal that comes into the seven days, not only one posted into it', async () => {
        const blanket = await post('old-blanket', '95.00');
        t.clock.advance(5 * DAY);
        const now = t.clock.now();
        // Its stated end comes within the seven days today: it entered the section a day ago, five days after it was posted.
        await stateEnd(blanket, now + 6 * DAY);
        assert.strictEqual((await sectionNewest()).ending, now - DAY);
        assert.doesNotMatch((await sections()).error || '', /Ending soon/);
        t.clock.advance(2 * DAY);
        assert.match((await sections()).error, /Ending soon: newest added 3 days ago/);
    });

    await check('a section with nothing to show says so, in the words the page uses', async () => {
        await vote(hot, bob, 'remove');
        await db.prepare('UPDATE deal_offers SET expires_at = ? WHERE expires_at IS NOT NULL').run(t.clock.now() + 30 * DAY);
        t.clock.advance(3 * DAY);
        const r = await sections();
        assert.match(r.error, /Hot right now: nothing to show/);
        assert.match(r.error, /Ending soon: nothing to show/);
        assert.match(r.error, /Under \$20: nothing to show/);
    });

    await check('Under $20 still reads its rows while an offer\'s latest-price projection is not filled yet', async () => {
        const bowl = await post('cheap-bowl', '12.00');
        const now = t.clock.now();
        assert.strictEqual((await sectionNewest()).under, now);
        await db.prepare('UPDATE deal_offers SET latest_price_ready = false, latest_price_num = NULL, latest_currency = NULL, latest_observed_at = NULL WHERE id = ?').run(bowl.id);
        assert.strictEqual((await sectionNewest()).under, now, 'the fallback query sees the same price');
        assert.deepStrictEqual((await t.ctx.listings.under(UNDER_LIMIT.amount, UNDER_LIMIT.currency, now - freshnessMs, 10)).map((o) => o.id), [bowl.id]);
    });

    await check('a site with no active deal still skips the check', async () => {
        await db.prepare("UPDATE deal_offers SET status = 'expired'").run();
        assert.strictEqual((await sections()).status, 'skipped');
    });

    await t.close();
    done();
})();
