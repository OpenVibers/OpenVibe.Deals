'use strict';
// Paste a link or a photo to fill in a deal (plan-find-1221 step 6, the owner 12-23). OpenVibe Find reads it with the
// `deal` and `product` profiles; the person sees every filled field with its pages and changes it before posting; the
// product is matched to one Deals has (read only); a shoe links OpenVibe.Shoes. Off by default; one person's double
// click is one call, two people never share one; a Find that fails or is late is an error, never "nothing found".
// Find is openvibe-sdk/find's createFindFake, so each request Deals sends is checked the way exchange.find checks it.
const assert = require('assert');
const { createFindFake } = require('openvibe-sdk/find');
const { boot, check, done } = require('./helpers/boot');

const SOURCES = [
    { n: 1, url: 'https://www.timberland.co.jp/sonic', title: 'Timberland Japan' },
    { n: 2, url: 'https://news.example/sonic-timberland', title: 'Sonic x Timberland boot' },
    { n: 3, url: 'https://www.soleretriever.com/sonic', title: 'Sole Retriever' },
];
const DEAL = {
    things: [{ name: 'Sonic x Timberland 6-Inch Boot', kind: 'shoe', confidence: 'high', matches: [], facts: [
        { field: 'product', value: 'Sonic the Hedgehog 35th Anniversary x Timberland 6-Inch Boot', status: 'confirmed', sources: [1, 2] },
        { field: 'price', value: { amount: 39600, currency: 'JPY' }, status: 'confirmed', sources: [1, 2], others: [{ value: { amount: 42000, currency: 'JPY' }, status: 'reported', sources: [3] }] },
        { field: 'store', value: 'Timberland Japan', status: 'reported', sources: [1] },
        { field: 'ends', value: '2026-12-23T09:59:00+09:00', status: 'confirmed', sources: [1] },
    ] }],
    sources: SOURCES, gaps: [],
};
const PRODUCT = {
    things: [{ name: 'Timberland 6-Inch Boot Sonic', kind: 'product', confidence: 'high', matches: [], facts: [
        { field: 'model', value: '6-Inch Boot', status: 'confirmed', sources: [1] },
        { field: 'code', value: '0195438123456', status: 'confirmed', sources: [1] },
    ] }],
    sources: SOURCES, gaps: [],
};
const NOTHING = { things: [], sources: [], gaps: ['Nothing in the photo could be named.'] };

/**
 * exchange.find as openvibe-sdk/find's createFindFake answers it: any link (its words hold https://) reads DEAL with the
 * `deal` profile and PRODUCT with `product`, and a photo alone names nothing. Records each call with its signal; a check may swap `plan` to fail,
 * hold or answer otherwise.
 */
function makeFind() {
    const fakes = { deal: createFindFake({ answers: { 'https://': DEAL } }), product: createFindFake({ answers: { 'https://': PRODUCT } }) };
    const f = async (input, opts) => { f.calls.push({ input, signal: opts && opts.signal }); return await f.plan(input); };
    f.calls = [];
    f.plan = (input) => fakes[input.profile].find(input);
    return f;
}
/** A submit form field's value (the last on the page: the fill box above it keeps what was pasted). */
const field = (page, name) => ([...page.matchAll(new RegExp(`name="${name}"[^>]*value="([^"]*)"`, 'g'))].pop() || [])[1];

