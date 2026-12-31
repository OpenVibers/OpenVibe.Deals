'use strict';
/**
 * Editors' picks are picks SEEN in the last three days (owner follow-up, 12-31): on the front page and /picks a pick
 * whose latest observation is older is not shown, so the section has fewer cards or none rather than old ones. A pick
 * a fresh deal was merged into counts as seen (its card shows the group's price), and an offer whose latest-price
 * projection is not filled yet is asked of its observations. The health page (/api/ready) gets a line when a section's
 * newest entry is older than two days, and a failed read is a failed check, never "fresh".
 */
const assert = require('assert');
const { boot, check, done, HOUR } = require('./helpers/boot');
const { createDealsReadiness } = require('../server/observability');

const DAY = 24 * HOUR;

(async () => {
    const t = await boot();
    const [alice, bob] = ['alice', 'bob'].map((n) => t.network.addUser(n));
    const db = t.ctx.store.db;
    const pick = async (id) => db.prepare('UPDATE deal_offers SET staff_pick = true WHERE id = ?').run(id);
    const observe = async (o, price) => {
        const r = await t.get(`/d/${o.slug}/observe`, { as: bob, form: { price, currency: 'USD', csrf: t.csrf(bob) } });
        assert.ok([200, 303].includes(r.status), `observe ${r.status}: ${r.text.slice(0, 200)}`);
    };
    const homePicks = async () => {
        const text = (await t.get('/')).text;
        const at = text.indexOf('id="hm-picks"');
        if (at < 0) return null;
        return text.slice(at, text.indexOf('</section>', at));
    };
    // A fresh readiness each time: the app's own keeps a check for a minute of real time.
    const sections = async () => (await createDealsReadiness({ ...t.ctx, jwksUrl: 'http://127.0.0.1:9/jwks' }).run()).checks.sections;
    let old, fresh, root, member;

    await check('a pick seen 3.5 days ago is gone from /picks and the front page; one seen 1.5 days ago stays', async () => {
        old = await t.submit(alice, { url: 'https://shop.example/old-kettle', title: 'Old kettle pick', price: '30.00', currency: 'USD' });
        fresh = await t.submit(alice, { url: 'https://shop.example/fresh-toaster', title: 'Fresh toaster pick', price: '25.00', currency: 'USD' });
        await pick(old.id); await pick(fresh.id);
        assert.ok((await homePicks()).includes('Old kettle pick'), 'both picks show while seen');
        t.clock.advance(2 * DAY);
        await observe(fresh, '24.00');
        t.clock.advance(1.5 * DAY);
        const list = (await t.get('/picks')).text;
        assert.ok(list.includes('Fresh toaster pick'), 'the pick seen 1.5 days ago is listed');
        assert.ok(!list.includes('Old kettle pick'), 'the pick last seen 3.5 days ago is not');
        assert.match(list, /seen in the last three days/);
        const home = await homePicks();
        assert.ok(home && home.includes('Fresh toaster pick') && !home.includes('Old kettle pick'), 'the front page agrees');
        assert.strictEqual(await t.ctx.listings.countPicks(t.clock.now()), 1, 'the count and pager agree');
    });

    await check('a pick a fresh deal was merged into is seen; a projection not filled yet is asked of its observations', async () => {
        root = await t.submit(alice, { url: 'https://shop.example/blender', title: 'Merged blender pick', price: '60.00', currency: 'USD' });
        member = await t.submit(alice, { url: 'https://other.example/blender', title: 'Blender at another shop', price: '58.00', currency: 'USD' });
        await pick(root.id);
        t.clock.advance(3.5 * DAY);
        await observe(member, '57.00');
        await db.prepare('UPDATE deal_offers SET merged_into = ? WHERE id = ?').run(root.id, member.id);
        assert.ok((await t.get('/picks')).text.includes('Merged blender pick'), 'the merged deal\'s fresh price counts');
        await observe(fresh, '23.00');
        // Rows born before the projection: not ready, and (old) a projected time that looks fresh but is not true.
        await db.prepare('UPDATE deal_offers SET latest_price_ready = false, latest_observed_at = NULL WHERE id = ?').run(fresh.id);
        await db.prepare('UPDATE deal_offers SET latest_price_ready = false, latest_observed_at = ? WHERE id = ?').run(t.clock.now(), old.id);
        const list = (await t.get('/picks')).text;
        assert.ok(list.includes('Fresh toaster pick'), 'an unfilled row with a fresh observation stays');
        assert.ok(!list.includes('Old kettle pick'), 'an unfilled row with only old observations stays out');
    });

    await check('the health line: none while fresh; one line per section older than two days; an empty site skips', async () => {
        await t.submit(alice, { url: 'https://shop.example/mug', title: 'Just posted mug', price: '8.00', currency: 'USD' });
        const ok = await sections();
        assert.strictEqual(ok.status, 'ok', JSON.stringify(ok));
        assert.strictEqual((await t.get('/api/ready')).json().checks.sections.status, 'ok', 'the app runs the check');
        t.clock.advance(2 * DAY + HOUR);
        const stale = await sections();
        assert.strictEqual(stale.status, 'fail');
        assert.strictEqual(stale.required, false, 'a line on the health page, never a not-ready service');
        assert.match(stale.error, /Editors' picks: newest seen 2 days ago/);
        assert.match(stale.error, /Just in: newest posted 2 days ago/);
        t.clock.advance(DAY);
        assert.strictEqual((await t.get('/picks')).text.includes('Fresh toaster pick'), false, 'past three days, no pick is listed');
        assert.match((await t.get('/picks')).text, /No pick was seen in the last three days\./);
        assert.strictEqual(await homePicks(), null, 'and the front page has no picks section rather than old ones');
        assert.match((await sections()).error, /Editors' picks: newest seen 3 days ago/);
        await db.prepare('UPDATE deal_offers SET staff_pick = false').run();
        assert.match((await sections()).error, /Editors' picks: nothing to show/);
        await db.prepare("UPDATE deal_offers SET status = 'expired'").run();
        assert.strictEqual((await sections()).status, 'skipped', 'an empty site has no section to be late');
    });

    await check('held-count: /picks counts and lists with one time, so page 2 holds the 26th pick or is a 404', async () => {
        const aged = await t.submit(alice, { url: 'https://shop.example/held-aged', title: 'Held aged pick', price: '5.00', currency: 'USD' });
        t.clock.advance(HOUR);
        const fresh25 = [];
        for (let i = 1; i <= 25; i++) {
            const n = String(i).padStart(2, '0');
            fresh25.push(await t.submit(i % 2 ? bob : alice, { url: `https://shop.example/held-${n}`, title: `Held fresh pick ${n}`, price: '6.00', currency: 'USD' }));
        }
        for (const o of [aged, ...fresh25]) await pick(o.id);
        const seen = Number((await db.prepare('SELECT latest_observed_at AS at FROM deal_offers WHERE id = ?').get(aged.id)).at);
        const cards = (text) => (text.match(/<li class="deal-item"/g) || []).length;
        // The 26th (oldest) pick was seen 3 days minus 1 ms ago: page 2 is its one card, good for under a second.
        t.clock.advance(seen + 3 * DAY - 1 - t.clock.now());
        const p2 = await t.get('/picks?page=2');
        assert.strictEqual(p2.status, 200);
        assert.strictEqual(cards(p2.text), 1, 'one card on page 2');
        assert.ok(p2.text.includes('Held aged pick'));
        assert.strictEqual(p2.headers.get('cache-control'), 'public, max-age=0, stale-while-revalidate=0', 'not kept past the pick\'s three days');
        // The cutoff passes between the count and the rows: the rows use the count's time, not a later one.
        const countPicks = t.ctx.listings.countPicks;
        t.ctx.listings.countPicks = async (now) => { const n = await countPicks(now); t.clock.advance(1); return n; };
        let held;
        try { held = await t.get('/picks?page=2'); } finally { t.ctx.listings.countPicks = countPicks; }
        assert.strictEqual(held.status, 200);
        assert.strictEqual(cards(held.text), 1, 'the counted 26th pick is the card, not "No pick was seen" under a page 2 pager');
        assert.ok(held.text.includes('Held aged pick') && !held.text.includes('No pick was seen'));
        // Now it is exactly three days old (the stand-in moved the clock 1 ms), then 1 ms more: 25 picks, no page 2.
        assert.strictEqual((await t.get('/picks?page=2')).status, 404, 'at 3 days: page 2 does not exist');
        t.clock.advance(1);
        assert.strictEqual((await t.get('/picks?page=2')).status, 404, 'at 3 days + 1 ms: still none');
        const p1 = await t.get('/picks');
        assert.strictEqual(cards(p1.text), 25, 'the 25 fresh picks are page 1');
        assert.ok(!p1.text.includes('Held aged pick'));
    });

    await check('a failed read is a failed check, not "fresh"', async () => {
        const listings = { ...t.ctx.listings, sectionNewest: async () => { throw new Error('relation "deal_offers" does not exist'); } };
        const r = (await createDealsReadiness({ ...t.ctx, listings, jwksUrl: 'http://127.0.0.1:9/jwks' }).run()).checks.sections;
        assert.strictEqual(r.status, 'fail');
        assert.match(r.error, /does not exist/);
    });

    await t.close();
    done();
})();
