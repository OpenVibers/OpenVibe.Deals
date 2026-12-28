'use strict';
/**
 * The worker's stale-deal refresh asks Sources about a batch of imported items each pass. An item it
 * asked about (unchanged, or gone from Sources) waits half the freshness window before it is asked
 * again, so the next pass reaches the other deals; a failed call marks nothing and is asked again.
 */
const assert = require('assert');
const { boot, check, done, HOUR } = require('./helpers/boot');
const { sourceItem } = require('./helpers/mocks');

const A = 'itm_01K5RRRRRRRRRRRRRRRRRRRRA1';
const B = 'itm_01K5RRRRRRRRRRRRRRRRRRRRB1';
const C = 'itm_01K5RRRRRRRRRRRRRRRRRRRRC1';

(async () => {
    const t = await boot({ env: { DEALS_IMPORT_REFRESH_BATCH: '1' } });
    const T0 = t.clock.now();
    const asked = async () => {
        const before = t.sources.calls.length;
        const r = await t.ctx.importer.refresh();
        const ids = t.sources.calls.slice(before).map((u) => (u.match(/items\/(itm_[0-9A-Z]+)/) || [])[1]).filter(Boolean);
        return { r, ids };
    };

    for (const [id, n] of [[A, 1], [B, 2], [C, 3]]) {
        t.sources.put(sourceItem({ id, title: `Lamp ${n}`, url: `https://lamps.example/p/${n}`, retrievedAt: T0, fields: { price: `${n}9.00`, currency: 'USD' } }));
    }
    assert.deepStrictEqual((await t.ctx.importer.pull()).outcomes, { created: 3 });
    // C is gone from Sources; A and B are still there, never fetched again.
    t.sources.items.splice(t.sources.items.findIndex((i) => i.id === C), 1);
    t.clock.advance(30 * HOUR);

    await check('each pass asks about the next item, not the same unchanged one again', async () => {
        const first = await asked();
        assert.deepStrictEqual(first.ids, [A]);
        assert.deepStrictEqual(first.r.outcomes, { unchanged: 1 });
        const second = await asked();
        assert.deepStrictEqual(second.ids, [B], 'the unchanged item waits its turn');
        const third = await asked();
        assert.deepStrictEqual(third.ids, [C]);
        assert.deepStrictEqual(third.r.outcomes, { not_found: 1 }, 'an item Sources no longer has counts as asked');
        const fourth = await asked();
        assert.deepStrictEqual(fourth.ids, [], 'everything was asked within half the freshness window');
    });

    await check('a failed call marks nothing: the same item is asked again next pass', async () => {
        t.clock.advance(25 * HOUR);
        t.sources.setDown(true);
        const failed = await asked();
        assert.deepStrictEqual(failed.ids, [A]);
        t.sources.setDown(false);
        const again = await asked();
        assert.deepStrictEqual(again.ids, [A], 'the longest-unasked item, again');
        assert.deepStrictEqual((await asked()).ids, [B]);
    });

    await check('an item fetched again by Sources is still re-confirmed as a new observation', async () => {
        const it = t.sources.items.find((i) => i.id === A);
        it.provenance = { ...it.provenance, retrieved_at: new Date(t.clock.now() - HOUR).toISOString() };
        t.clock.advance(25 * HOUR);
        const r = await asked();
        assert.deepStrictEqual(r.ids, [C], 'C was asked longest ago');
        const next = await asked();
        assert.deepStrictEqual(next.ids, [A]);
        assert.deepStrictEqual(next.r.outcomes, { refreshed: 1 }, JSON.stringify(next.r));
    });

    done();
})().catch((err) => { console.error(err); process.exit(1); });
