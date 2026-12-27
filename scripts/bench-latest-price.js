'use strict';
// Synthetic upgrade benchmark only: 100,000 old offers, sources and observations in a temporary embedded PostgreSQL.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS } = require('../server/db');
const { createLatestPrices, UNDER_OLD, UNDER_LATEST } = require('../server/domain/latest-prices');
const { createListings } = require('../server/domain/listings');

(async () => {
    const n = Number(process.argv[2] || 100000);
    if (!Number.isInteger(n) || n < 1 || n > 200000) throw Error('row count must be 1..200000');
    const older = fs.mkdtempSync(path.join(process.env.OV_BENCH_DIR || os.tmpdir(), 'deals-before-latest-'));
    let db;
    try {
        for (const f of fs.readdirSync(MIGRATIONS).filter(f => /^00(0\d|1[0-6])_/.test(f)))
            fs.copyFileSync(path.join(MIGRATIONS, f), path.join(older, f));
        db = createDb({pglite:path.join(older,'data'),service:'deals-latest-bench'});
        await db.migrate({dir:older,log:{log(){},warn(){}}});
        // Keep the embedded database on disk and bound each fixture insertion transaction.
        for (let start=1;start<=n;start+=5000) {
            const end=Math.min(start+4999,n);
            await db.query(`INSERT INTO deal_offers (id,slug,title,url,url_norm,origin,created_at,updated_at)
                SELECT 'o'||i,'o'||i,'Offer '||i,'https://example.invalid/'||i,'https://example.invalid/'||i,'import',i,i
                FROM generate_series($1::integer,$2::integer) i`, [start,end]);
            await db.query(`INSERT INTO deal_offer_sources (id,offer_id,kind,ref_service,ref_type,ref_id,created_at,updated_at)
                SELECT 's'||i,'o'||i,'sources_item','sources','item','item'||i,0,0 FROM generate_series($1::integer,$2::integer) i`, [start,end]);
            await db.query(`INSERT INTO deal_price_observations (id,offer_id,source_id,observed_at,recorded_at,price,price_num,currency,origin)
                SELECT 'p'||i,'o'||i,'s'||i,1000+i,1000+i,(i%500)::text,i%500,CASE WHEN i%3=0 THEN 'EUR' ELSE 'USD' END,'import'
                FROM generate_series($1::integer,$2::integer) i`, [start,end]);
        }
        console.log('seeded '+n+' old rows of each kind');
        const before = Date.now();
        const upgrade = await db.migrate({ dir:MIGRATIONS, log:{log(){},warn(){}} });
        const migrationMs = Date.now()-before;
        const q = db.prepare('SELECT COUNT(*) AS n FROM deal_offers WHERE NOT latest_price_ready');
        assert.equal(Number((await q.get()).n),n,'all old offers pending; expand did not fill under DDL lock');
        const listings = createListings({store:{db}});
        const args = [3,'EUR',1000,30];
        const old = (await db.prepare(UNDER_OLD).all(...args)).map(r=>r.id);
        assert.deepEqual((await listings.under(...args)).map(r=>r.id),old,'old list still works during upgrade');
        const prices = createLatestPrices({store:{db,now:Date.now,tx:fn=>db.tx(fn)}});
        let offers=0,sources=0,maxBatchMs=0,batches=0;
        const begin = Date.now();
        for (;;) {
            const at=Date.now(), fill=await prices.backfill({batchSize:1000,batches:1});
            maxBatchMs=Math.max(maxBatchMs,Date.now()-at); batches++;
            offers+=fill.offers; sources+=fill.sources;
            if (!fill.offers_pending&&!fill.sources_pending) break;
            if (!fill.offers&&!fill.sources) throw Error('backfill made no progress');
        }
        assert.equal(offers,n); assert.equal(sources,n);
        assert.deepEqual((await listings.under(...args)).map(r=>r.id),old);
        await db.query('ANALYZE deal_offers');
        const plan=(await db.prepare('EXPLAIN '+UNDER_LATEST).all(...args)).map(r=>r['QUERY PLAN']).join('\n');
        assert.match(plan,/deal_offers_latest_price_list/);
        assert.doesNotMatch(plan,/deal_price_observations|SubPlan/);
        console.log(JSON.stringify({engine:'PGlite (no concurrent connection lock timing)',rows:n,migrationMs,
            applied:upgrade.applied.map(x=>({id:x.id,ms:x.ms})),fillAndVerifyMs:Date.now()-begin,batches,maxBatchMs,offers,sources}));
        console.log(plan);
    } finally { if (db) await db.close(); fs.rmSync(older,{recursive:true,force:true}); }
})().catch(err=>{console.error(err);process.exit(1);});
