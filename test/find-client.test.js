'use strict';
/**
 * Deals' OpenVibe Find client through the pinned openvibe-sdk (plan-find-1221 follow-up): the operator sets
 * DEALS_FIND_KEY and DEALS_FIND_URL, then turns DEALS_FIND on. Until all three are set the fill stays off and the log
 * names what is missing. With all three, a fill goes through the SDK's own exchange.find to a stand-in Find origin that
 * answers with openvibe-sdk/find's createFindFake: Deals' key as Bearer, POST /v1/find, one request per profile and
 * never a second one after a 503, and a page left mid-read hangs up on Find.
 *
 *   node test/find-client.test.js
 */
const assert = require('assert');
const http = require('http');
const { createFindFake } = require('openvibe-sdk/find');
const { createFind } = require('../server/clients/find');
const { createDealFill } = require('../server/domain/deal-fill');
const { load } = require('../server/config');

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failures++; console.log(`  ✗ ${name}\n    ${err && err.stack}`); }
}

const fake = createFindFake();
const seen = [];
let mode = 'answer';
let hold = null;
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
        const hit = { method: req.method, url: req.url, auth: req.headers.authorization || null, body: JSON.parse(body || 'null'), closed: false };
        seen.push(hit);
        res.on('close', () => { if (!res.writableFinished) hit.closed = true; });
        const json = (status, o) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (req.method !== 'POST' || req.url !== '/v1/find') return json(404, { error: { message: 'not here' } });
        if (mode === 'down') return json(503, { error: { message: 'busy' } });
        if (mode === 'hold') { await hold; if (res.destroyed) return; }
        json(200, await fake.find(hit.body));
    });
});

const env = (more) => ({ ...process.env, DEALS_FIND: '', DEALS_FIND_KEY: '', DEALS_FIND_URL: '', ...more });
const catalog = { normAlias: () => null, matchAlias: async () => null };

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const warns = [];
    const log = { warn: (m) => warns.push(m) };
    const made = (more) => { warns.length = 0; return createFind(load(env(more)), { log }); };
    const fillWith = (more) => {
        warns.length = 0;
        const config = load(env(more));
        return createDealFill({ config, catalog, publication: {}, find: createFind(config, { log }), timeoutMs: 5000 });
    };
    try {
        await check('off unless DEALS_FIND=on: no client, and nothing said', async () => {
            assert.strictEqual(made({ DEALS_FIND_KEY: 'k', DEALS_FIND_URL: origin }), null);
            assert.deepStrictEqual(warns, []);
        });

        await check('on before the key and the Find origin are set: still off, and the log names what to set', async () => {
            assert.strictEqual(made({ DEALS_FIND: 'on' }), null);
            assert.deepStrictEqual(warns, ['[OpenVibe.Deals] Find is off: DEALS_FIND=on, but DEALS_FIND_KEY and DEALS_FIND_URL are not set']);
            assert.strictEqual(made({ DEALS_FIND: 'on', DEALS_FIND_URL: origin }), null);
            assert.deepStrictEqual(warns, ['[OpenVibe.Deals] Find is off: DEALS_FIND=on, but DEALS_FIND_KEY is not set']);
            assert.strictEqual(made({ DEALS_FIND: 'on', DEALS_FIND_KEY: 'k' }), null);
            assert.deepStrictEqual(warns, ['[OpenVibe.Deals] Find is off: DEALS_FIND=on, but DEALS_FIND_URL is not set']);
            assert.strictEqual(fillWith({ DEALS_FIND: 'on', DEALS_FIND_KEY: 'k' }).enabled(), false, 'the fill box stays hidden');
            assert.strictEqual(seen.length, 0, 'nothing was sent');
        });

        await check('a Find origin with a path is refused by the SDK: off, the key never in the log', async () => {
            assert.strictEqual(made({ DEALS_FIND: 'on', DEALS_FIND_KEY: 'sk-secret-key', DEALS_FIND_URL: `${origin}/v1` }), null);
            assert.strictEqual(warns.length, 1);
            assert.ok(/Find is off: .*findUrl is an http\(s\) origin/.test(warns[0]), warns[0]);
            assert.ok(!warns[0].includes('sk-secret-key'));
        });

        const on = { DEALS_FIND: 'on', DEALS_FIND_KEY: 'deals-exchange-key', DEALS_FIND_URL: origin };

        await check('with the key, the origin and the switch: the pinned SDK\'s exchange.find fills the form', async () => {
            const fill = fillWith(on);
            assert.deepStrictEqual(warns, [], 'nothing said: the pinned openvibe-sdk has exchange.find');
            assert.strictEqual(fill.enabled(), true);
            seen.length = 0;
            const r = await fill.fill('usr_a', { url: 'https://www.timberland.co.jp/sonic?utm_source=ig' });
            assert.deepStrictEqual(seen.map((s) => `${s.method} ${s.url} ${s.auth}`), ['POST /v1/find Bearer deals-exchange-key', 'POST /v1/find Bearer deals-exchange-key']);
            assert.deepStrictEqual(seen.map((s) => s.body.profile).sort(), ['deal', 'product']);
            assert.ok(seen.every((s) => s.body.url === 'https://www.timberland.co.jp/sonic' && s.body.private === true && s.body.max_cost_usd === 0.05));
            assert.strictEqual(r.fields.price.value, '39600');
            assert.strictEqual(r.fields.currency.value, 'JPY');
            assert.strictEqual(r.fields.price.status, 'confirmed');
            assert.ok(r.fields.price.sources.some((s) => s.url === 'https://www.timberland.co.jp/'));
        });

        await check('Find answers 503: one request per profile, never sent again, and an error, not "nothing found"', async () => {
            const fill = fillWith(on);
            seen.length = 0;
            mode = 'down';
            try {
                await assert.rejects(fill.fill('usr_b', { url: 'https://www.timberland.co.jp/sonic' }), (e) => e.status === 502 && e.code === 'find.unavailable');
                assert.strictEqual(seen.length, 2, 'a paid call is not retried');
            } finally { mode = 'answer'; }
        });

        await check('the page is left while Find reads: the SDK hangs up on Find, and the fill says stopped', async () => {
            const fill = fillWith(on);
            seen.length = 0;
            let release;
            hold = new Promise((r) => { release = r; });
            mode = 'hold';
            const ac = new AbortController();
            try {
                const p = fill.fill('usr_c', { url: 'https://www.timberland.co.jp/sonic' }, { signal: ac.signal });
                while (seen.length < 2) await new Promise((r) => setTimeout(r, 5));
                ac.abort();
                await assert.rejects(p, (e) => e.status === 503 && e.code === 'find.stopped');
                for (let i = 0; i < 200 && !seen.every((s) => s.closed); i++) await new Promise((r) => setTimeout(r, 5));
                assert.ok(seen.every((s) => s.closed), 'both requests were closed before Find answered');
            } finally { mode = 'answer'; release(); }
        });
    } finally {
        server.closeAllConnections();
        server.close();
    }
    console.log(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
