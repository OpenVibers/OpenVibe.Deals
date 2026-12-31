'use strict';

/**
 * One value shared by every reader, built at most once at a time and reused for ttlMs.
 *
 * A reader inside the window gets the value without touching the database. A reader after it gets
 * the value we already have while one background rebuild starts (stale-while-revalidate); only when
 * the value is older than maxStaleMs does a reader wait for the build. So a slow build costs the
 * first reader after a deploy and nobody else, and a failed rebuild never outlives maxStaleMs.
 *
 * ttlMs = 0 turns reuse off: no reader gets a value it did not wait for, but readers that come while a build runs
 * join it, so the expiry check on a joined build below holds at zero too.
 *
 * The returned read carries the same refresh() the background warmer uses (worker.js), and the
 * window it was built with, so a timer can rebuild it before the window closes on a reader.
 *
 * expiresAt(value) (optional) is when a value stops being true (epoch ms on `now`, null: never): from then on it is
 * neither reused nor served stale; the reader waits for a build, and a build it joined that is already past its own
 * expiry is followed by one more, started after the reader came.
 */
function ttlCache(build, { ttlMs = 0, maxStaleMs = 0, now = Date.now, expiresAt = null } = {}) {
    const ttl = Math.max(0, Number(ttlMs) || 0);
    const maxStale = Math.max(ttl, Number(maxStaleMs) || 0);
    let value = null;
    let at = 0;
    let running = null;

    function refresh() {
        if (!running) {
            running = Promise.resolve().then(build).then((v) => {
                value = v;
                at = now();
                return v;
            }).finally(() => { running = null; });
        }
        return running;
    }

    const expired = (v, t) => {
        if (!expiresAt) return false;
        const until = expiresAt(v);
        return until != null && t >= until;
    };

    async function read() {
        const t = now();
        if (ttl && value && !expired(value, t)) {
            const age = Math.max(0, t - at);
            if (age < ttl) return value;
            if (age < maxStale) {
                // Serve what we have; the next readers get the rebuild. A failed rebuild keeps the
                // old value until maxStale, then the next reader waits for one and sees the error.
                refresh().catch(() => {});
                return value;
            }
        }
        const v = await refresh();
        return expired(v, t) ? await refresh() : v;
    }

    read.refresh = refresh;
    read.ttlMs = ttl;
    return read;
}

module.exports = { ttlCache };
