'use strict';
const showcase = require('openvibe-shared/showcase');

/**
 * Public, server-rendered routes — useful without JavaScript (every action is a plain form):
 *
 *   GET  /                       the front page: editors' picks, hot, newest, ending soon, under a price, categories,
 *                                shops and crowdfunding, then how it works and questions (render/home.js)
 *   GET  /hot                    hot deals (hot@1 snapshots)          GET /new    newest deals
 *   GET  /ending                 deals whose stated end is in the next 7 days, soonest first
 *   GET  /picks                  editors' picks seen in 3 days        GET /c, /c/:category   deals by category
 *   GET  /d/:slug                an offer: latest observation "as of", freshness, price history,
 *                                sources, votes, discussion (…/:slug.json: the same facts as data)
 *   POST /d/:slug/vote           value=up|down|remove                 POST /d/:slug/observe
 *   POST /d/:slug/flag           POST /d/:slug/expire                 POST /d/:slug/comments
 *   GET  /p/:slug                a product: price comparison across offers, each with its time (.json)
 *   GET  /s/:domain              a store's deals
 *   GET  /search?q=              search (noindex)
 *   GET|POST /submit             submit a deal
 *   POST /submit/fill            fill the submit form in from a link or a photo (OpenVibe Find; DEALS_FIND=on only)
 *   GET|POST /watches            watches and saved searches; POST /watches/:id/delete
 *   GET  /mod                    moderators: flags (incl. vote rings), reviews, possible duplicates
 *   POST /mod/offers/:slug/(merge|unmerge|disable|enable|review|expire), /mod/flags/:id/(resolve|dismiss)
 *   GET  /feed.xml /atom.xml /feed.json   newest active deals
 *   GET  /glossary             every term the network registry links to (plan-link-graph piece 7)
 *
 * Caching: only pages rendered for an ANONYMOUS visitor are `public, max-age=60`; everything else
 * is `private, no-store`. Pages vary on Cookie and Authorization.
 */
const crypto = require('crypto');
const express = require('express');
const ovServe = require('openvibe-shared/serve');
const frame = require('openvibe-shared/frame');
const seo = require('openvibe-publishing/seo');
const cache = require('openvibe-shared/cache-policy');
const ssr = require('openvibe-publishing/ssr');
const { renderPage, SITE_SUMMARY, oneGraph } = require('../render/layout');
const sharedSeo = require('openvibe-shared/seo');
const related = require('openvibe-shared/related');
/** The longest a deal or product page waits for the Search Fabric's related rows when they are not cached (ms). */
const RELATED_WAIT_MS = 250;
const views = require('../render/views');
const home = require('../render/home');
const { viewRef } = require('../render/view-ref');
const { createTermsClient } = require('../clients/terms');
const glossaryView = require('../render/glossary');
const { csrfToken, checkCsrf } = require('../auth/forms');
const { ApiError, iso, parseAmount, parseCurrency } = require('../domain/values');
const { ttlCache } = require('./ttl-cache');
const { PICK_SEEN_MS, ENDING_WINDOW_MS, UNDER_LIMIT } = require('../domain/listings');
const { leftSignal } = require('./errors');
const { BODY_MAX, photoForm, photoDataUrl } = require('./fill-photo');

const PER_PAGE = 25;
class GlossaryUnavailable extends Error {}

// The one Share sheet (openvibe-shared ov-share.js): its stylesheet and script, and the gate that draws itself from
// markup. A page with a Share button needs the shared navbar, which loads the sheet on the first press.
const SHARE_HEAD = `<link rel="stylesheet" href="${require('openvibe-shared/serve').url('ov-share.css')}"><script src="${require('openvibe-shared/serve').url('ov-share.js')}" defer></script>`;

