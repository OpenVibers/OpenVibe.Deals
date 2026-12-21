'use strict';
/**
 * The network term registry read for Deals' /glossary page (plan-link-graph-1218 piece 7):
 * Network owns the registry (GET /api/v1/terms, versioned and cached there); Deals renders the
 * index. One in-process cache: a fresh entry serves without a fetch, a failed refresh serves the
 * last good entry rather than blanking a public page, and with no entry at all the failure
 * propagates so the route answers honestly instead of inventing terms.
 *
 * Plan rules enforced at this border: only our own pages are targets — https on an approved
 * OpenVibe origin (the owned-zones list Network's sso-owned.js trusts, mirrored below: an
 * `openvibe.*` pattern would also trust openvibe.<anything> anyone can register, and would miss
 * approved non-openvibe origins like open.shoes and openre.stream) — and never people: a
 * `person` kind entry is dropped, and so is any destination under a member-profile route
 * (/u/<name>, /members/<name>, /@<name>, /api/v1/profiles/<name>, … — matched as a path segment
 * anywhere, including Live's username and subject channel APIs) whatever kind claims it. External https tool destinations the registry carries are
 * dropped here too: the glossary presents every term as an OpenVibe concept, so it must never
 * publish an off-network link as one.
 */
// The zones OpenVibe owns (mirrors Network server/auth/sso-owned.js OWNED_ZONES; keep in step).
const OWNED_ZONES = [
    'openvibe.network', 'openvibe.live', 'openvibe.tools', 'openvibe.media', 'openvibe.games', 'openvibe.community', 'openvibe.space',
    'openvibe.chat', 'openvibe.codes', 'openvibe.blog', 'openvibe.wiki', 'openvibe.news', 'openvibe.reviews',
    'openvibe.tips', 'openvibe.vip', 'openvibe.trade', 'openvibe.host', 'openvibe.deals', 'openvibe.coupons',
    'openre.stream',
    'open.shoes', 'openvibe.today', 'openvibe.vision', 'openvibe.domains', 'openvibe.report', 'openvibe.meme', 'openvibe.casino', 'openvibe.surf', 'openvibe.fun', 'openvibe.tours', 'openvibe.exchange', 'openvibe.cam', 'openvibe.design',
    'openvibe.computer', 'openvibe.email', 'openvibe.link', 'openvibe.locker', 'openvibe.my', 'openvibe.party', 'openvibe.studio',
    'openvibe.compare', 'openvibe.directory',
    'openvibe.markets', 'openvibe.expert', 'openvibe.finance',
];
// Zones whose subdomains are people's own content (tenant sites, share hosts): apex only.
const USER_CONTENT_ZONES = new Set(['openvibe.host', 'openvibe.link']);
const CONNECT_HOSTS = new Set(['connect.openvibe.website', 'connect.openvibe.link']);
// Every exact host a service manifest lists (openvibe-contracts manifests' `domains`), as in
// sso-owned.js — sites added since the hand list (openvibe.video, .help, …) arrive through it.
const MANIFEST_HOSTS = (() => {
    try {
        const { services } = require('openvibe-contracts');
        return new Set(services.manifests.flatMap((m) => (m.domains || []).map((d) => String((d && d.domain) || d).toLowerCase())));
    } catch { return new Set(); }
})();
const isApprovedHost = (hostname) => {
    const h = String(hostname || '').toLowerCase();
    if (/--[^.]+\.openvibe\.(?:link|website)$/.test(h)) return false; // tenant share hosts
    return CONNECT_HOSTS.has(h) || MANIFEST_HOSTS.has(h)
        || OWNED_ZONES.some((z) => h === z || (h.endsWith(`.${z}`) && !USER_CONTENT_ZONES.has(z)));
};
const PROFILE_PATH = /(^|\/)((u|users?|members?|people|profiles?)\/[^/]+|@[^/]+)/i;

// Live exposes a person's channel profile by username or subject. Exclude both regardless of registry kind.
const LIVE_CHANNEL_PROFILE = /^\/api\/streams\/channel\/[^/]+/i;

function cleanTerm(t) {
    if (!t || typeof t !== 'object') return null;
    const label = typeof t.label === 'string' ? t.label.trim() : '';
    const url = typeof t.url === 'string' ? t.url.trim() : '';
    if (!label) return null;
    let parsed;
    try { parsed = new URL(url); } catch { return null; }
    if (parsed.protocol !== 'https:' || !isApprovedHost(parsed.hostname) || PROFILE_PATH.test(parsed.pathname) || LIVE_CHANNEL_PROFILE.test(parsed.pathname)) return null;
    const kind = typeof t.kind === 'string' && t.kind.trim() ? t.kind.trim() : 'concept';
    if (kind === 'person') return null;
    return {
        id: typeof t.id === 'string' ? t.id : '',
        label,
        url,
        summary: typeof t.summary === 'string' ? t.summary.trim() : '',
        site: typeof t.site === 'string' ? t.site.trim() : '',
        kind,
        aliases: Array.isArray(t.aliases) ? t.aliases.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim()) : [],
    };
}

function createTermsClient({ networkUrl, fetchImpl = null, ttlMs = 10 * 60 * 1000, timeoutMs = 5000, now = Date.now } = {}) {
    let cache = null; // { at, version, terms }
    async function list() {
        if (cache && now() - cache.at < ttlMs) return cache;
        const fetchFn = fetchImpl || globalThis.fetch;
        try {
            const res = await fetchFn(`${networkUrl}/api/v1/terms`, {
                headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs),
            });
            if (!res || !res.ok) throw new Error(`terms registry answered ${res && res.status}`);
            const data = await res.json();
            if (!data || !Array.isArray(data.terms)) throw new Error('terms registry answered without a terms list');
            cache = {
                at: now(), version: typeof data.version === 'string' ? data.version : '',
                terms: data.terms.map(cleanTerm).filter(Boolean),
            };
            return cache;
        } catch (err) {
            if (cache) return cache;
            throw err;
        }
    }
    return { list };
}

module.exports = { createTermsClient, cleanTerm };
