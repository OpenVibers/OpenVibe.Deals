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
}

/**
 * The plans are read on a table shaped like production's (12-28: about 1,200 new offers a day, so some 200,000 after
 * half a year): only the last LIVE_DAYS days are mostly listed, an older offer is expired but one in ten, one in 33
 * is disabled, one in 97 merged, which leaves about a sixth of the table listed. ROWS keeps that shape at 144 a day:
 * 24,000 rows stay under the 30,000 ANALYZE samples (default_statistics_target 100), so it reads every row and the
 * planner gets the same numbers on every run, on PGlite and on PostgreSQL. (At 200,000 rows and 1,200 a day the
 * same plans hold, 12-28.)
 */
const ROWS = 24_000;
const PER_DAY = 144;
const LIVE_DAYS = 14;
async function seedProduction(t) {
    await t.db.query(`INSERT INTO deal_offers (id, slug, title, url, url_norm, origin, status, created_at, updated_at)
        SELECT 'o'||i, 'o'||i, 'Offer '||i, 'https://shop.example/'||i, 'https://shop.example/'||i, 'import',
               CASE WHEN i % 33 = 0 THEN 'disabled' WHEN (${ROWS} - i) / ${PER_DAY} >= ${LIVE_DAYS} AND i % 10 <> 0 THEN 'expired' ELSE 'active' END,
               1700000000000 + i::bigint * ${86_400_000 / PER_DAY}, 0
          FROM generate_series(1, ${ROWS}) i`);
    await t.db.query(`UPDATE deal_offers SET merged_into = 'o2' WHERE seq % 97 = 0 AND id <> 'o2'`);
    await maintain(t, 'ANALYZE deal_offers');
}

/**
 * A plan as its nodes, each with the node types above it (EXPLAIN FORMAT JSON, COSTS OFF): a check names the node
 * that matters (which index, what sits above it) and never reads a cost or an exact shape.
 */
async function planOf(db, sql, args) {
    const raw = Object.values(await db.prepare(`EXPLAIN (FORMAT JSON, COSTS OFF) ${sql}`).get(...args))[0];
    const nodes = [];
    const walk = (node, above) => { nodes.push({ node, above }); (node.Plans || []).forEach((c) => walk(c, [...above, node['Node Type']])); };
    walk((typeof raw === 'string' ? JSON.parse(raw) : raw)[0].Plan, []);
    nodes.text = nodes.map(({ node, above }) => `${'  '.repeat(above.length)}${node['Node Type']}${node['Index Name'] ? ` using ${node['Index Name']}` : ''}`
        + `${node['Relation Name'] ? ` on ${node['Relation Name']}` : ''}${node['Index Cond'] ? `  [${node['Index Cond']}]` : ''}`).join('\n');
    return nodes;
}

/** deal_offers is read once, by an index scan of `index`, and nothing sorts: the rows come in the index's order. */
function readsInOrder(nodes, index) {
    const scans = nodes.filter(({ node }) => node['Relation Name'] === 'deal_offers');
    assert.strictEqual(scans.length, 1, `one read of deal_offers\n${nodes.text}`);
    const [{ node }] = scans;
    assert.match(node['Node Type'], /^Index (Only )?Scan$/, `an index scan\n${nodes.text}`);
    assert.strictEqual(node['Index Name'], index, nodes.text);
    assert.ok(!nodes.some(({ node: n }) => /Sort/.test(n['Node Type'])), `no sort\n${nodes.text}`);
    return node;
}

/** The SQL a listings call runs: the query itself, not a copy of it. */
function recording(db) {
    const seen = [];
    const wrap = (sql, st) => Object.fromEntries(['all', 'get', 'run'].filter((m) => typeof st[m] === 'function')
        .map((m) => [m, (...a) => { seen.push(sql); return st[m](...a); }]));
    return { db: { ...db, prepare: (sql) => wrap(sql, db.prepare(sql)) }, last: () => seen[seen.length - 1] };
}

/** The newest list as the rule says it: active, unmerged, created_at then seq, newest first. */
async function expected(db) {
    const all = await db.prepare('SELECT id, seq, created_at, status, merged_into FROM deal_offers').all();
    return all.filter((r) => r.status === 'active' && r.merged_into == null)
        .sort((a, b) => Number(b.created_at) - Number(a.created_at) || Number(b.seq) - Number(a.seq)).map((r) => r.id);
}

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
            const prod = await testDb();
            try {
                await seedProduction(prod);
                const rec = recording(prod.db);
                const listings = createListings({ store: { db: rec.db } });
                // The newest list as the planner chooses it, nothing switched off: page 1, page 21, and a page after a key.
                for (const offset of [0, 500]) {
                    await listings.newest(25, offset);
                    readsInOrder(await planOf(prod.db, rec.last(), [25, offset]), 'deal_offers_active_newest');
                }
                const [deep] = await listings.newest(1, 3000);
                const key = parseNewestKey(newestKey(deep));
                await listings.newestAfter(key, 25);
                const after = await planOf(prod.db, rec.last(), [key.createdAt, key.seq, 25]);
                const scan = readsInOrder(after, 'deal_offers_active_newest');
                assert.match(scan['Index Cond'] || '', /^\(ROW\(created_at, seq\) < ROW\(/, `the key is where the index scan starts\n${after.text}`);
                // The count walks every listed row through an index that holds only listed rows, or leads with status and
                // merged_into; whether it reads that index alone or with the table (index only, or bitmap) is up to
                // the visibility map, not this code, so the check does not ask.
                await listings.countActive();
                const count = await planOf(prod.db, rec.last(), []);
                const used = count.filter(({ node }) => node['Index Name']).map(({ node }) => node['Index Name']);
                assert.ok(used.length > 0 && used.every((i) => ['deal_offers_active_newest', 'deal_offers_listing'].includes(i)), `the count reads a listing index\n${count.text}`);
                assert.ok(!count.some(({ node }) => node['Node Type'] === 'Seq Scan'), `no read of the whole table\n${count.text}`);
            } finally {
                await prod.close();
            }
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