function createPages(ctx) {
    const { config, store, reads, catalog, publication, listings, offers, votes, watches, flags, community, access, viewers, actorLimits, dealFill } = ctx;
    const router = express.Router();
    router.use(viewers.middleware({ services: false }));
    // Per-actor limits on the forms (http/actor-limits.js), before the form is read: each shares its budget
    // with the API route that does the same thing. Reading pages is left to the per-address limits.
    const B = (name) => actorLimits.budget(name);
    const urls = { offerPath: publication.offerPath, productPath: publication.productPath, storePath: publication.storePath, sellerPath: publication.sellerPath, categoryPath: publication.categoryPath, abs: publication.abs };
    const form = express.urlencoded({ extended: false, limit: '32kb' });
    const multipart = express.raw({ type: 'multipart/form-data', limit: BODY_MAX, inflate: false });
    const fillForm = (req, res, next) => {
        if (!req.is('multipart/form-data')) return form(req, res, next);
        multipart(req, res, async (err) => {
            if (err) return messagePage(req, res, err.status === 413 ? 413 : 400, 'Could not read the photo', err.status === 413 ? 'Choose a photo of 2 MB or less.' : 'Open the submit page and try again.', { href: '/submit', label: 'Back' });
            try {
                const parsed = await photoForm(req.body, req.headers['content-type']);
                req.body = parsed.fields; req.fillPhoto = parsed.photo;
                next();
            } catch {
                req.body = {};
                messagePage(req, res, 400, 'Could not read the photo', 'Choose one photo and try again.', { href: '/submit', label: 'Back' });
            }
        });
    };
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    // ── helpers ─────────────────────────────────────────────

    /**
     * A page that shows something leaving it at expiresAt (epoch ms: a pick's three days end) may be kept by a browser or
     * cache only until then: max-age and stale-while-revalidate together stop there (both 0 under a second).
     */
    function publicHeaders(expiresAt) {
        if (expiresAt == null) return cache.htmlHeaders({ maxAge: 60 });
        const left = Math.max(0, Math.floor((expiresAt - store.now()) / 1000));
        const maxAge = Math.min(60, left);
        return cache.htmlHeaders({ maxAge, swr: Math.min(3600, left - maxAge) });
    }

    function cacheHeaders(req, res, { cacheable, robots, status, expiresAt = null }) {
        res.vary('Cookie');
        res.vary('Authorization');
        if (cacheable && req.viewer.kind === 'anonymous' && status === 200) res.set('Cache-Control', publicHeaders(expiresAt));
        else res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (robots && robots !== 'index, follow') res.set('X-Robots-Tag', robots);
    }

    function send(req, res, status, page, { cacheable = false } = {}) {
        cacheHeaders(req, res, { cacheable, robots: page.decision.robots, status, expiresAt: page.expiresAt });
        // A page with a Markdown twin names it in the Link header, exactly as the agent layer's own responses do.
        if (page.agent) res.set('Link', require('openvibe-shared/agent-layer').linkHeaderTags(page.canonical, `${String(config.baseUrl).replace(/\/+$/, '')}/llms.txt`).header);
        res.status(status).type('html').send(renderPage({ ...page, viewer: req.viewer, config, path: req.originalUrl }));
    }

    function sendJson(req, res, status, body, decision, { cacheable = true } = {}) {
        cacheHeaders(req, res, { cacheable, robots: decision ? seo.xRobotsTag(decision) : 'noindex', status });
        res.status(status).json(body);
    }

    /** A decision for a page that is not an offer (collections, forms, messages). */
    function pageDecision(path, { indexable = true, empty = false, query = [] } = {}) {
        return seo.evaluate({
            state: indexable ? 'published' : 'draft', visibility: indexable ? 'public' : 'private',
            canonicalUrl: seo.canonicalUrl(config.baseUrl, path, { query }), wordCount: 0, noindex: empty,
        }, { policy: { minWords: 0 }, now: store.now() });
    }

    function messagePage(req, res, status, heading, text, action) {
        send(req, res, status, { title: heading, decision: pageDecision(req.path, { indexable: false }), body: views.message({ heading, text, action }) });
    }
    const notFound = (req, res) => messagePage(req, res, 404, 'Not found', 'There is nothing at this address.', { href: '/', label: 'Hot deals' });

    const pageNumber = (req) => { const n = parseInt(req.query.page, 10); return Number.isInteger(n) && n > 0 ? n : 1; };
    const signedIn = (req) => req.viewer.kind === 'user' && Boolean(req.viewer.subject);
    const csrf = (req) => csrfToken(config, req.viewer);

    /** Form POST guard: signed in, valid form token. → true when the handler may continue. */
    function formGuard(req, res, back) {
        if (!signedIn(req)) { res.redirect(303, `/auth/login?next=${encodeURIComponent(back)}`); return false; }
        if (!checkCsrf(config, req.viewer, req.body && req.body.csrf)) {
            messagePage(req, res, 403, 'This form expired', 'Reload the page and try again.', { href: back, label: 'Back' });
            return false;
        }
        return true;
    }

    /** Run a form action; ApiErrors become a readable page, success redirects back. */
    async function act(req, res, back, fn) {
        if (!formGuard(req, res, back)) return;
        try {
            const target = await fn();
            res.redirect(303, typeof target === 'string' ? target : back);
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            if (err.extra && err.extra.retry_after) res.set('Retry-After', String(err.extra.retry_after));
            messagePage(req, res, err.status, 'That did not work', err.message, err.extra && err.extra.existing ? { href: err.extra.existing.url, label: 'The existing deal' } : { href: back, label: 'Back' });
        }
    }

    // ── lists ───────────────────────────────────────────────

    const DAY = 24 * 3600 * 1000;
    const FEEDS = [{ type: 'json', href: '/feed.json', title: 'New deals (JSON Feed)' }];
    const FEED_TAGS = sharedSeo.feedLinkTags({ rss: '/feed.xml', atom: '/feed.atom', title: 'New deals' });
    // Where a public page below the home sits (the owner, 12-27: pages say what they belong to): the same trail the view
    // draws, as BreadcrumbList. The last crumb is the page itself. A page kept out of the index carries nothing.
    const trail = (decision, crumbs, canonical) => (/noindex/i.test(String((decision && decision.robots) || '')) ? null
        : oneGraph([seo.structuredData.breadcrumbs(crumbs.map((c) => ({ name: c.name, url: c.url ? publication.abs(c.url) : canonical })))]));
    // What else OpenVibe has on a deal or a product (openvibe-shared/related): the rows the public Search Fabric answers for
    // its title, printed in the HTML so a crawler sees them too. Search's answer is kept for a minute; on a miss the page
    // waits at most RELATED_WAIT_MS for it (Shared's own cap is 800 ms, too long to add to a deal page when Network is
    // slow), and a late or failed answer means the browser piece fills the place after load instead. Never throws.
    // ctx.relatedFetch is a test's stand-in for the network.
    const elsewhereFor = (q, here) => related.search(q, { site: 'openvibe.deals', here, limit: 6, timeoutMs: RELATED_WAIT_MS, ...(ctx.relatedFetch ? { fetch: ctx.relatedFetch } : {}) })
        .then((items) => related.render({ items, q, site: 'openvibe.deals', css: ovServe.url('ov-related.css') }))
        .catch(() => '');
    /** When the first of these pick rows leaves the picks (null: none): a page showing them is good until then. */
    const picksExpireAt = (rows) => (rows.length ? Math.min(...rows.map((o) => o.pick_seen_at + PICK_SEEN_MS)) : null);

    /**
     * The list pages: each one's path, heading, intro and rows (newest-first unless said). count(now) and rows(n, off,
     * now) get the one time listPage read, so a cutoff that passes between the two reads cannot split them.
     */
    const LISTS = {
        hot: { path: '/hot', heading: 'Hot deals', intro: 'Ranked by community vote score and how long ago each deal was first seen. Every price shows when it was observed.',
            // UI note #192 (12-08): the formula's name led the intro; it is the fold's, under it, said in words first.
            explain: 'Upvote weight minus downvote weight gives the score. It is divided by (hours since the deal was first seen + 2) to the power 1.5. Vote recency adds no bonus. The API calls this hot@1.',
            count: async () => await listings.countActive(), rows: async (n, off) => await listings.hot(n, off), empty: 'No deals have been posted yet. Submit the first one.' },
        new: { path: '/new', heading: 'New deals', intro: 'The newest deals first. Every price shows when it was observed.',
            count: async () => await listings.countActive(), rows: async (n, off) => await listings.newest(n, off), empty: 'No deals have been posted yet. Submit the first one.' },
        ending: { path: '/ending', heading: 'Deals ending soon', intro: 'Deals whose source states an end in the next seven days, soonest first. A deal with no stated end is never listed here.',
            description: 'Deals whose source states an end in the next seven days, soonest first. Price and observation time are shown when available.',
            count: async (now) => await listings.countEnding(now, now + ENDING_WINDOW_MS), rows: async (n, off, now) => await listings.endingSoon(now, now + ENDING_WINDOW_MS, n, off), empty: 'No deal states an end in the next seven days.' },
        // Only picks seen in the last three days (listings PICK_SEEN_MS): fewer, or none, rather than old ones.
        picks: { path: '/picks', heading: 'Editors\' picks', intro: 'Deals a source\'s editors marked as their picks (DealNews\' staff picks), seen in the last three days, newest first.',
            description: 'Deals picked by DealNews\' editors and seen in the last three days, newest first, each with its price and the time it was seen.',
            count: async (now) => await listings.countPicks(now), rows: async (n, off, now) => await listings.picks(n, off, now), empty: 'No pick was seen in the last three days.',
            expiresAt: picksExpireAt },
    };

    async function listPage(kind, page = 1) {
        const L = LISTS[kind];
        const path = L.path;
        const now = store.now();
        const total = await L.count(now);
        const pager = ssr.paginate({ page, perPage: PER_PAGE, total, href: (p) => (p === 1 ? path : `${path}?page=${p}`) });
        if (pager.outOfRange && total) return null;
        const rows = await L.rows(PER_PAGE, pager.offset, now);
        const list = await publication.offerViews(rows, now);
        const canonical = seo.canonicalUrl(config.baseUrl, pager.page === 1 ? path : `${path}?page=${pager.page}`, { query: ['page'] });
        return {
            agent: true,
            title: L.heading,
            description: L.description || 'Deals submitted and voted on by the community, each with its source and the time its price was observed.',
            decision: pageDecision(canonical, { empty: total === 0, query: ['page'] }),
            canonical,
            feeds: FEEDS,
            feedLinks: FEED_TAGS,
            prev: pager.prev ? pager.prev.href : null,
            next: pager.next ? pager.next.href : null,
            body: views.offerList({ heading: L.heading, intro: L.intro, explain: L.explain, views: list, pager, urls, tabs: views.tabs(kind), empty: L.empty }),
            expiresAt: L.expiresAt ? L.expiresAt(rows) : null,
        };
    }

    // ── the front page ──────────────────────────────────────

    // "Under $20": the limit and the seven-day window are the section's own (domain/listings.js), so the health line
    // reads the same rows this page lists. A card shows only a fresh, stated price at or below the limit.
    const UNDER = UNDER_LIMIT;
    const HOME_CARDS = 8;

    async function homePage() {
        const now = store.now();
        const fresh = now - config.freshnessMs;
        const [total, sellers, categories, seenDay, endingWeek, cf] = await Promise.all([
            listings.countActive(), listings.sellers(), listings.categories(), listings.seenSince(now - DAY),
            listings.countEnding(now, now + ENDING_WINDOW_MS), ctx.campaigns ? ctx.campaigns.list({ sort: 'backers', limit: 6 }) : { total: 0, campaigns: [] },
        ]);
        // A deal shows once: picks and hot lead, the newest follow, and "under $20" skips all of those. "Ending soon"
        // skips only the picks and hot ones (a new deal that ends this week belongs there too). The candidates' cards are
        // read in parallel, then dealt out in that order.
        const [pickRows, upRows, newRows, endRows, underRows] = await Promise.all([
            listings.picks(HOME_CARDS * 2, 0, now), listings.upvoted(HOME_CARDS * 2), listings.newest(HOME_CARDS * 3, 0),
            listings.endingSoon(now, now + ENDING_WINDOW_MS, HOME_CARDS * 2, 0), listings.under(UNDER.amount, UNDER.currency, fresh, HOME_CARDS * 4),
        ]);
        const candidates = [];
        const candidateIds = new Set();
        for (const o of [...pickRows, ...upRows, ...newRows, ...endRows, ...underRows]) if (!candidateIds.has(o.id)) { candidateIds.add(o.id); candidates.push(o); }
        const cards = await publication.cardViews(candidates, now);
        const viewOf = new Map(candidates.map((o, i) => [o.id, cards[i]]));
        const top = new Set();
        const shown = new Set();
        const take = async (rows, { skip = shown, keep = () => true, into = [top, shown] } = {}) => {
            const out = [];
            for (const o of rows) {
                if (out.length >= HOME_CARDS || skip.has(o.id)) continue;
                const v = await viewOf.get(o.id);
                if (!keep(v)) continue;
                for (const set of into) set.add(o.id);
                out.push(v);
            }
            return out;
        };
        const picks = await take(pickRows);
        // The build is good until its first shown pick leaves the picks (ttlCache and the response's max-age stop there).
        const shownPicks = new Set(picks.map((v) => v.root.id));
        const expiresAt = picksExpireAt(pickRows.filter((o) => shownPicks.has(o.id)));
        const upvoted = await take(upRows);
        const latest = await take(newRows, { into: [shown] });
        const ending = await take(endRows, { skip: top, into: [shown] });
        const under = await take(underRows, {
            into: [shown], keep: (v) => v.freshness.state === 'fresh' && v.latest && v.latest.currency === UNDER.currency && Number(v.latest.price) <= UNDER.amount,
        });
        const faq = home.faqItems({ freshnessHours: Math.round(config.freshnessMs / 3600000) });
        const listed = [...picks, ...upvoted, ...latest];
        const data = {
            empty: total === 0, freshnessHours: Math.round(config.freshnessMs / 3600000), faq,
            stats: { active: total, shops: sellers.length, seenDay, endingWeek, categories: categories.length, campaigns: cf.total },
            picks, upvoted, latest, ending, under, underLimit: UNDER, categories, sellers, campaigns: cf.campaigns,
        };
        return {
            agent: true,
            title: 'Today\'s deals, every price with its time',
            description: 'Deals from Amazon, Walmart, Best Buy and more, by shop, category and end date, with price watches and crowdfunding. Every price says when it was seen.',
            // The home page carries the site summary an AI can read (ai-summary meta + WebPage JSON-LD).
            // The empty home draws the shared kit's empty state; its look and button are in kit.css, loaded only then.
            summary: SITE_SUMMARY, styles: [showcase.STYLESHEET, ...(total === 0 ? ['kit.css'] : [])],
            decision: pageDecision('/', { empty: total === 0 }),
            canonical: seo.canonicalUrl(config.baseUrl, '/'),
            feeds: FEEDS,
            feedLinks: FEED_TAGS,
            // One JSON-LD script for the page: every node in one @graph.
            jsonLd: oneGraph([
                { '@type': 'WebSite', name: 'OpenVibe.Deals', url: publication.abs('/'), potentialAction: { '@type': 'SearchAction', target: `${publication.abs('/search')}?q={q}`, 'query-input': 'required name=q' } },
                ...(listed.length ? [{ '@type': 'ItemList', name: 'Deals on OpenVibe.Deals', itemListElement: listed.map((v, i) => ({ '@type': 'ListItem', position: i + 1, url: publication.abs(publication.offerPath(v.root)), name: v.root.title })) }] : []),
                home.faqJsonLd(faq),
                // The publisher of the WebSite above, so its @id resolves on this page too.
                sharedSeo.jsonLd.organization(),
            ]),
            bodyClass: 'home',
            body: home.homePage(data, urls),
            expiresAt,
        };
    }

    // The front page's build is the most expensive read on the site: the hot list looks up the latest hotness
    // snapshot for every active offer (41,000 index probes over production's 5.7M snapshots, 0.4-1.0 s) and the
    // cards add ~40 store/observation/source reads. Build it once per config.homeTtlMs and share it; past the
    // window one background rebuild runs and readers keep the last copy for at most three minutes.
    // Both builds below carry no viewer: any reader may reuse the data, send() renders the layout per request,
    // and cacheHeaders() marks only an ANONYMOUS response public, max-age=60 (signed-in stays private).
    // A build showing a pick is never reused, fresh or stale, once that pick's three days are over (page.expiresAt).
    const homeData = ttlCache(homePage, {
        ttlMs: config.homeTtlMs,
        maxStaleMs: 3 * 60 * 1000,
        now: store.now,
        expiresAt: (page) => page.expiresAt,
    });

    // /hot's first page is the front page's "Hot right now" strip with its own pager: the same
    // latest-hotness-snapshot read over every active offer (the 0.4-1.0 s query on production's
    // 5.7M snapshots), then 25 cards. Build it once per config.hotTtlMs and share it, exactly as
    // the front page does; deeper pages keep building for their reader.
    const hotData = ttlCache(() => listPage('hot', 1), {
        ttlMs: config.hotTtlMs,
        maxStaleMs: 3 * 60 * 1000,
        now: store.now,
    });

    router.get('/', wrap(async (req, res) => {
        // The hot list's later pages moved to /hot with the front page.
        if (req.query.page && pageNumber(req) > 1) return res.redirect(301, `/hot?page=${pageNumber(req)}`);
        send(req, res, 200, await homeData(), { cacheable: true });
    }));
    const sendList = (kind) => wrap(async (req, res) => {
        const n = pageNumber(req);
        const page = kind === 'hot' && n === 1 ? await hotData() : await listPage(kind, n);
        if (!page) return notFound(req, res);
        send(req, res, 200, page, { cacheable: true });
    });
    router.get('/hot', sendList('hot'));
    router.get('/ending', sendList('ending'));
    router.get('/picks', sendList('picks'));
    // What shipped on OpenVibe.Deals: the shared update log every OpenVibe site has.
    const updatesPage = () => {
        const decision = pageDecision('/updates');
        const canonical = `${config.baseUrl}/updates`;
        const crumbs = [{ name: 'Deals', url: '/' }, { name: 'What shipped' }];
        return {
            agent: true,
            title: 'What shipped on OpenVibe.Deals', description: 'Every change deployed to OpenVibe.Deals, newest first.',
            decision, canonical,
            feeds: FEEDS, feedLinks: FEED_TAGS,
            jsonLd: trail(decision, crumbs, canonical),
            body: ssr.breadcrumbsHtml(crumbs) + frame.updatesBody({ service: 'deals', siteName: 'OpenVibe.Deals' }) + `<script src="${ovServe.url('shipped.js')}" defer></script>`,
        };
    };
    router.get('/updates', (req, res) => send(req, res, 200, updatesPage(), { cacheable: true }));
    // Glossary (plan-link-graph-1218 piece 7): the network term registry as an indexable page,
    // with DefinedTermSet structured data. The registry is cached in-process (see clients/terms);
    // a refresh failure with no good entry answers 503 honestly rather than inventing terms.
    const termsClient = createTermsClient({ networkUrl: config.networkUrl });
    const glossaryPage = async () => {
        let data;
        try { data = await termsClient.list(); }
        catch { throw new GlossaryUnavailable('The network glossary could not be loaded just now.'); }
        const canonical = seo.canonicalUrl(config.baseUrl, '/glossary');
        return {
            title: 'Glossary', description: 'Every term OpenVibe links to — sites, concepts, products, services and features — from the network registry.',
            decision: pageDecision('/glossary'), canonical, agent: true,
            jsonLd: oneGraph([glossaryView.glossaryJsonLd({ terms: data.terms, version: data.version, url: canonical })]),
            body: glossaryView.glossaryBody(data),
        };
    };
    router.get('/glossary', wrap(async (req, res) => {
        res.vary('Accept');
        let page;
        try { page = await glossaryPage(); }
        catch (err) {
            if (!(err instanceof GlossaryUnavailable)) throw err;
            res.set('Retry-After', '30');
            return send(req, res, 503, {
                title: 'Glossary unavailable', description: err.message,
                decision: pageDecision('/glossary', { indexable: false }), canonical: seo.canonicalUrl(config.baseUrl, '/glossary'),
                body: '<h1>Glossary unavailable</h1><p>The network glossary could not be loaded just now. Please try again in a little while.</p>',
            });
        }
        send(req, res, 200, page, { cacheable: true });
    }));
    router.get('/new', sendList('new'));

    // ── offers ──────────────────────────────────────────────

    async function readComments(offer, label, ov) {
        if (!community.enabled) return { state: 'unavailable' };
        try {
            const threadId = await community.threadFor(offer, label, ov);
            if (!threadId) return { state: 'unavailable' };
            const data = await community.readThread(threadId, { ctx: ov });
            return { state: 'ok', comments: data.comments || [] };
        } catch (err) {
            console.warn(`[Deals] comments for ${offer.id} unavailable: ${err.message}`);
            return { state: 'unavailable' };
        }
    }

    /** One public offer, as the route and its Markdown twin (server/agent-pages.js) both render it. */
    async function offerPage(offer, { viewer = { kind: 'anonymous' }, ov = null, notice = null, observeValues = null } = {}) {
        const v = await publication.offerView(offer);
        const r = v.root;
        if (r.status === 'disabled') return { status: 410, page: null, removed: r };
        const person = viewer.kind === 'user' && Boolean(viewer.subject);
        const canonical = publication.abs(publication.offerPath(r));
        // Asked first, so the wait for Search runs alongside Community's comments instead of after them.
        const elsewhereP = elsewhereFor(r.title, canonical);
        const c = await readComments(r, r.title, ov);
        const mergedComments = [];
        for (const m of v.members.slice(0, 3)) {
            const tid = community.enabled ? await community.knownThread(m) : null;
            if (!tid) continue;
            try { const data = await community.readThread(tid, { ctx: ov }); mergedComments.push({ title: m.title, comments: { state: 'ok', comments: data.comments || [] } }); } catch { mergedComments.push({ title: m.title, comments: { state: 'unavailable' } }); }
        }
        const isMod = access.isStaff(viewer);
        const elsewhere = await elsewhereP;
        return {
            status: 200,
            page: {
                agent: true,
                title: r.title,
                styles: ['kit.css'],
                description: `${views.priceText(v.latest)}${v.latest ? ` as of ${views.when(v.latest.observed_at)}` : ''}${r.seller ? ` at ${r.seller}` : v.store ? ` at ${v.store.name || v.store.domain}` : ''}.${r.description ? ` ${r.description.slice(0, 120)}` : ''}`,
                decision: v.decision,
                canonical,
                type: 'website',
                feeds: FEEDS, feedLinks: FEED_TAGS,
                // The deal this page shows, on its <main> (data-ov-view-open): Shared's ov-views.js opens it once and stops
                // it when the page is left, a boost swap included. Nothing for a deal that is not counted (view-ref.js).
                viewOpen: viewRef(r),
                jsonLd: oneGraph([publication.offerJsonLd(v), seo.structuredData.breadcrumbs([{ name: 'Deals', url: publication.abs('/') }, ...(v.store ? [{ name: v.store.name || v.store.domain, url: publication.abs(publication.storePath(v.store)) }] : []), { name: r.title, url: canonical }])]),
                body: views.offerPage({
                    v, dto: publication.offerDto(v), viewer, csrf: person ? csrfToken(config, viewer) : '', myVote: person ? await votes.mine(viewer.subject, r) : 0,
                    comments: c, mergedComments, canEdit: access.canEdit(viewer, r), isMod,
                    log: isMod ? await offers.moderationLog(r) : null, flags: isMod ? await Promise.all((await flags.forOffer(v.ids)).map(flags.dto)) : null, urls,
                    notice, observeValues, elsewhere,
                }),
            },
        };
    }

    /** One public offer by slug for the agent twin, following a merge to its root; null when unknown or removed. */
    async function offerBySlug(slug) {
        const offer = await reads.find(String(slug || ''));
        if (!offer) return null;
        const root = offer.merged_into ? await reads.root(offer) : offer;
        const out = await offerPage(root);
        return out.status === 200 ? out.page : null;
    }

    async function offerFor(req, res) {
        const slug = String(req.params.slug || '');
        const json = slug.endsWith('.json');
        const offer = await reads.find(json ? slug.slice(0, -5) : slug);
        if (!offer) { notFound(req, res); return null; }
        if (offer.merged_into) {
            const root = await reads.root(offer);
            // A link already posted whose deal was merged before the person followed it: the canonical deal keeps the
            // notice and the validated typed price, and the hop is private and temporary like the page it leads to.
            if (!json && req.query.duplicate) {
                const qs = new URLSearchParams({ duplicate: '1', ...submittedPrice(req.query) }).toString();
                cacheHeaders(req, res, { cacheable: false });
                res.redirect(302, `${publication.offerPath(root)}?${qs}#report`);
                return null;
            }
            res.set('Cache-Control', cache.htmlHeaders({ maxAge: 300 }));
            res.redirect(301, `${publication.offerPath(root)}${json ? '.json' : ''}`);
            return null;
        }
        return { offer, json };
    }

    router.get('/d/:slug', wrap(async (req, res) => {
        const f = await offerFor(req, res);
        if (!f) return;
        if (f.json) {
            const v = await publication.offerView(f.offer);
            const r = v.root;
            if (r.status === 'disabled') return sendJson(req, res, 410, { id: r.id, slug: r.slug, status: 'disabled', reason: r.disabled_reason }, v.decision, { cacheable: false });
            return sendJson(req, res, 200, { offer: publication.offerDto(v) }, v.decision);
        }
        const duplicate = req.query.duplicate ? submittedPrice(req.query) : null;
        const notice = duplicate ? { duplicate: true }
            : req.query.done ? { text: { vote: 'Your vote is recorded.', observe: 'Thanks — your observation is recorded with the time you saw it.', flag: 'Thanks — moderators will look at your report.', expire: 'Marked expired.', comment: 'Comment posted.', moderated: 'Done.' }[req.query.done] || 'Done.' } : null;
        const out = await offerPage(f.offer, { viewer: req.viewer, ov: req.ov, notice, observeValues: duplicate });
        if (out.status !== 200) return messagePage(req, res, out.status, 'This deal was removed', `Moderators removed this deal${out.removed.disabled_reason ? `: ${out.removed.disabled_reason}` : ''}.`, { href: '/', label: 'Hot deals' });
        send(req, res, 200, out.page, { cacheable: !duplicate });
    }));

    /** The price a person typed with a link that was already posted: kept only when it parses as a price and a currency. */
    function submittedPrice(input = {}) {
        let price = null, currency = null;
        try { price = parseAmount(typeof input.price === 'string' ? input.price : null, 'price'); } catch { price = null; }
        try { currency = parseCurrency(typeof input.currency === 'string' ? input.currency : null); } catch { currency = null; }
        return price && currency ? { price: price.text, currency } : {};
    }

    const back = (req) => `/d/${encodeURIComponent(req.params.slug)}`;
    const ip = (req) => req.ip || null;

    router.post('/d/:slug/vote', B('deals.vote'), form, wrap(async (req, res) => await act(req, res, back(req), async () => {
        const value = { up: 1, down: -1, remove: 0 }[String(req.body.value || '')];
        if (value === undefined) throw new ApiError(422, 'request.invalid', 'Choose hot, cold or remove');
        if (value === 0) await votes.remove(req.viewer, req.params.slug, { ip: ip(req), traceparent: req.ov && req.ov.traceparent });
        else await votes.set(req.viewer, req.params.slug, value, { ip: ip(req), traceparent: req.ov && req.ov.traceparent });
        return `${back(req)}?done=vote`;
    })));

    router.post('/d/:slug/observe', B('deals.offer.observe'), form, wrap(async (req, res) => await act(req, res, back(req), async () => {
        await offers.observe(req.viewer, req.params.slug, req.body, { ip: ip(req), traceparent: req.ov && req.ov.traceparent });
        return `${back(req)}?done=observe#history`;
    })));

    router.post('/d/:slug/flag', B('deals.flag.create'), form, wrap(async (req, res) => await act(req, res, back(req), async () => {
        await flags.report(req.viewer, req.params.slug, req.body, { ip: ip(req) });
        return `${back(req)}?done=flag`;
    })));

    router.post('/d/:slug/expire', B('deals.offer.update'), form, wrap(async (req, res) => await act(req, res, back(req), async () => {
        await offers.expire(req.viewer, req.params.slug, {}, { traceparent: req.ov && req.ov.traceparent });
        return `${back(req)}?done=expire`;
    })));

    router.post('/d/:slug/comments', B('deals.comment.create'), form, wrap(async (req, res) => await act(req, res, back(req), async () => {
        const root = await reads.root(await reads.mustFind(req.params.slug));
        if (root.status === 'disabled') throw new ApiError(409, 'offer.disabled', 'This deal was removed');
        const message = String(req.body.message || '').trim().slice(0, 4000);
        if (!message) return `${back(req)}#comments`;
        if (!community.enabled) throw new ApiError(503, 'comments.unavailable', 'Comments are not available right now');
        try {
            const threadId = await community.threadFor(root, root.title, req.ov);
            await community.comment(threadId, req.viewer.subject, { message }, req.ov);
        } catch (err) {
            throw new ApiError(err.status && err.status < 500 ? err.status : 503, 'comments.unavailable', `Community did not accept the comment: ${err.message}`);
        }
        return `${back(req)}?done=comment#comments`;
    })));

    // ── products and stores ─────────────────────────────────

    async function productPage(slug) {
        const raw = String(slug || '');
        const json = raw.endsWith('.json');
        const product = await catalog.productBySlug(json ? raw.slice(0, -5) : raw);
        if (!product) return null;
        const canonical = publication.abs(publication.productPath(product));
        // Asked first, so the wait for Search runs alongside the product's offer reads instead of after them.
        const elsewhereP = json ? null : elsewhereFor(product.name, canonical);
        const pv = await publication.productView(product);
        if (json) return { json: true, product, pv };
        const elsewhere = await elsewhereP;
        return {
            status: 200,
            page: {
                agent: true,
                title: `${product.name} — price comparison`,
                description: `Offers for ${product.name}, each with the time its price was observed.`,
                decision: pv.decision, canonical,
                feeds: FEEDS, feedLinks: FEED_TAGS,
                jsonLd: oneGraph([publication.productJsonLd(pv), seo.structuredData.breadcrumbs([{ name: 'Deals', url: publication.abs('/') }, { name: product.name, url: canonical }])]),
                body: views.productPage({ pv, urls, elsewhere }),
            },
        };
    }

    router.get('/p/:slug', wrap(async (req, res) => {
        const out = await productPage(req.params.slug);
        if (!out) return notFound(req, res);
        if (out.json) {
            const { product, pv } = out;
            return sendJson(req, res, 200, {
                product: { id: product.id, slug: product.slug, name: product.name, brand: product.brand, category: product.category, url: publication.abs(publication.productPath(product)), aliases: pv.aliases.map((a) => ({ kind: a.kind, value: a.value })) },
                offers: pv.offers.map((v) => { const d = publication.offerDto(v); return { id: d.id, slug: d.slug, url: d.url, title: d.title, status: d.status, store: d.store, latest_observation: d.latest_observation, freshness: d.freshness }; }),
                indexability: { indexable: pv.decision.indexable, robots: pv.decision.robots, reasons: pv.decision.reasons },
            }, pv.decision);
        }
        send(req, res, 200, out.page, { cacheable: true });
    }));

    async function storePage(domain, page = 1) {
        const st = await catalog.storeByDomain(String(domain || ''));
        if (!st) return null;
        const path = publication.storePath(st);
        const total = await listings.countStore(st.id);
        const pager = ssr.paginate({ page, perPage: PER_PAGE, total, href: (p) => (p === 1 ? path : `${path}?page=${p}`) });
        if (pager.outOfRange && total) return null;
        const list = await publication.offerViews(await listings.byStore(st.id, PER_PAGE, pager.offset));
        const canonical = seo.canonicalUrl(config.baseUrl, pager.page === 1 ? path : `${path}?page=${pager.page}`, { query: ['page'] });
        const decision = pageDecision(canonical, { empty: total === 0, query: ['page'] });
        return {
            agent: true,
            title: `Deals at ${st.name || st.domain}`, decision, canonical,
            feeds: FEEDS, feedLinks: FEED_TAGS,
            jsonLd: trail(decision, [{ name: 'Deals', url: '/' }, { name: st.name || st.domain }], canonical),
            prev: pager.prev ? pager.prev.href : null, next: pager.next ? pager.next.href : null,
            body: views.storePage({ st, views: list, pager, urls, stats: await listings.storeStats(st.id, store.now()) }),
        };
    }

    router.get('/s/:domain', wrap(async (req, res) => {
        const page = await storePage(req.params.domain, pageNumber(req));
        if (!page) return notFound(req, res);
        send(req, res, 200, page, { cacheable: true });
    }));

    // ── shops (the seller a source names, migration 0006) ──
    async function sellersIndexPage() {
        const sellers = await listings.sellers();
        const decision = pageDecision('/at', { empty: sellers.length === 0 });
        const canonical = seo.canonicalUrl(config.baseUrl, '/at');
        return {
            agent: true,
            title: 'Deals by shop', decision, canonical,
            feeds: FEEDS, feedLinks: FEED_TAGS,
            jsonLd: trail(decision, [{ name: 'Deals', url: '/' }, { name: 'Shops' }], canonical),
            body: views.sellersPage({ sellers }),
        };
    }

    router.get('/at', wrap(async (req, res) => send(req, res, 200, await sellersIndexPage(), { cacheable: true })));
    // How a shop lists its own deals (DEALS-LP): the claim is Sources' merchant opt-in.
    router.get('/stores', (req, res) => send(req, res, 200, {
        title: 'List your store\'s deals', decision: pageDecision('/stores'), canonical: seo.canonicalUrl(config.baseUrl, '/stores'),
        description: 'Run a shop? Claim your domain on OpenVibe.Sources, prove it is yours, name your feed or sitemap, and your own offers appear on OpenVibe.Deals. No fee, no referral codes.',
        body: views.storesPage({ merchantUrl: `${config.sourcesPublicUrl || 'https://sources.openvibe.network'}/merchant` }),
    }, { cacheable: true }));

    async function sellerPage(seller, page = 1) {
        const want = String(seller || '').toLowerCase();
        const hit = /^[a-z0-9-]{1,80}$/.test(want) ? (await listings.sellers()).find((x) => x.slug === want) : null;
        if (!hit) return null;
        const path = `/at/${hit.slug}`;
        const total = await listings.countSeller(hit.seller);
        const pager = ssr.paginate({ page, perPage: PER_PAGE, total, href: (p) => (p === 1 ? path : `${path}?page=${p}`) });
        if (pager.outOfRange && total) return null;
        const list = await publication.offerViews(await listings.bySeller(hit.seller, PER_PAGE, pager.offset));
        const canonical = seo.canonicalUrl(config.baseUrl, pager.page === 1 ? path : `${path}?page=${pager.page}`, { query: ['page'] });
        const decision = pageDecision(canonical, { empty: total === 0, query: ['page'] });
        return {
            agent: true,
            title: `Deals at ${hit.seller}`, decision, canonical,
            description: `${total} deal${total === 1 ? '' : 's'} at ${hit.seller}, each with its source, price and when it was seen.`,
            feeds: FEEDS, feedLinks: FEED_TAGS,
            jsonLd: trail(decision, [{ name: 'Deals', url: '/' }, { name: 'Shops', url: '/at' }, { name: hit.seller }], canonical),
            prev: pager.prev ? pager.prev.href : null, next: pager.next ? pager.next.href : null,
            body: views.sellerPage({ seller: hit.seller, views: list, pager, urls, total }),
        };
    }

    router.get('/at/:seller', wrap(async (req, res) => {
        const page = await sellerPage(req.params.seller, pageNumber(req));
        if (!page) return notFound(req, res);
        send(req, res, 200, page, { cacheable: true });
    }));

    // ── categories (as each deal's source names it, migration 0007) ──
    async function categoriesIndexPage() {
        const categories = await listings.categories();
        const decision = pageDecision('/c', { empty: categories.length === 0 });
        const canonical = seo.canonicalUrl(config.baseUrl, '/c');
        return {
            agent: true,
            title: 'Deals by category', decision, canonical,
            description: 'Every deal category on OpenVibe.Deals, from TVs to cleaning supplies, with how many active deals each has.',
            feeds: FEEDS, feedLinks: FEED_TAGS,
            jsonLd: trail(decision, [{ name: 'Deals', url: '/' }, { name: 'Categories' }], canonical),
            body: views.categoriesPage({ categories }),
        };
    }

    router.get('/c', wrap(async (req, res) => send(req, res, 200, await categoriesIndexPage(), { cacheable: true })));

    async function categoryPage(category, page = 1) {
        const want = String(category || '').toLowerCase();
        const hit = /^[a-z0-9-]{1,80}$/.test(want) ? (await listings.categories()).find((x) => x.slug === want) : null;
        if (!hit) return null;
        const path = `/c/${hit.slug}`;
        const total = await listings.countCategory(hit.category);
        const pager = ssr.paginate({ page, perPage: PER_PAGE, total, href: (p) => (p === 1 ? path : `${path}?page=${p}`) });
        if (pager.outOfRange && total) return null;
        const list = await publication.offerViews(await listings.byCategory(hit.category, PER_PAGE, pager.offset));
        const canonical = seo.canonicalUrl(config.baseUrl, pager.page === 1 ? path : `${path}?page=${pager.page}`, { query: ['page'] });
        const decision = pageDecision(canonical, { empty: total === 0, query: ['page'] });
        return {
            agent: true,
            title: `${hit.category} deals`, decision, canonical,
            description: `${total} active ${hit.category} deal${total === 1 ? '' : 's'}, each with its shop, its price and when that price was seen.`,
            feeds: FEEDS, feedLinks: FEED_TAGS,
            jsonLd: trail(decision, [{ name: 'Deals', url: '/' }, { name: 'Categories', url: '/c' }, { name: hit.category }], canonical),
            prev: pager.prev ? pager.prev.href : null, next: pager.next ? pager.next.href : null,
            body: views.categoryPage({ category: hit.category, views: list, pager, urls, total }),
        };
    }

    router.get('/c/:category', wrap(async (req, res) => {
        const page = await categoryPage(req.params.category, pageNumber(req));
        if (!page) return notFound(req, res);
        send(req, res, 200, page, { cacheable: true });
    }));

    // ── search ──────────────────────────────────────────────

    router.get('/search', actorLimits.reads('deals.search'), wrap(async (req, res) => {
        const q = String(req.query.q || '').slice(0, 100);
        const page = pageNumber(req);
        const r = q ? await listings.search(q, { limit: PER_PAGE, offset: (page - 1) * PER_PAGE }) : { total: 0, rows: [] };
        const pager = q ? ssr.paginate({ page, perPage: PER_PAGE, total: r.total, href: (p) => `/search?q=${encodeURIComponent(q)}&page=${p}` }) : null;
        send(req, res, 200, {
            title: q ? `Search: ${q}` : 'Search deals',
            decision: pageDecision('/search', { indexable: false }),
            body: views.searchPage({ q, results: await publication.offerViews(r.rows), pager, urls, csrf: csrf(req), signedIn: signedIn(req) }),
        });
    }));

    // ── submit ──────────────────────────────────────────────

    router.get('/submit', wrap(async (req, res) => {
        if (!signedIn(req)) {
            return send(req, res, 200, { title: 'Submit a deal', decision: pageDecision('/submit', { indexable: false }), body: views.message({ heading: 'Submit a deal', text: 'Sign in with your OpenVibe account to submit a deal.', action: { href: '/auth/login?next=%2Fsubmit', label: 'Sign in' } }) });
        }
        send(req, res, 200, { title: 'Submit a deal', decision: pageDecision('/submit', { indexable: false }), body: views.submitForm({ csrf: csrf(req), fill: fillState() }) });
    }));

    // Fill in the form from a link or a photo (OpenVibe Find, domain/deal-fill.js): behind DEALS_FIND, off by default.
    // Nothing is posted: the filled form comes back with where each field came from, for the person to check.
    const fillState = (input = {}, result = null, error = null) => (dealFill.enabled() ? { input, result, error } : null);
    router.post('/submit/fill', (req, res, next) => (dealFill.enabled() ? next() : notFound(req, res)), B('deals.offer.fill'), fillForm, wrap(async (req, res) => {
        if (!formGuard(req, res, '/submit')) return;
        const b = req.body || {};
        const input = { url: typeof b.url === 'string' ? b.url.slice(0, 2048) : '', image_url: typeof b.image_url === 'string' ? b.image_url.slice(0, 2048) : '' };
        // The person leaves while it reads: the paid read stops (unless the same person still waits for it).
        const left = leftSignal(res);
        try {
            const photo = req.fillPhoto; delete req.fillPhoto;
            if (photo && input.image_url) throw new ApiError(422, 'request.invalid', 'Choose a device photo or a photo link, not both.');
            const dataUrl = await photoDataUrl(photo);
            const r = await dealFill.fill(req.viewer.subject, { ...input, ...(dataUrl ? { image_data_url: dataUrl } : {}) }, { signal: left });
            const values = Object.fromEntries(Object.entries(r.fields).map(([k, f]) => [k, f.value]));
            send(req, res, 200, { title: 'Submit a deal', decision: pageDecision('/submit', { indexable: false }), body: views.submitForm({ csrf: csrf(req), values: { ...values, url: r.url || '' }, fill: fillState(input, r) }) });
        } catch (err) {
            if (left.aborted) return;
            if (!(err instanceof ApiError)) throw err;
            if (err.extra && err.extra.retry_after) res.set('Retry-After', String(err.extra.retry_after));
            send(req, res, err.status, { title: 'Submit a deal', decision: pageDecision('/submit', { indexable: false }), body: views.submitForm({ csrf: csrf(req), values: { url: input.url }, fill: fillState(input, null, err.message) }) });
        }
    }));

    router.post('/submit', B('deals.offer.submit'), form, wrap(async (req, res) => {
        if (!formGuard(req, res, '/submit')) return;
        const b = req.body || {};
        const input = {
            url: b.url, title: b.title, description: b.description, price: b.price, currency: b.currency, shipping: b.shipping,
            shipping_note: b.shipping_note, condition: b.condition, availability: b.availability, store_name: b.store_name,
            // datetime-local has no zone: it is read as UTC, and the form says so on the page it renders.
            expires_at: b.expires_at ? `${b.expires_at}${/Z|[+-]\d\d:\d\d$/.test(b.expires_at) ? '' : 'Z'}` : null,
            product: b.product_name || b.product_gtin ? { name: b.product_name, gtin: b.product_gtin } : null,
            // The product a fill matched, ticked by the person: linked by its slug, never created again.
            product_slug: typeof b.product_slug === 'string' && b.product_slug ? b.product_slug : undefined,
        };
        try {
            const { offer } = await offers.submit(req.viewer, input, { ip: ip(req), traceparent: req.ov && req.ov.traceparent });
            res.redirect(303, publication.offerPath(offer));
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            // The deal already here, with what the person typed: its page says so and fills its price form with it.
            if (err.code === 'offer.duplicate') {
                const typed = submittedPrice(input);
                const qs = new URLSearchParams({ duplicate: '1', ...typed }).toString();
                return res.redirect(303, `${new URL(err.extra.existing.url).pathname}?${qs}#report`);
            }
            // The product a fill matched stays ticked when the form comes back with an error.
            const kept = input.product_slug ? await catalog.productBySlug(input.product_slug) : null;
            send(req, res, err.status, { title: 'Submit a deal', decision: pageDecision('/submit', { indexable: false }), body: views.submitForm({ csrf: csrf(req), values: b, error: err.message, fill: fillState(), product: kept ? { slug: kept.slug, name: kept.name, url: publication.productPath(kept) } : null }) });
        }
    }));

    // ── watches ─────────────────────────────────────────────

    /** /watches?kind=keyword&query=zappos.com, from a shop's "Alert me": only a known kind and plain words. */
    const watchValues = (q = {}) => ({
        kind: ['keyword', 'price_below', 'product', 'search'].includes(String(q.kind)) ? String(q.kind) : 'keyword',
        query: typeof q.query === 'string' ? q.query.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') : '',
    });
    /** What a person typed into the Add form, kept when it comes back with an error: plain text, bounded. */
    const postedWatch = (b = {}) => {
        const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : '');
        return { ...watchValues(b), product: text(b.product, 200), max_price: text(b.max_price, 20), currency: text(b.currency, 3) };
    };
    async function watchesPage(req, res, status = 200, { error, notice, values } = {}) {
        const list = await Promise.all((await watches.list(req.viewer.subject)).map(watches.dto));
        // A default that cannot be read is not known: null, never "Only me" (the page says it is not known right now).
        const defaultAudience = ctx.sharing ? await ctx.sharing.defaultOf(req.viewer.subject).catch((err) => {
            ctx.log.warn('[Deals] the watch default could not be read:', err.message);
            return null;
        }) : 'private';
        send(req, res, status, { title: 'Watches', decision: pageDecision('/watches', { indexable: false }), head: SHARE_HEAD, body: views.watchesPage({ csrf: csrf(req), watches: list, error, notice, urls, values: values || watchValues(req.query), defaultAudience }) });
    }

    router.get('/mine', wrap(async (req, res) => {
        if (!signedIn(req)) return send(req, res, 200, { title: 'Your deals', decision: pageDecision('/mine', { indexable: false }), body: views.message({ heading: 'Your deals', text: 'Sign in to see the deals you submitted.', action: { href: '/auth/login?next=%2Fmine', label: 'Sign in' } }) });
        send(req, res, 200, { title: 'Your deals', decision: pageDecision('/mine', { indexable: false }), body: views.mineList({ list: await offers.mine(req.viewer.subject) }) });
    }));
    router.get('/watches', wrap(async (req, res) => {
        if (!signedIn(req)) {
            const { kind, query } = watchValues(req.query);
            const preview = Array.from(query.replace(/\s+/g, ' ')).slice(0, 80).join('');
            const params = new URLSearchParams();
            if (kind !== 'keyword') params.set('kind', kind);
            if (query) params.set('query', query);
            const next = params.size ? `/watches?${params}` : '/watches';
            return send(req, res, 200, {
                title: 'Watches', decision: pageDecision('/watches', { indexable: false }),
                body: views.message({
                    heading: 'Watches',
                    text: preview ? `Sign in to watch deals matching “${preview}”, and to get alerts when prices change.` : 'Sign in to watch keywords, products and prices, and to save searches.',
                    action: { href: `/auth/login?next=${encodeURIComponent(next)}`, label: 'Sign in' },
                }),
            });
        }
        await watchesPage(req, res);
    }));

    // The person's default for new watches, and "apply to all" (design rule 2).
    router.post('/watches/defaults', form, wrap(async (req, res) => {
        if (!formGuard(req, res, '/watches')) return;
        if (ctx.sharing) {
            const audience = ['private', 'people', 'link', 'public'].includes(req.body.audience) ? req.body.audience : 'private';
            try {
                await ctx.sharing.setDefault(req.viewer.subject, audience, { applyAll: String(req.body.apply_all || '') === '1' });
            } catch (err) {
                ctx.log.warn('[Deals] the watch default was not saved:', err.message);
                return await watchesPage(req, res, 500, { error: 'Your setting was not saved, and your watches were not changed. Try again.' });
            }
        }
        res.redirect(303, '/watches');
    }));

    // One watch's own page (design 2026-11-06, step 6): its owner's, or a reader it was shared with. A watch shared with
    // specific people answers the gate to everyone else and never shows what it looks for.
    router.get('/watches/:id', wrap(async (req, res) => {
        const id = String(req.params.id || '');
        const out = await watches.view(req.viewer, id);
        if (!out) {
            const audience = ctx.sharing ? await ctx.sharing.audienceOf(id).catch(() => null) : null;
            if (audience === 'people') {
                const signedInUser = signedIn(req) ? req.viewer : null;
                return send(req, res, 404, {
                    title: 'A watch shared with specific people', decision: pageDecision('/watches', { indexable: false }), head: SHARE_HEAD,
                    body: views.watchGate({ id, signedInAs: signedInUser && signedInUser.user ? signedInUser.user.username || '' : '', signInUrl: `/auth/login?next=${encodeURIComponent(req.originalUrl)}` }),
                });
            }
            return send(req, res, 404, { title: 'Not found', decision: pageDecision('/watches', { indexable: false }), body: views.message({ heading: 'Not found', text: 'There is no watch at this address.' }) });
        }
        const audience = ctx.sharing ? await ctx.sharing.audienceOf(id).catch(() => null) : null;
        send(req, res, 200, {
            title: out.watch.kind === 'search' ? 'Saved search' : 'Watch', decision: pageDecision('/watches', { indexable: false }), head: SHARE_HEAD,
            body: views.watchPage({ watch: await watches.dto(out.watch), mine: out.mine, audience, csrf: csrf(req), urls }),
        });
    }));

    router.post('/watches', B('deals.watch'), form, wrap(async (req, res) => {
        if (!formGuard(req, res, '/watches')) return;
        try {
            const b = req.body || {};
            await watches.create(req.viewer.subject, { kind: b.kind, query: b.query, product: b.product || null, max_price: b.max_price, currency: b.currency, label: b.label });
            res.redirect(303, '/watches');
        } catch (err) {
            if (!(err instanceof ApiError)) throw err;
            await watchesPage(req, res, err.status, { error: err.message, values: postedWatch(req.body) });
        }
    }));

    router.post('/watches/:id/delete', B('deals.watch'), form, wrap(async (req, res) => await act(req, res, '/watches', async () => {
        await watches.remove(req.viewer.subject, req.params.id);
        return '/watches';
    })));

    // ── moderation ──────────────────────────────────────────

    function modGuard(req, res) {
        if (!signedIn(req)) { res.redirect(303, '/auth/login?next=%2Fmod'); return false; }
        if (!access.isStaff(req.viewer)) { messagePage(req, res, 403, 'Moderators only', 'This page is for OpenVibe moderators.'); return false; }
        return true;
    }

    router.get('/mod', wrap(async (req, res) => {
        if (!modGuard(req, res)) return;
        const dups = await Promise.all((await listings.possibleDuplicates()).map(async (d) => ({ a: await reads.get(d.a), b: await reads.get(d.b) })));
        send(req, res, 200, {
            title: 'Moderation', decision: pageDecision('/mod', { indexable: false }),
            body: views.modPage({ csrf: csrf(req), flags: await Promise.all((await flags.list({ status: 'open' })).map(flags.dto)), pending: await listings.pendingReview(), duplicates: dups, urls }),
        });
    }));

    router.post('/mod/offers/:slug/:action', B('deals.offer.moderate'), form, wrap(async (req, res) => {
        if (!modGuard(req, res)) return;
        const tp = { traceparent: req.ov && req.ov.traceparent };
        await act(req, res, `/d/${encodeURIComponent(req.params.slug)}`, async () => {
            const b = req.body || {};
            switch (req.params.action) {
                case 'merge': { const out = await offers.merge(req.viewer, req.params.slug, b.into, { reason: b.reason }, tp); return `${publication.offerPath(out.offer)}?done=moderated`; }
                case 'unmerge': { const out = await offers.unmerge(req.viewer, req.params.slug, { reason: b.reason }, tp); return `${publication.offerPath(out.offer)}?done=moderated`; }
                case 'disable': await offers.disable(req.viewer, req.params.slug, { reason: b.reason }, tp); return '/mod';
                case 'enable': await offers.enable(req.viewer, req.params.slug, { reason: b.reason }, tp); break;
                case 'review': await offers.review(req.viewer, req.params.slug, { note: b.note }, tp); break;
                case 'expire': await offers.expire(req.viewer, req.params.slug, { reason: b.reason }, tp); break;
                default: throw new ApiError(404, 'route.not_found', 'No such action');
            }
            return `/d/${encodeURIComponent((await reads.root(await reads.mustFind(req.params.slug))).slug)}?done=moderated`;
        });
    }));

    router.post('/mod/flags/:id/:action', B('deals.offer.moderate'), form, wrap(async (req, res) => {
        if (!modGuard(req, res)) return;
        await act(req, res, '/mod', async () => {
            const status = { resolve: 'resolved', dismiss: 'dismissed' }[req.params.action];
            if (!status) throw new ApiError(404, 'route.not_found', 'No such action');
            await flags.resolve(req.viewer, req.params.id, { status, resolution: req.body.resolution }, { traceparent: req.ov && req.ov.traceparent });
            return '/mod';
        });
    }));

    // ── feeds (never viewer-dependent) ──────────────────────

    // A browser extension calling /feed.json (its Origin is a *-extension:// scheme). DealNews' feed terms
    // forbid their feed's content inside a browser extension (server/domain/source-policy.js), so such a
    // caller is served without any offer a source policy hides from extensions, as in server/http/api.js.
    const EXTENSION_ORIGIN = /^(chrome|moz|safari-web|safari|ms-browser|devtools)-extension:\/\//i;
    const fromExtension = (req) => EXTENSION_ORIGIN.test(String(req.get('origin') || ''));

    async function feedItems() {
        const offers = await listings.newest(50, 0);
        const pageViews = await publication.offerViews(offers);
        return offers.map((o, i) => {
            const v = pageViews[i];
            const price = `${views.priceText(v.latest)}${v.latest ? ` as of ${iso(v.latest.observed_at)}` : ''}`;
            // A source policy may require attribution: carried as text in the summary and as a tag.
            const via = v.attribution ? `Deal via ${v.attribution.text}` : null;
            return {
                id: `tag:openvibe.deals,2026:offer/${o.id}`, url: publication.abs(publication.offerPath(o)), title: o.title,
                summary: `${via ? `${via}. ` : ''}${price}${v.root.seller ? ` at ${v.root.seller}` : v.store ? ` at ${v.store.name || v.store.domain}` : ''}.${o.description ? ` ${o.description.slice(0, 300)}` : ''}`,
                tags: via ? [via] : undefined,
                published: o.created_at, updated: Math.max(o.updated_at, v.latest ? v.latest.observed_at : 0), decision: v.decision, extensionExcluded: v.extensionExcluded,
            };
        });
    }
    const channel = () => ({ title: 'OpenVibe.Deals — new deals', link: publication.abs('/new'), description: 'New deals, each with its source and the time its price was observed.', language: 'en' });
    const sendFeed = (req, res, type, xml) => {
        const etag = `"${crypto.createHash('sha256').update(xml).digest('hex').slice(0, 32)}"`;
        res.type(type).set('Cache-Control', 'public, max-age=300').set('ETag', etag).vary('Origin');
        const inm = req.headers && req.headers['if-none-match'];
        if (inm && String(inm).split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) return res.status(304).end();
        return res.send(xml);
    };
    async function sendDealFeed(req, res, format) {
        const extension = fromExtension(req);
        const items = (await feedItems()).filter((i) => i.decision.listable && !(extension && i.extensionExcluded)).slice(0, 50).map((i) => ({
            title: i.title, link: i.url, guid: i.id, description: i.summary, author: 'OpenVibe.Deals', published: i.published, updated: i.updated,
        }));
        const self = format === 'rss' ? publication.abs('/feed.xml') : publication.abs('/feed.atom');
        const xml = sharedSeo.feedXml({ ...channel(), selfUrl: self, ...(items.length ? {} : { updated: store.now() }), items }, { format });
        return sendFeed(req, res, format === 'rss' ? 'application/rss+xml' : 'application/atom+xml', xml);
    }
    router.get('/feed.xml', async (req, res) => sendDealFeed(req, res, 'rss'));
    router.get('/feed.atom', async (req, res) => sendDealFeed(req, res, 'atom'));
    router.get('/atom.xml', async (req, res) => sendDealFeed(req, res, 'atom'));
    router.get('/feed.json', async (req, res) => {
        const items = await feedItems();
        const visible = fromExtension(req) ? items.filter((i) => !i.extensionExcluded) : items;
        return res.type('application/feed+json').set('Cache-Control', cache.htmlHeaders({ maxAge: 300 })).vary('Origin')
            .send(JSON.stringify(seo.jsonFeed({ ...channel(), feedUrl: publication.abs('/feed.json') }, visible)));
    });

    // The public pages the agent layer's Markdown twins (server/agent-pages.js) render with the same builders.
    const publicViews = {
        home: homeData, list: listPage, offer: offerBySlug, product: productPage,
        store: storePage, sellers: sellersIndexPage, seller: sellerPage,
        categories: categoriesIndexPage, category: categoryPage, updates: updatesPage, glossary: glossaryPage,
    };

    // The shared builds the worker keeps warm (server/worker.js): each refreshes on its own TTL.
    return { router, notFound, messagePage, publicViews, warm: [homeData, hotData] };
}

module.exports = { createPages, GlossaryUnavailable, RELATED_WAIT_MS };