(async () => {
    const find = makeFind();
    const off = await boot({ find });
    try {
        await check('off by default: no fill box, and the two routes answer 404 without calling Find', async () => {
            const alice = off.network.addUser('alice');
            const page = await off.get('/submit', { as: alice });
            assert.ok(!page.text.includes('/submit/fill'), 'no fill box');
            assert.ok(page.text.includes('Deals never fills in a price'), 'the old words');
            assert.strictEqual((await off.get('/submit/fill', { as: alice, form: { url: 'https://www.timberland.co.jp/sonic' } })).status, 404);
            assert.strictEqual((await off.get('/api/v1/offers/fill', { as: alice, json: { url: 'https://www.timberland.co.jp/sonic' } })).status, 404);
            assert.strictEqual(find.calls.length, 0);
        });
    } finally { await off.close(); }

    await check('a mistyped OV_SHOES_URL drops the shoe link; it never stops Deals from starting', async () => {
        const { createDealFill } = require('../server/domain/deal-fill');
        const catalog = { normAlias: () => null, matchAlias: async () => null };
        assert.doesNotThrow(() => createDealFill({ config: { find: { enabled: false }, shoesUrl: 'open.shoes' }, catalog, publication: {} }));
        const on = createDealFill({ config: { find: { enabled: true }, shoesUrl: 'open.shoes' }, catalog, publication: {}, find: async (input) => JSON.parse(JSON.stringify(input.profile === 'deal' ? DEAL : PRODUCT)) });
        const r = await on.fill('usr_x', { url: 'https://www.timberland.co.jp/sonic' });
        assert.strictEqual(r.shoes, null);
        assert.strictEqual(r.fields.price.value, '39600');
    });

    await check('the dollar limit per call: DEALS_FIND_MAX_USD, and 0.05 when it is unset, zero or not a number', async () => {
        const load = (v) => require('../server/config').load({ ...process.env, DEALS_FIND_MAX_USD: v }).find.maxCostUsd;
        assert.strictEqual(load('0.02'), 0.02);
        for (const v of ['', '0', '-1', 'lots']) assert.strictEqual(load(v), 0.05, `DEALS_FIND_MAX_USD=${v}`);
        const seen = [];
        const { createDealFill } = require('../server/domain/deal-fill');
        const catalog = { normAlias: () => null, matchAlias: async () => null };
        const on = createDealFill({ config: { find: { enabled: true, maxCostUsd: 0.02 } }, catalog, publication: {}, find: async (input) => { seen.push(input.max_cost_usd); return JSON.parse(JSON.stringify(input.profile === 'deal' ? DEAL : PRODUCT)); } });
        await on.fill('usr_x', { url: 'https://www.timberland.co.jp/sonic' });
        assert.deepStrictEqual(seen, [0.02, 0.02]);
    });

    await check('a response already closed and unfinished when asked counts as left; open, finished or closed later behave', async () => {
        const { EventEmitter } = require('events');
        const { leftSignal } = require('../server/http/errors');
        const res = (state) => Object.assign(new EventEmitter(), { closed: false, destroyed: false, writableFinished: false }, state);
        assert.strictEqual(leftSignal(res({ destroyed: true })).aborted, true, 'destroyed before the listener attached');
        assert.strictEqual(leftSignal(res({ closed: true })).aborted, true, 'closed before the listener attached');
        assert.strictEqual(leftSignal(res({ closed: true, destroyed: true, writableFinished: true })).aborted, false, 'answered, then closed');
        const open = res();
        const s = leftSignal(open);
        assert.strictEqual(s.aborted, false, 'still open');
        open.closed = true; open.emit('close');
        assert.strictEqual(s.aborted, true, 'closed after it attached');
        const done = res();
        const d = leftSignal(done);
        done.writableFinished = true; done.closed = true; done.emit('close');
        assert.strictEqual(d.aborted, false, 'finished, then closed');
    });

    // Fills are capped at 6 a minute per person: each check starts a new minute.
    let limitsAt = Date.now();
    const t = await boot({ find, env: { DEALS_FIND: 'on', DEALS_FIND_TIMEOUT_MS: '1000' }, limitsNow: () => limitsAt });
    const step = (name, fn) => check(name, async () => { limitsAt += 61_000; await fn(); });
    const [alice, bob] = ['alice', 'bob'].map((n) => t.network.addUser(n));
    try {
        const boot6 = (await t.ctx.catalog.resolve({ name: 'Timberland 6-Inch Boot', gtin: '0195438123456' }, { actor: alice.subject })).product;
        const aliases = async () => (await t.ctx.catalog.aliases(boot6.id)).length;
        const before = await aliases();

        await step('a link fills the form, each field with its pages and what other pages say', async () => {
            find.calls.length = 0;
            const r = await t.get('/submit/fill', { as: alice, form: { url: 'https://www.timberland.co.jp/sonic?utm_source=ig' } });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            assert.deepStrictEqual(find.calls.map((c) => c.input.profile).sort(), ['deal', 'product']);
            assert.ok(find.calls.every((c) => c.input.url === 'https://www.timberland.co.jp/sonic' && c.input.private === true), 'the link without tracking, private');
            assert.ok(find.calls.every((c) => c.input.max_cost_usd === 0.05), 'each paid call carries the default dollar limit');
            assert.strictEqual(field(r.text, 'url'), 'https://www.timberland.co.jp/sonic');
            assert.strictEqual(field(r.text, 'price'), '39600');
            assert.strictEqual(field(r.text, 'currency'), 'JPY');
            assert.strictEqual(field(r.text, 'expires_at'), '2026-12-23T00:59', 'the stated end, in UTC');
            assert.strictEqual(field(r.text, 'product_gtin'), '0195438123456');
            assert.ok(/id="src-price">Filled in\. Confirmed by <a href="https:\/\/www\.timberland\.co\.jp\/sonic"[^>]*>Timberland Japan<\/a>, <a [^>]*>Sonic x Timberland boot<\/a>\. Other pages say JPY 42000 \(<a href="https:\/\/www\.soleretriever\.com\/sonic"/.test(r.text), 'the price says its pages and the other value');
            assert.ok(/id="src-store_name">Filled in\. Said by <a/.test(r.text), 'a reported field says so');
            assert.ok(r.text.includes('aria-describedby="src-price"'));
            assert.ok(r.text.includes('Check each one against the store'));
            assert.ok(r.text.includes('href="https://open.shoes/shoes?q=Sonic%20x%20Timberland%206-Inch%20Boot"') && r.text.includes('its page on OpenVibe.Shoes'), 'a shoe links OpenVibe.Shoes');
            assert.ok(r.text.includes(`name="product_slug" value="${boot6.slug}" checked`) && r.text.includes(`href="/p/${boot6.slug}"`), 'the product we already have');
            assert.strictEqual(await aliases(), before, 'matching added no alias');
            assert.ok(/private/.test(r.headers.get('cache-control')), 'never cached');
            assert.strictEqual((await t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM deal_offers').get()).n, 0, 'nothing posted');
        });

        await step('the person changes a field and posts: their words, linked to the matched product', async () => {
            const short = await t.get('/submit', { as: alice, form: { url: 'https://www.timberland.co.jp/sonic', title: 'no', product_slug: boot6.slug } });
            assert.strictEqual(short.status, 422);
            assert.ok(short.text.includes(`name="product_slug" value="${boot6.slug}" checked`), 'an error keeps the matched product');
            const offer = await t.submit(alice, { url: 'https://www.timberland.co.jp/sonic', title: 'Sonic boot, my words', price: '39600', currency: 'JPY', product_slug: boot6.slug });
            assert.strictEqual(offer.title, 'Sonic boot, my words');
            assert.strictEqual(offer.product_id, boot6.id);
        });

        await step('the API answers the same fields as data', async () => {
            const r = await t.get('/api/v1/offers/fill', { as: bob, json: { url: 'https://shop.example/boot' } });
            assert.strictEqual(r.status, 200, r.text);
            const b = r.json();
            assert.strictEqual(b.fields.price.value, '39600');
            assert.strictEqual(b.fields.price.status, 'confirmed');
            assert.deepStrictEqual(b.fields.price.others, [{ value: 'JPY 42000', sources: [{ url: 'https://www.soleretriever.com/sonic', title: 'Sole Retriever' }] }]);
            assert.strictEqual(b.product.slug, boot6.slug);
            assert.strictEqual(b.recognised, true);
        });

        await step('a photo of nothing fills nothing and says why; a failed Find is an error, not "nothing"', async () => {
            const none = await t.get('/submit/fill', { as: alice, form: { image_url: 'https://img.example/table.jpg' } });
            assert.strictEqual(none.status, 200);
            assert.ok(none.text.includes('Nothing was filled in.') && none.text.includes('Nothing in the photo could be named.'));
            const plan = find.plan;
            find.plan = async () => { throw Object.assign(new Error('upstream 503'), { status: 503 }); };
            try {
                const bad = await t.get('/submit/fill', { as: alice, form: { url: 'https://shop.example/boot' } });
                assert.strictEqual(bad.status, 502);
                assert.ok(bad.text.includes('That could not be read just now') && !bad.text.includes('Nothing was filled in.'));
                assert.strictEqual(field(bad.text, 'url'), 'https://shop.example/boot', 'the link stays in the box');
                find.plan = async () => ({ hello: 'not an answer' });
                assert.strictEqual((await t.get('/api/v1/offers/fill', { as: alice, json: { url: 'https://shop.example/boot' } })).status, 502, 'an unreadable answer is an error');
            } finally { find.plan = plan; }
        });

        await step('one read failing while the other names nothing is an error, never "nothing found"', async () => {
            const plan = find.plan;
            try {
                for (const broken of ['deal', 'product']) {
                    find.plan = async (input) => { if (input.profile === broken) throw Object.assign(new Error('upstream 503'), { status: 503 }); return { ...NOTHING }; };
                    const api = await t.get('/api/v1/offers/fill', { as: bob, json: { url: 'https://shop.example/half' } });
                    assert.strictEqual(api.status, 502, `${broken} failed: ${api.text.slice(0, 200)}`);
                    const page = await t.get('/submit/fill', { as: bob, form: { url: 'https://shop.example/half' } });
                    assert.strictEqual(page.status, 502, `${broken} failed on the page`);
                    assert.ok(page.text.includes('That could not be read just now') && !page.text.includes('Nothing was filled in.'));
                }
            } finally { find.plan = plan; }
        });

        await step('a huge answer is cut to what a field shows: no 500, no stall', async () => {
            const plan = find.plan;
            const many = Array.from({ length: 2000 }, (_, i) => ({ n: i + 1, url: `https://s${i}.example/p`, title: `Page ${i}` }));
            const all = many.map((s) => s.n);
            try {
                find.plan = async (input) => (input.profile === 'deal'
                    ? { things: [{ name: 'Boot', kind: 'product', facts: [{ field: 'price', value: { amount: 10, currency: 'USD' }, status: 'reported', sources: all, others: Array.from({ length: 40 }, (_, i) => ({ value: { amount: 11 + i, currency: 'USD' }, sources: all })) }] }], sources: many, gaps: [] }
                    : { things: [], sources: [], gaps: [] });
                const r = await t.get('/api/v1/offers/fill', { as: bob, json: { url: 'https://shop.example/huge' } });
                assert.strictEqual(r.status, 200, r.text.slice(0, 200));
                const price = r.json().fields.price;
                assert.strictEqual(price.sources.length, 10, 'at most 10 pages under a field');
                assert.strictEqual(price.others.length, 10, 'at most 10 other values');
                assert.ok(price.others.every((o) => o.sources.length === 10));
                find.plan = async () => ({ things: [], sources: [], gaps: new Array(300000).fill('Nothing could be named.') });
                const none = await t.get('/api/v1/offers/fill', { as: bob, json: { url: 'https://shop.example/huge-gaps' } });
                assert.strictEqual(none.status, 200, none.text.slice(0, 200));
                assert.deepStrictEqual(none.json().gaps, ['Nothing could be named.']);
            } finally { find.plan = plan; }
        });

        await step('a double click is one call; two people at once never share one', async () => {
            const plan = find.plan;
            let release;
            const gate = new Promise((r) => { release = r; });
            find.plan = async (input) => { await gate; return plan(input); };
            find.calls.length = 0;
            // Find is held until all three requests are inside fill(), where a request joins one already running: a
            // slow runner can bring alice's second click there after Find was called for the first.
            const { fill } = t.ctx.dealFill;
            let entered = 0;
            let allIn;
            const inside = new Promise((r) => { allIn = r; });
            // A request answered before it got there counts too: the asserts below say what went wrong, nothing hangs.
            const arrived = () => { if (++entered === 3) allIn(); };
            t.ctx.dealFill.fill = (...args) => { const p = fill(...args); arrived(); return p; };
            try {
                const form = { url: 'https://www.timberland.co.jp/sonic' };
                const runs = [t.get('/submit/fill', { as: alice, form }), t.get('/submit/fill', { as: alice, form }), t.get('/submit/fill', { as: bob, form })];
                const early = runs.map((run) => run.then((r) => { if (r.status !== 200) arrived(); return r; }));
                await inside;
                release();
                const out = await Promise.all(early);
                assert.ok(out.every((r) => r.status === 200 && field(r.text, 'price') === '39600'));
                assert.strictEqual(find.calls.length, 4, 'alice once (two profiles), bob once');
            } finally { find.plan = plan; t.ctx.dealFill.fill = fill; }
        });

        await step('a late Find ends at the timeout and its answer is dropped', async () => {
            const plan = find.plan;
            let late;
            find.plan = (input) => new Promise((r) => { late = () => r(plan(input)); });
            find.calls.length = 0;
            try {
                const started = Date.now();
                const r = await t.get('/submit/fill', { as: alice, form: { url: 'https://shop.example/slow' } });
                assert.ok(Date.now() - started < 5000, 'answered at the 1 s timeout, not when Find did');
                assert.strictEqual(r.status, 502);
                assert.ok(r.text.includes('Reading that took too long'));
                assert.ok(find.calls.every((c) => c.signal && c.signal.aborted), 'the call was told to stop');
                late();
                const again = await t.get('/submit/fill', { as: alice, form: { url: 'https://shop.example/slow' } });
                assert.strictEqual(again.status, 502, 'the late answer filled nothing; a retry is a new call');
                late();
            } finally { find.plan = plan; }
        });

        await step('signed out or no link: asked to sign in, or told what to paste', async () => {
            const anon = await t.get('/submit/fill', { form: { url: 'https://shop.example/boot', csrf: 'x' } });
            assert.strictEqual(anon.status, 303);
            const empty = await t.get('/submit/fill', { as: alice, form: { url: 'javascript:alert(1)' } });
            assert.strictEqual(empty.status, 422);
            assert.ok(empty.text.includes('Paste a link that starts with https://'));
        });
    } finally { await t.close(); }

    // Leaving while it reads (a 60 s Find timeout, so a stop can only come from the person leaving).
    const t2 = await boot({ find, env: { DEALS_FIND: 'on', DEALS_FIND_TIMEOUT_MS: '60000' }, limitsNow: () => limitsAt });
    const step2 = (name, fn) => check(name, async () => { limitsAt += 61_000; await fn(); });
    try {
        const alice = t2.network.addUser('alice');
        const bob = t2.network.addUser('bob');
        /** Hold Find until released; → { release, called(n) }: called resolves once n calls are in. */
        const hold = () => {
            const plan = find.plan;
            let release;
            const gate = new Promise((r) => { release = r; });
            find.plan = async (input) => { await gate; return plan(input); };
            find.calls.length = 0;
            const called = async (n) => { while (find.calls.length < n) await new Promise((r) => setTimeout(r, 5)); };
            return { release: () => { release(); find.plan = plan; }, called };
        };
        // Find's own timeout is a minute here, so only the person leaving can stop a call within these 5 s.
        const stoppedAll = async () => {
            const until = Date.now() + 5000;
            while (!find.calls.every((c) => c.signal.aborted)) {
                assert.ok(Date.now() < until, 'the calls were not told to stop when the person left');
                await new Promise((r) => setTimeout(r, 5));
            }
        };

        await step2('the person leaves the page while it reads: the paid read stops, and the next click reads anew', async () => {
            const h = hold();
            try {
                const leave = new AbortController();
                const form = { url: 'https://shop.example/left' };
                const gone = t2.get('/submit/fill', { as: alice, form, signal: leave.signal }).catch(() => 'left');
                await h.called(2);
                assert.ok(find.calls.every((c) => !c.signal.aborted), 'running while the page waits');
                leave.abort();
                assert.strictEqual(await gone, 'left');
                await stoppedAll();
                const first = find.calls.slice();
                h.release();
                const again = await t2.get('/submit/fill', { as: alice, form });
                assert.strictEqual(again.status, 200, again.text.slice(0, 200));
                assert.strictEqual(field(again.text, 'price'), '39600');
                assert.strictEqual(find.calls.length, 4, 'a new read, not the stopped one');
                assert.ok(first.every((c) => c.signal.aborted) && find.calls.slice(2).every((c) => !c.signal.aborted));
            } finally { h.release(); }
        });

        await step2('the API caller hangs up while it reads: the paid read stops there too', async () => {
            const h = hold();
            try {
                const leave = new AbortController();
                const gone = t2.get('/api/v1/offers/fill', { as: bob, json: { url: 'https://shop.example/api-left' }, signal: leave.signal }).catch(() => 'left');
                await h.called(2);
                leave.abort();
                assert.strictEqual(await gone, 'left');
                await stoppedAll();
            } finally { h.release(); }
        });

        await step2('a double click where the first click is dropped: the read goes on for the second, paid once', async () => {
            const h = hold();
            try {
                const first = new AbortController();
                const form = { url: 'https://shop.example/double' };
                const a = t2.get('/submit/fill', { as: alice, form, signal: first.signal }).catch(() => 'left');
                await h.called(2);
                const { fill } = t2.ctx.dealFill;
                let joined;
                const inside = new Promise((r) => { joined = r; });
                t2.ctx.dealFill.fill = (...args) => { const p = fill(...args); joined(); return p; };
                const b = t2.get('/submit/fill', { as: alice, form });
                await inside;
                t2.ctx.dealFill.fill = fill;
                first.abort();
                assert.strictEqual(await a, 'left');
                await new Promise((r) => setTimeout(r, 30));
                assert.ok(find.calls.every((c) => !c.signal.aborted), 'the second click still waits for it');
                h.release();
                const rb = await b;
                assert.strictEqual(rb.status, 200, rb.text.slice(0, 200));
                assert.strictEqual(field(rb.text, 'price'), '39600');
                assert.strictEqual(find.calls.length, 2, 'one read for both clicks');
            } finally { h.release(); }
        });

    } finally { await t2.close(); }
    done();
})();
