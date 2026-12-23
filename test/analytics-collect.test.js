'use strict';
/**
 * Deals' request analytics wiring (plan-analytics-1219 P1; the collector is openvibe-sdk analytics.forService and
 * is tested there): configured, a request to the API is labelled with its /api/v1 mount and sent once with the
 * ingest-scoped service token when the process stops, after the store closed; a restore drill (DEALS_WORKER=off)
 * mounts nothing.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/boot');
const { createLifecycle } = require('../server/index');

(async () => {
    const steps = [];
    const batches = [];
    const ingest = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => { steps.push('ingest'); batches.push({ auth: req.headers.authorization, body: JSON.parse(raw) }); res.writeHead(202).end(); });
    });
    await new Promise((r) => ingest.listen(0, '127.0.0.1', r));
    const env = {
        ANALYTICS_INGEST_URL: `http://127.0.0.1:${ingest.address().port}/api/v1/analytics/ingest`,
        ANALYTICS_VISITOR_KEY: Buffer.alloc(32, 23).toString('base64url'),
    };

    await check('a restore drill (DEALS_WORKER=off) mounts no collector', async () => {
        const t = await boot({ env });
        assert.strictEqual(t.ctx.analytics, null);
        await t.close();
    });

    await check('a request is sent once, labelled with its mount, by the last close step', async () => {
        const t = await boot({ env: { ...env, DEALS_WORKER: 'on' } });
        assert.ok(t.ctx.analytics, 'configured: the collector is mounted');
        const close = t.ctx.store.close.bind(t.ctx.store);
        t.ctx.store.close = (...a) => { steps.push('store.close'); return close(...a); };
        const server = http.createServer(t.app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/offers/nope`);
        await r.arrayBuffer();
        assert.strictEqual(batches.length, 0, 'nothing is sent before the stop');
        await createLifecycle({ server, ctx: t.ctx, exit: () => {}, signals: false }).stop('SIGTERM');
        assert.deepStrictEqual(steps, ['store.close', 'ingest']);
        assert.match(batches[0].auth, /^Bearer \S+$/);
        const [e, ...more] = batches[0].body.events;
        assert.strictEqual(more.length, 0, 'one request, one event');
        assert.strictEqual(e.site, 'openvibe.deals');
        assert.strictEqual(e.route, '/api/v1/offers/:id');
        try { await t.close(); } catch { /* the lifecycle above already closed the store */ }
    });

    ingest.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
