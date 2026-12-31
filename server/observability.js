'use strict';
/**
 * Truthful readiness for GET /api/ready (openvibe-shared/ready, Track O).
 *
 *   db              required  a real query on Deals' PostgreSQL database (the nine charter tables answer)
 *   network_jwks    optional  the Network signing key has loaded; without it pages and feeds still
 *                             serve, but nobody can sign in and service tokens are refused (503)
 *   events_relay    optional  the outbox relay is configured and has no rejected rows; when it is
 *                             off, events wait in event_outbox (Search and subscribers lag)
 *   sources_import  optional  the Sources importer is configured and its last pull succeeded
 *   worker          optional  the last worker tick (expiry, hotness, re-indexing) succeeded
 *   abuse_keys      optional  DEALS_IP_HASH_SECRET is set (otherwise IP hashes reset on restart)
 *   sections        optional  each front-page section's newest entry is under two days old, on that section's own clock
 *                             (the newest pick seen, the newest deal voted up, the newest deal posted, the newest deal
 *                             added to the seven-day window, the newest price seen at or under the limit); one line per
 *                             older or empty section, skipped on an empty site
 *
 * Request metrics come from openvibe-shared/metrics in app.js.
 */
const { createReadiness } = require('openvibe-shared/ready');
const { jwksClient } = require('openvibe-sdk/auth');
const { CHARTER_TABLES } = require('./db');
const { UNDER_LIMIT, underAmount } = require('./domain/listings');
const { load } = require('./config');

/** A section whose newest entry is older than this gets a line on the health page (picks leave the page at 3 days). */
const SECTION_STALE_MS = 2 * 86_400_000;
// The front page's five deal sections, in its order (server/render/home.js); each is dated by its own newest entry.
const SECTIONS = [
    { key: 'picks', name: 'Editors\' picks', verb: 'seen' },
    { key: 'hot', name: 'Hot right now', verb: 'voted up' },
    { key: 'newest', name: 'Just in', verb: 'posted' },
    { key: 'ending', name: 'Ending soon', verb: 'added' },
    { key: 'under', name: `Under ${underAmount(UNDER_LIMIT) || 'the limit'}`, verb: 'seen' },
];
const days = (ms) => `${Math.floor(ms / 86_400_000)} day${Math.floor(ms / 86_400_000) === 1 ? '' : 's'}`;

/** The health lines for sections whose newest entry is older than two days, from listings.sectionNewest(). Each section
 *  names its own clock: "Editors' picks: newest seen 3 days ago", "Hot right now: newest voted up 3 days ago". */
function staleSections(newest, now) {
    const lines = [];
    for (const s of SECTIONS) {
        const at = newest[s.key];
        if (at == null) lines.push(`${s.name}: nothing to show`);
        else if (now - at > SECTION_STALE_MS) lines.push(`${s.name}: newest ${s.verb} ${days(now - at)} ago`);
    }
    return lines;
}

function createDealsReadiness({ store, jwksUrl, outbox, importer, worker, limits, latestPrices = null, listings = null, valkey = null, release = null, config = load({}), log = console }) {
    const { db } = store;
    return createReadiness({
        service: 'deals',
        release,
        checks: [
            {
                name: 'db', required: true,
                check: async () => {
                    // A real round trip that names the store (postgresql / pglite), and the charter tables present.
                    const r = await db.ready();
                    if (!r.ok) return r.error;
                    const names = new Set((await db.prepare('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()').all()).map((x) => x.name));
                    const missing = CHARTER_TABLES.filter((t) => !names.has(t));
                    return missing.length ? `missing ${missing.join(', ')} (migrations did not run)` : { ok: true, detail: r.detail };
                },
            },
            { name: 'valkey', required: false, check: async () => (valkey ? valkey.ready() : { skipped: 'VALKEY_URL not set: per-actor limits count in this process only' }) },
            {
                name: 'network_jwks', required: false,
                check: () => {
                    const keys = jwksClient(jwksUrl, { log });
                    if (keys.status().ready) return true;
                    keys.keys().catch(() => {});
                    return 'Network signing key not loaded yet: sign-in and service calls are unavailable';
                },
            },
            {
                name: 'events_relay', required: false,
                check: async () => {
                    const s = await outbox.status();
                    if (!s.enabled) return `relay off (EVENTS_URL or OV_OAUTH_CLIENT_SECRET unset); ${s.pending} events waiting`;
                    if (s.rejected) return `${s.rejected} events rejected by OpenVibe.Events`;
                    return { ok: true, detail: { pending: s.pending } };
                },
            },
            {
                name: 'sources_import', required: false,
                check: async () => {
                    const s = await importer.status();
                    if (!s.enabled) return 'import off (DEALS_IMPORT=off, or OV_OAUTH_CLIENT_SECRET / OV_SOURCES_INTERNAL_URL unset)';
                    if (s.last_error) return `last pull failed: ${s.last_error}`;
                    return { ok: true, detail: { cursor: s.cursor, last_run_at: s.last_run_at } };
                },
            },
            {
                name: 'worker', required: false,
                check: () => {
                    const s = worker.status();
                    if (!s.enabled) return 'worker off (DEALS_WORKER=off): stated expiries, hotness ticks and freshness re-indexing wait';
                    if (s.last_error) return `last tick failed: ${s.last_error}`;
                    return { ok: true, detail: { last_tick_at: s.last_tick_at } };
                },
            },
            {
                name: 'latest_prices', required: false,
                check: () => {
                    if (!latestPrices) return { skipped: 'latest-price check not configured' };
                    const detail = latestPrices.status();
                    if (detail.error) return { ok: false, error: detail.error, detail };
                    if (detail.sample && (detail.sample.offers.mismatches || detail.sample.sources.mismatches))
                        return { ok: false, error: 'latest-price projection disagrees with observations', detail };
                    if (!detail.sample) return { skipped: 'daily latest-price check not yet run', detail };
                    if (detail.offers_pending || detail.sources_pending) return { skipped: 'latest-price backfill in progress', detail };
                    return { ok: true, detail };
                },
            },
            {
                name: 'abuse_keys', required: false,
                check: () => (limits.stableIpHash ? true : 'DEALS_IP_HASH_SECRET unset: IP hashes (vote limits, ring detection) reset on every restart'),
            },
            {
                // A failed read fails the check (its error), never reads as "all fresh".
                name: 'sections', required: false, cacheMs: 60_000,
                check: async () => {
                    if (!listings) return { skipped: 'section check not configured' };
                    const now = (store.now || Date.now)();
                    const newest = await listings.sectionNewest({ now, freshnessMs: config && config.freshnessMs });
                    if (newest.newest == null) return { skipped: 'no active deals yet' };
                    const lines = staleSections(newest, now);
                    const detail = Object.fromEntries(SECTIONS.map((s) => [s.key, newest[s.key] == null ? null : new Date(newest[s.key]).toISOString()]));
                    return lines.length ? { ok: false, error: lines.join('; '), detail } : { ok: true, detail };
                },
            },
        ],
    });
}

module.exports = { createDealsReadiness, staleSections, SECTION_STALE_MS };
