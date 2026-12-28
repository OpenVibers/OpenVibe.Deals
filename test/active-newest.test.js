'use strict';
/**
 * The newest list and the active count read only active, unmerged offers (production 11-18 to 12-28: a newest page
 * 35 ms × 545,595, the count 39 ms × 660,986). Migration 0024 indexes exactly those rows in the list's order; a page
 * after a key (GET /api/v1/offers?sort=new&after=) reads from that key instead of past every earlier row; and the
 * count that decorates a page is remembered for DEALS_COUNT_TTL_MS, one count at a time, never a zero after a failure.
 */
const assert = require('assert');
const { createDb } = require('openvibe-sdk/db');
const { testDb } = require('./helpers/db');
const { boot, check, done } = require('./helpers/boot');
const { createListings, newestKey, parseNewestKey } = require('../server/domain/listings');
const configLib = require('../server/config');

const OFFERS = 1200;
const COUNT_SQL = /^SELECT COUNT\(\*\) AS n FROM deal_offers WHERE status = 'active'/;

/**
 * ANALYZE (or VACUUM ANALYZE) as the schema owner, as autovacuum does in production. On PostgreSQL the test's handle is
 * the DML-only runtime role, for which both are skipped with only a warning: the planner then sees a table it never
 * measured (reltuples -1) and guesses one row. On PGlite the handle is the owner.
 */
async function maintain(t, sql) {
    if (!t.directUrl) return t.db.query(sql);
    const owner = createDb({ url: t.directUrl, service: 'deals-test-analyze', max: 1 });
    try { await owner.query(sql); } finally { await owner.close(); }
}

/** OFFERS offers, three to a created_at (seq breaks the tie): every tenth expired, every tenth disabled, some merged. */
async function seed(t, n = OFFERS) {
    const { db } = t;
    await db.query(`INSERT INTO deal_offers (id, slug, title, url, url_norm, origin, status, created_at, updated_at)
        SELECT 'o'||i, 'o'||i, 'Offer '||i, 'https://shop.example/'||i, 'https://shop.example/'||i, 'import',
               CASE i % 10 WHEN 0 THEN 'expired' WHEN 1 THEN 'disabled' ELSE 'active' END, (i / 3) * 1000, 0
          FROM generate_series(1, ${n}) i`);
    await db.query(`UPDATE deal_offers SET merged_into = 'o2' WHERE seq % 17 = 0 AND id <> 'o2'`);
    await maintain(t, 'ANALYZE deal_offers');
}

/** The newest list as the rule says it: active, unmerged, created_at then seq, newest first. */
async function expected(db) {
    const all = await db.prepare('SELECT id, seq, created_at, status, merged_into FROM deal_offers').all();
    return all.filter((r) => r.status === 'active' && r.merged_into == null)
        .sort((a, b) => Number(b.created_at) - Number(a.created_at) || Number(b.seq) - Number(a.seq)).map((r) => r.id);
}

const plan = async (t, sql, args) => (await t.prepare(`EXPLAIN ${sql}`).all(...args)).map((r) => r['QUERY PLAN']).join('\n');

