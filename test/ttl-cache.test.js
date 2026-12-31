'use strict';
/**
 * The small shared-build cache the front page uses (server/http/ttl-cache.js): one build per window,
 * one at a time, stale-while-revalidate up to maxStaleMs, and no reuse when ttlMs is 0.
 */
const assert = require('assert');
const { check, done } = require('./helpers/boot');
const { ttlCache } = require('../server/http/ttl-cache');

const settle = async () => { await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve)); };
const gate = () => { const g = {}; g.promise = new Promise((resolve) => { g.open = resolve; }); return g; };

(async () => {
    await check('inside ttlMs every reader shares one build', async () => {
        let now = 1000;
        let builds = 0;
        const read = ttlCache(async () => ++builds, { ttlMs: 100, now: () => now });
        assert.strictEqual(await read(), 1);
        now += 99;
        assert.strictEqual(await read(), 1);
        assert.strictEqual(builds, 1);
    });

    await check('concurrent cold readers share one build', async () => {
        const g = gate();
        let builds = 0;
        const read = ttlCache(async () => { builds++; await g.promise; return builds; }, { ttlMs: 100, now: () => 0 });
        const [a, b] = [read(), read()];
        await settle();
        assert.strictEqual(builds, 1);
        g.open();
        assert.deepStrictEqual(await Promise.all([a, b]), [1, 1]);
    });

    await check('after ttlMs a reader gets the last value and one background build runs', async () => {
        let now = 0;
        let builds = 0;
        const g = gate();
        const read = ttlCache(async () => { builds++; if (builds > 1) await g.promise; return builds; }, { ttlMs: 100, maxStaleMs: 300, now: () => now });
        assert.strictEqual(await read(), 1);
        now = 101;
        assert.strictEqual(await read(), 1, 'the last copy, immediately');
        assert.strictEqual(await read(), 1, 'still the last copy while the rebuild is running');
        await settle();
        assert.strictEqual(builds, 2, 'one rebuild, not one per reader');
        g.open();
        await settle();
        assert.strictEqual(await read(), 2, 'the rebuild is published');
    });

    await check('past maxStaleMs a reader waits for the build', async () => {
        let now = 0;
        let builds = 0;
        const g = gate();
        const read = ttlCache(async () => { builds++; if (builds > 1) await g.promise; return builds; }, { ttlMs: 100, maxStaleMs: 300, now: () => now });
        assert.strictEqual(await read(), 1);
        now = 301;
        const next = read();
        await settle();
        assert.strictEqual(builds, 2, 'the build is already running');
        g.open();
        assert.strictEqual(await next, 2);
    });

    await check('a failed background build keeps the last copy until maxStaleMs, then surfaces the error', async () => {
        let now = 0;
        let builds = 0;
        let fail = false;
        const read = ttlCache(async () => { builds++; if (fail) throw new Error('database down'); return builds; }, { ttlMs: 100, maxStaleMs: 300, now: () => now });
        assert.strictEqual(await read(), 1);
        now = 101;
        fail = true;
        assert.strictEqual(await read(), 1, 'the last copy');
        await settle();
        assert.strictEqual(builds, 2, 'one rebuild was tried');
        assert.strictEqual(await read(), 1, 'still the last copy inside maxStaleMs');
        now = 301;
        await assert.rejects(() => read(), /database down/, 'past maxStaleMs the reader sees the failure');
    });

    await check('ttlMs 0 builds on every read', async () => {
        let builds = 0;
        const read = ttlCache(async () => ++builds, { ttlMs: 0, now: () => 0 });
        assert.deepStrictEqual([await read(), await read(), await read()], [1, 2, 3]);
    });

    await check('refresh() rebuilds before the window closes, and the next read sees it without waiting', async () => {
        let now = 0;
        let builds = 0;
        const read = ttlCache(async () => ({ build: ++builds }), { ttlMs: 100, maxStaleMs: 300, now: () => now });
        assert.deepStrictEqual(await read(), { build: 1 });
        now = 50;
        assert.strictEqual(read.ttlMs, 100, 'the window is readable so the worker can warm before it closes');
        assert.deepStrictEqual(await read.refresh(), { build: 2 });
        assert.deepStrictEqual(await read(), { build: 2 });
    });

    await check('a value past its expiresAt is neither reused nor served stale; a joined build already past it is followed by one more', async () => {
        let now = 0;
        let builds = 0;
        // Each build is good for 50 ms from when it started; the window is 100 ms and stale reuse 300 ms.
        let started = [];
        const g = gate();
        let hold = false;
        const read = ttlCache(async () => { const at = now; started.push(at); builds++; if (hold) await g.promise; return { build: builds, until: at + 50 }; },
            { ttlMs: 100, maxStaleMs: 300, now: () => now, expiresAt: (v) => v.until });
        assert.deepStrictEqual(await read(), { build: 1, until: 50 });
        now = 49;
        assert.deepStrictEqual(await read(), { build: 1, until: 50 }, 'inside the window and before its expiry: reused');
        now = 50;
        assert.deepStrictEqual(await read(), { build: 2, until: 100 }, 'at its expiry, inside the window: the reader waits for a build');
        now = 151;
        hold = true;
        const stale = read();
        await settle();
        assert.strictEqual(builds, 3, 'past the window: the stale path would serve build 2, but it expired at 100, so the reader waits');
        g.open();
        assert.deepStrictEqual(await stale, { build: 3, until: 201 });
        // A reader that joins a build started before it came, and already expired at its arrival, gets a newer one.
        hold = false;
        const g2 = gate();
        let held = true;
        started = [];
        const read2 = ttlCache(async () => { const at = now; started.push(at); if (held) { held = false; await g2.promise; } return { at, until: at + 50 }; },
            { ttlMs: 100, maxStaleMs: 300, now: () => now, expiresAt: (v) => v.until });
        now = 1000;
        const first = read2();
        await settle();
        now = 1060;
        const late = read2();
        g2.open();
        assert.deepStrictEqual(await first, { at: 1000, until: 1050 });
        assert.deepStrictEqual(await late, { at: 1060, until: 1110 }, 'not the build that expired before this reader came');
        assert.deepStrictEqual(started, [1000, 1060]);
    });

    // zero-ttl-joined-expiry: DEALS_HOME_TTL_MS=0 still lets a reader join a running build, so it must not take one
    // that expired before it came (the front page's expired pick in hm-picks).
    await check('ttlMs 0: a reader joining a build already past its expiresAt waits for a new one (1049/1050/1051 → first/new/new)', async () => {
        for (const [lateAt, want] of [[1049, 'first'], [1050, 'new'], [1051, 'new']]) {
            let now = 1000;
            const g = gate();
            let held = true;
            const started = [];
            const read = ttlCache(async () => { const at = now; started.push(at); if (held) { held = false; await g.promise; } return { at, until: at + 50 }; },
                { ttlMs: 0, now: () => now, expiresAt: (v) => v.until });
            const first = read();
            await settle();
            now = lateAt;
            const late = read();
            g.open();
            assert.deepStrictEqual(await first, { at: 1000, until: 1050 }, 'the reader that started the build gets it');
            const expect = want === 'first' ? { at: 1000, until: 1050 } : { at: lateAt, until: lateAt + 50 };
            assert.deepStrictEqual(await late, expect, `B at ${lateAt}: ${want}`);
            assert.deepStrictEqual(started, want === 'first' ? [1000] : [1000, lateAt]);
        }
    });

    await check('expiresAt null keeps the plain window', async () => {
        let now = 0;
        let builds = 0;
        const read = ttlCache(async () => ({ build: ++builds }), { ttlMs: 100, now: () => now, expiresAt: () => null });
        await read();
        now = 99;
        assert.deepStrictEqual(await read(), { build: 1 });
    });

    done();
})().catch((err) => { console.error(err); process.exitCode = 1; });
