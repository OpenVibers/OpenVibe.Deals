'use strict';
const assert = require('node:assert/strict');
const { boot } = require('./helpers/boot');
(async () => {
    const warnings=[];
    const t=await boot({log:{log(){},error(){},warn:(...args)=>warnings.push(args)}});
    try {
        const { db }=t.ctx.store;
        const check=async(route='/readyz')=>(await t.get(route)).json().checks.latest_prices;
        assert.equal((await check()).status,'skipped','no observation of the projection yet');
        await db.query(`INSERT INTO deal_offers (id,slug,title,url,url_norm,origin,created_at,updated_at)
            VALUES ('o','o','Offer','https://example.invalid','https://example.invalid','import',0,0)`);
        await db.query(`INSERT INTO deal_offer_sources (id,offer_id,kind,ref_service,ref_type,ref_id,created_at,updated_at)
            VALUES ('s','o','sources_item','sources','item','item',0,0)`);
        await db.query(`INSERT INTO deal_price_observations (id,offer_id,source_id,observed_at,recorded_at,price,price_num,currency,origin)
            VALUES ('p','o','s',1000,1000,'10',10,'USD','import')`);
        await t.ctx.latestPrices.tick();
        const clean=await check('/api/ready');
        assert.equal(clean.status,'ok');
        assert.equal(clean.detail.sample.offers.checked,1);
        assert.equal(clean.detail.sample.offers.mismatches,0);
        await db.query("UPDATE deal_offers SET latest_price_num=20 WHERE id='o'");
        await t.ctx.latestPrices.checkSample();
        const drift=await check();
        assert.equal(drift.status,'fail');
        assert.equal(drift.detail.sample.offers.mismatches,1);
        assert.equal(drift.detail.sample.sources.mismatches,0);
        assert.ok(warnings.some(x=>String(x[0]).includes('projection disagrees')));
    } finally { await t.close(); }
    console.log('latest price readiness: absent sample, clean sample, drift detail and warning on both routes');
})().catch(err=>{console.error(err);process.exit(1);});