(async () => {
    const tdb = await testDb();
    const { db } = tdb;
    try {
        await seed(tdb);
        const want = await expected(db);
        assert.ok(want.length > 800, `${want.length} listed offers`);

        await check('migration 0024 indexes the active, unmerged offers newest first', async () => {
            const r = await db.prepare(`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'deal_offers_active_newest'`).get();
            assert.ok(r, 'the index exists');
            assert.match(r.indexdef, /\(created_at DESC, seq DESC\) WHERE \(\(status = 'active'.*merged_into IS NULL/);
        });

        await check('pages by key give the same list as pages by OFFSET, to the end', async () => {
            const listings = createListings({ store: { db } });
            for (const per of [1, 7, 25, 100]) {
                const byOffset = [];
                for (let off = 0; ; off += per) {
                    const rows = await listings.newest(per, off);
                    byOffset.push(...rows.map((r) => r.id));
                    if (rows.length < per) break;
                }
                const byKey = [];
                let rows = await listings.newest(per, 0);
                while (rows.length) {
                    byKey.push(...rows.map((r) => r.id));
                    if (rows.length < per) break;
                    const key = parseNewestKey(newestKey(rows[rows.length - 1]));
                    rows = await listings.newestAfter(key, per);
                }
                assert.deepStrictEqual(byOffset, want, `offset pages of ${per}`);
                assert.deepStrictEqual(byKey, want, `key pages of ${per}`);
            }
        });

        await check('a key is two whole numbers, nothing else', async () => {
            assert.deepStrictEqual(parseNewestKey('1700000000000.42'), { createdAt: 1700000000000, seq: 42 });
            for (const bad of ['', '1', '1.2.3', '-1.2', '1.2 ', "1.2' OR 1=1", '99999999999999999.1', undefined, null]) assert.strictEqual(parseNewestKey(bad), null, String(bad));
        });

        await check('the plans read the index in order: no sort, no scan of the table', async () => {
            // SET LOCAL inside one transaction: through PgBouncer (transaction pooling) a bare SET lands on whichever
            // server connection ran it, not necessarily the one that runs the EXPLAIN after it.
            const noSeqscan = (fn) => db.tx(async (x) => { await x.query('SET LOCAL enable_seqscan = off'); return fn(x); });
            await noSeqscan(async (x) => {
                const first = await plan(x, `SELECT o.* FROM deal_offers o WHERE o.status = 'active' AND o.merged_into IS NULL ORDER BY o.created_at DESC, o.seq DESC LIMIT ? OFFSET ?`, [25, 500]);
                assert.match(first, /deal_offers_active_newest/, first);
                assert.doesNotMatch(first, /Sort/, first);
                const after = await plan(x, `SELECT o.* FROM deal_offers o WHERE o.status = 'active' AND o.merged_into IS NULL AND (o.created_at, o.seq) < (?, ?)
                                 ORDER BY o.created_at DESC, o.seq DESC LIMIT ?`, [200_000, 600, 25]);
                assert.match(after, /Index (Only )?Scan using deal_offers_active_newest/, after);
                assert.match(after, /Index Cond: \(ROW\(created_at, seq\) < ROW/, `${after}\n(the key is where the index scan starts)`);
                assert.doesNotMatch(after, /Sort/, after);
            });
            // The count stays a walk over every listed row (whichever index the planner likes): it reads no table
            // rows, and the remembered count below is what keeps it from running on every page. An index-only
            // count needs the visibility map autovacuum keeps on production (VACUUM runs outside a transaction).
            await maintain(tdb, 'VACUUM ANALYZE deal_offers');
            await noSeqscan(async (x) => {
                const count = await plan(x, "SELECT COUNT(*) AS n FROM deal_offers WHERE status = 'active' AND merged_into IS NULL", []);
                assert.match(count, /Index Only Scan using deal_offers_/, count);
                assert.doesNotMatch(count, /Seq Scan|Heap Scan/, count);
            });
        });

        await check('the count is shared, remembered for its window, and a failure is never a zero', async () => {
            let now = 1_000_000;
            let counts = 0;
            let fail = 0;
            let release = null;
            const counted = {
                ...db,
                prepare(sql) {
                    const st = db.prepare(sql);
                    if (!COUNT_SQL.test(sql)) return st;
                    return { get: async (...a) => {
                        counts++;
                        if (release) await release.promise;
                        if (fail) { fail--; throw new Error('database down'); }
                        return await st.get(...a);
                    } };
                },
            };
            const listings = createListings({ store: { db: counted, now: () => now }, countTtlMs: 60_000 });
            const g = {}; g.promise = new Promise((r) => { g.open = r; }); release = g;
            const together = [listings.countActive(), listings.countActive(), listings.countActive()];
            g.open(); release = null;
            assert.deepStrictEqual(await Promise.all(together), [want.length, want.length, want.length]);
            assert.strictEqual(counts, 1, 'one count for three readers');

            await db.query(`UPDATE deal_offers SET status = 'expired' WHERE id = '${want[0]}'`);
            now += 59_000;
            assert.strictEqual(await listings.countActive(), want.length, 'inside the minute: remembered');
            assert.strictEqual(counts, 1);

            now += 2_000;
            fail = 1;
            const failed = await Promise.allSettled([listings.countActive(), listings.countActive()]);
            assert.deepStrictEqual(failed.map((r) => r.status), ['rejected', 'rejected'], 'the readers of a failed count get its error');
            assert.strictEqual(counts, 2, 'they shared it');
            assert.strictEqual(await listings.countActive(), want.length - 1, 'the next reader counts again, right');
            assert.strictEqual(counts, 3);
            await db.query(`UPDATE deal_offers SET status = 'active' WHERE id = '${want[0]}'`);

            const fresh = createListings({ store: { db: counted, now: () => now }, countTtlMs: 0 });
            await fresh.countActive(); await fresh.countActive();
            assert.strictEqual(counts, 5, 'countTtlMs 0: every read counts');
        });

        await check('an empty list\'s zero is remembered like any count', async () => {
            const empty = await testDb();
            try {
                let counts = 0;
                const counted = { ...empty.db, prepare: (sql) => { const st = empty.db.prepare(sql); return COUNT_SQL.test(sql) ? { get: async (...a) => { counts++; return await st.get(...a); } } : st; } };
                const listings = createListings({ store: { db: counted, now: () => 0 }, countTtlMs: 60_000 });
                assert.strictEqual(await listings.countActive(), 0);
                assert.strictEqual(await listings.countActive(), 0);
                assert.strictEqual(counts, 1);
            } finally {
                await empty.close();
            }
        });

        await check('DEALS_COUNT_TTL_MS: a minute in production, off by default elsewhere', () => {
            assert.strictEqual(configLib.load({ NODE_ENV: 'production' }).countTtlMs, 60_000);
            assert.strictEqual(configLib.load({ NODE_ENV: 'test' }).countTtlMs, 0);
            assert.strictEqual(configLib.load({ NODE_ENV: 'production', DEALS_COUNT_TTL_MS: '0' }).countTtlMs, 0);
        });
    } finally {
        await db.close();
    }

    const t = await boot();
    try {
        await seed({ db: t.ctx.store.db }, 80);
        const want = await expected(t.ctx.store.db);

        await check('GET /api/v1/offers?sort=new answers next; after=next is the following page', async () => {
            const got = [];
            let r = await t.get('/api/v1/offers?sort=new');
            assert.strictEqual(r.status, 200, r.text);
            let body = r.json();
            assert.strictEqual(body.page, 1);
            assert.strictEqual(body.total, want.length);
            for (;;) {
                got.push(...body.offers.map((o) => o.id));
                if (!body.next) break;
                r = await t.get(`/api/v1/offers?sort=new&after=${encodeURIComponent(body.next)}`);
                assert.strictEqual(r.status, 200, r.text);
                body = r.json();
                assert.ok(!('page' in body), 'a key page has no number');
            }
            assert.deepStrictEqual(got, want);
            const page2 = (await t.get('/api/v1/offers?sort=new&page=2')).json();
            assert.deepStrictEqual(page2.offers.map((o) => o.id), want.slice(25, 50), 'page=N still answers');
        });

        await check('after needs sort=new and a key it gave', async () => {
            for (const q of ['sort=hot&after=1.2', 'after=1.2', 'sort=new&after=x', 'sort=new&after=1.2&after=3.4']) {
                const r = await t.get(`/api/v1/offers?${q}`);
                assert.strictEqual(r.status, 422, `${q}: ${r.status}`);
            }
            const hot = (await t.get('/api/v1/offers')).json();
            assert.ok(!('next' in hot), 'hot pages stay numbered');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
