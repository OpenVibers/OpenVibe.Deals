'use strict';
const assert = require('node:assert/strict');
const { createDb } = require('openvibe-sdk/db');
const { testDb } = require('./helpers/db');
const { createListings } = require('../server/domain/listings');
const { createLatestPrices, UNDER_LATEST, REFRESH_OLD, REFRESH_LATEST } = require('../server/domain/latest-prices');

(async () => {
    const t = await testDb();
    const { db } = t;
    try {
        const n = 3000;
        await db.query(`INSERT INTO deal_offers (id,slug,title,url,url_norm,origin,created_at,updated_at)
            SELECT 'o'||i,'o'||i,'Offer '||i,'https://example.invalid/'||i,'https://example.invalid/'||i,'import',i/2,i
            FROM generate_series(1,$1::integer) i`, [n]);
        await db.query(`INSERT INTO deal_offer_sources (id,offer_id,kind,ref_service,ref_type,ref_id,created_at,updated_at)
            SELECT 's'||i,'o'||i,'sources_item','sources','item','item'||i,0,0 FROM generate_series(1,$1::integer) i`, [n]);
        const insert = (id, offer, source, at, price, cur) => db.query(`INSERT INTO deal_price_observations
            (id,offer_id,source_id,observed_at,recorded_at,price,price_num,currency,origin)
            VALUES ($1,$2,$3,$4,$4,$5,$5::text::double precision,$6,'import')`, [id,offer,source,at,price,cur]);
        await db.query(`INSERT INTO deal_price_observations (id,offer_id,source_id,observed_at,recorded_at,price,price_num,currency,origin)
            SELECT 'p'||i,'o'||i,'s'||i,1000+i,1000+i,(i%500)::text,i%500,CASE WHEN i%3=0 THEN 'EUR' ELSE 'USD' END,'import'
            FROM generate_series(1,$1::integer) i`, [n]);
        const latest = () => db.prepare('SELECT latest_price_id, latest_price_num, latest_currency, latest_observed_at FROM deal_offers WHERE id = ?').get('o1');
        const expectLatest = async (id, price, currency, at) => assert.deepEqual(await latest(),
            { latest_price_id: id, latest_price_num: price, latest_currency: currency, latest_observed_at: at });
        await expectLatest('p1',1,'USD',1001);
        await insert('late','o1','s1',900,'99','USD');
        await expectLatest('p1',1,'USD',1001);
        await insert('tie','o1','s1',1001,'7','EUR');
        await expectLatest('tie',7,'EUR',1001);
        await db.query("UPDATE deal_price_observations SET price='8',price_num=8 WHERE id='tie'");
        await expectLatest('tie',8,'EUR',1001);
        await db.query("UPDATE deal_price_observations SET observed_at=800 WHERE id='tie'");
        await expectLatest('p1',1,'USD',1001);
        await db.query("UPDATE deal_price_observations SET observed_at=1100 WHERE id='tie'");
        await expectLatest('tie',8,'EUR',1100);
        // An existing earlier sequence corrected to the same time must not displace the tie.
        await db.query("UPDATE deal_price_observations SET observed_at=1100 WHERE id='p1'");
        await expectLatest('tie',8,'EUR',1100);
        await db.query("UPDATE deal_price_observations SET observed_at=1001 WHERE id='p1'");
        await db.query("DELETE FROM deal_price_observations WHERE id='tie'");
        await expectLatest('p1',1,'USD',1001);
        await db.query("UPDATE deal_offers SET merged_into='o1' WHERE id='o2'");
        await db.query("UPDATE deal_offers SET status='disabled' WHERE id='o3'");
        await db.query("UPDATE deal_offer_sources SET removed_at=1100 WHERE id='s4'");
        await insert('unknown','o5','s5',5000,null,null);
        const listings = createListings({store:{db}});
        const old = db.prepare(`SELECT o.* FROM deal_offers o JOIN deal_price_observations p ON p.id = (SELECT id FROM deal_price_observations WHERE offer_id=o.id ORDER BY observed_at DESC,seq DESC LIMIT 1)
            WHERE o.status='active' AND o.merged_into IS NULL AND p.price_num IS NOT NULL AND p.price_num<=? AND p.currency=? AND p.observed_at>?
            ORDER BY o.created_at DESC,o.seq DESC LIMIT ?`);
        const matrix = async () => {
            for (const max of [25,100,500]) for (const cur of ['USD','EUR']) for (const limit of [1,20,100]) {
                const args=[max,cur,1020,limit];
                assert.deepEqual((await listings.under(...args)).map(r=>r.id),(await old.all(...args)).map(r=>r.id), args.join('/'));
            }
        };
        await matrix();
        await db.query("UPDATE deal_offer_sources SET ref_id='item1',ref_part='second' WHERE id='s2'");
        await db.query("UPDATE deal_offer_sources SET removed_at=1000 WHERE id='s10'");
        const refreshMatrix = async (label) => {
            for (const at of [1020,1600,4300,6000]) for (const checked of [500,1020,6000]) for (const limit of [5,50,100]) {
                const args = [at,checked,limit];
                assert.deepEqual(await db.prepare(REFRESH_LATEST).all(...args), await db.prepare(REFRESH_OLD).all(...args), label);
            }
        };
        await refreshMatrix('source MAX over individual sources, retaining active/removal/ref_id semantics');
        await db.query("UPDATE deal_offer_sources SET refresh_checked_at=1000 WHERE id='s1'");
        await refreshMatrix('an item asked about recently is skipped the same way by both queries');
        await db.query("DELETE FROM deal_price_observations WHERE id='p6'");
        assert.deepEqual(await db.prepare("SELECT latest_price_id,latest_observed_at,latest_price_ready FROM deal_offers WHERE id='o6'").get(),
            { latest_price_id:null, latest_observed_at:null, latest_price_ready:true });
        assert.deepEqual(await db.prepare("SELECT latest_observed_at,latest_price_ready FROM deal_offer_sources WHERE id='s6'").get(),
            { latest_observed_at:null, latest_price_ready:true });
        // A moved correction maintains the old and new parent, and a rolled-back write leaves neither changed.
        await db.query("UPDATE deal_price_observations SET offer_id='o6',source_id='s6' WHERE id='p7'");
        assert.equal((await db.prepare("SELECT latest_price_id FROM deal_offers WHERE id='o6'").get()).latest_price_id,'p7');
        assert.equal((await db.prepare("SELECT latest_price_id FROM deal_offers WHERE id='o7'").get()).latest_price_id,null);
        assert.equal((await db.prepare("SELECT latest_observed_at FROM deal_offer_sources WHERE id='s7'").get()).latest_observed_at,null);
        await assert.rejects(db.tx(async () => { await insert('rollback','o1','s1',5001,'17','USD'); throw Error('cancel'); }), /cancel/);
        await expectLatest('p1',1,'USD',1001);

        // Old rows need no guess: while backfill is incomplete the reader uses the exact old query.
        const pending = ['o1','o6','o20'];
        for (const id of pending) await db.prepare("UPDATE deal_offers SET latest_price_ready=false,latest_price_id=NULL,latest_price_num=NULL,latest_currency=NULL,latest_observed_at=NULL WHERE id=?").run(id);
        await db.query("UPDATE deal_offer_sources SET latest_price_ready=false,latest_observed_at=NULL WHERE id IN ('s1','s6','s20')");
        let clock = 0;
        const warnings = [];
        const prices = createLatestPrices({store:{db,now:()=>clock,tx:fn=>db.tx(fn)},log:{warn:(...args)=>warnings.push(args)}});
        await matrix();
        let fill = await prices.backfill({batchSize:2,batches:1});
        assert.equal(fill.offers,2); assert.equal(fill.sources,2);
        assert.equal(fill.offers_pending,true); assert.equal(fill.sources_pending,true);
        fill = await prices.backfill({batchSize:2,batches:2});
        assert.equal(fill.offers,1); assert.equal(fill.sources,1);
        assert.equal(fill.offers_pending,false); assert.equal(fill.sources_pending,false);
        await matrix();
        await expectLatest('p1',1,'USD',1001);
        assert.equal((await prices.checkSample(0,n)).offers.mismatches,0);
        await db.query("UPDATE deal_offers SET latest_price_num=123 WHERE id='o1'");
        await db.query("UPDATE deal_offer_sources SET latest_observed_at=99999 WHERE id='s1'");
        const drift = await prices.checkSample(0,n);
        assert.equal(drift.offers.mismatches,1); assert.equal(drift.sources.mismatches,1);
        assert.equal(warnings.length,1);
        assert.deepEqual(prices.status().sample,drift);
        assert.equal((await prices.tick()).check,undefined,'same day does not resample');
        clock += 86_400_000;
        assert.ok((await prices.tick()).check,'next day resamples');
        await db.query("UPDATE deal_price_observations SET price_num=1 WHERE id='p1'");
        await expectLatest('p1',1,'USD',1001);
        // On PostgreSQL the test's handle is the DML-only runtime role, for which ANALYZE is skipped with a
        // warning; the schema owner (as autovacuum in production) gathers the statistics the planner uses.
        if (t.directUrl) {
            const owner = createDb({ url: t.directUrl, service: 'deals-test-analyze', max: 1 });
            try { await owner.query('ANALYZE deal_offers'); } finally { await owner.close(); }
        } else await db.query('ANALYZE deal_offers');
        const plan = (await db.prepare('EXPLAIN '+UNDER_LATEST).all(1,'EUR',1020,100)).map(r=>r['QUERY PLAN']).join('\n');
        assert.match(plan,/deal_offers_latest_price_list/,plan);
        assert.doesNotMatch(plan,/deal_price_observations|SubPlan/,plan);
        console.log(plan);
        console.log('latest-price: late, equal, corrected, deleted, merged, disabled, unknown and 3000-offer list equivalence');
    } finally { await t.close(); }
})().catch(err => { console.error(err); process.exit(1); });
