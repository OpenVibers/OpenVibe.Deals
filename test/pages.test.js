'use strict';
/**
 * Server-rendered pages useful without JavaScript; expiry and moderation reach pages, feeds,
 * sitemaps and Search; discovery artifacts; caching; operations endpoints. No seed deals.
 */
const assert = require('assert');

function assertSitemapLastmods(xml, tag = 'url') {
    const entries = [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))];
    for (const [, body] of entries) {
        const match = /<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/.exec(body);
        assert.ok(match, body);
        assert.strictEqual(new Date(match[1]).toISOString().slice(0, 10), match[1]);
    }
    return entries;
}

const { boot, check, done, robotsOf, jsonLd, HOUR } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const [alice, bob] = ['alice', 'bob'].map((n) => t.network.addUser(n));
    let deal, timed;

    await check('the site starts empty: no seed deals, an honest empty page that is noindex', async () => {
        assert.strictEqual((await t.ctx.store.db.prepare('SELECT COUNT(*) AS n FROM deal_offers').get()).n, 0);
        const r = await t.get('/');
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /class="ovk-empty"/, 'the empty home draws the kit empty state');
        assert.match(r.text, /No deal has been posted yet/);
        assert.match(r.text, /class="ovk-btn[^"]*" href="\/submit"/, 'the empty state offers one button forward');
        assert.strictEqual(robotsOf(r.text), 'noindex, follow');
        assert.match(r.headers.get('cache-control'), /public, max-age=60/);
    });

    await check('every page carries the boost marker and script, and the navbar signs in back to the current page', async () => {
        for (const p of ['/', '/new', '/search?q=drone', '/updates', '/submit']) {
            const r = await t.get(p);
            assert.strictEqual(r.status, 200, p);
            assert.match(r.text, /<meta name="ov-boost" content="deals@[^"]*">/, `${p} carries the release marker`);
            assert.match(r.text, /<script src="\/shared\/boost\.js\?v=[0-9a-f]+" data-main="#main" defer><\/script>/, `${p} starts boost on <main>`);
            assert.ok(r.text.includes('"loginUrl":"/auth/login?next={path}"'), `${p}: the navbar login returns to the current page`);
        }
    });

    await check('/submit: sign-in first; then a plain form with a form token; a forged token is refused', async () => {
        const anon = await t.get('/submit');
        assert.match(anon.text, /Sign in with your OpenVibe account/);
        const page = await t.get('/submit', { as: alice });
        assert.match(page.text, /<form method="post" action="\/submit"/);
        assert.match(page.text, /name="csrf" value="[^"]+"/);
        assert.match(page.headers.get('cache-control'), /private, no-store/);
        const forged = await t.get('/submit', { as: alice, form: { url: 'https://x.example/', title: 'Nope', csrf: 'x' } });
        assert.strictEqual(forged.status, 403);
        const anonPost = await t.get('/submit', { form: { url: 'https://x.example/', title: 'Nope' } });
        assert.strictEqual(anonPost.status, 303);
        assert.match(anonPost.headers.get('location'), /^\/auth\/login/);
    });

    await check('a submitted deal page: price as of its time, history, sources, store, votes, JSON twin, JSON-LD, breadcrumbs', async () => {
        deal = await t.submit(alice, { url: 'https://gadgets.example/drone?ref=abc', title: 'Mini drone with camera', price: '79.00', currency: 'USD', shipping: '4.99', condition: 'new', availability: 'in_stock', description: 'Folding **mini** drone.', store_name: 'Gadgets Inc' });
        assert.strictEqual(deal.url, 'https://gadgets.example/drone', 'tracking parameter stripped');
        const r = await t.get(`/d/${deal.slug}`);
        assert.strictEqual(r.status, 200);
        for (const re of [/Mini drone with camera/, /79.00 USD/, /\+ 4.99 USD shipping/, /Price history/, /Submitted by a member/, /Gadgets Inc/, /<strong>mini<\/strong>/, /\.json"/, /Sign in<\/a> to vote/]) assert.match(r.text, re);
        assert.match(r.text, /rel="nofollow noopener ugc"/);
        const types = jsonLd(r.text).map((x) => x['@type']);
        // openvibe-shared 4.562.0: every indexable page also names OpenVibe and its own site, after the page's nodes.
        assert.deepStrictEqual(types, ['Product', 'BreadcrumbList', 'Organization', 'WebSite']);
        const [org, site] = jsonLd(r.text).slice(2);
        assert.strictEqual(org['@id'], 'https://openvibe.network/#org', "OpenVibe's organization");
        assert.deepStrictEqual([site['@id'], site.name, site.url, site.publisher['@id']], ['https://openvibe.deals/#site', 'OpenVibe.Deals', 'https://openvibe.deals/', org['@id']], 'the site is OpenVibe.Deals, published by OpenVibe');
        const ld = jsonLd(r.text)[0].offers[0];
        assert.deepStrictEqual([ld.price, ld.priceCurrency, ld.itemCondition, ld.seller.name], [79, 'USD', 'https://schema.org/NewCondition', 'Gadgets Inc']);
        assert.strictEqual(ld.shippingDetails.shippingRate.value, '4.99');
        assert.match(r.text, /<link rel="canonical" href="https:\/\/openvibe.deals\/d\//);
        const json = await t.get(`/d/${deal.slug}.json`);
        assert.strictEqual(json.status, 200);
        assert.strictEqual(json.json().offer.store.name, 'Gadgets Inc');
    });

    await check('vote and comment with forms only; comments are Community\'s thread, referenced', async () => {
        const v = await t.get(`/d/${deal.slug}/vote`, { as: bob, form: { value: 'up' } });
        assert.strictEqual(v.status, 303);
        const c = await t.get(`/d/${deal.slug}/comments`, { as: bob, form: { message: 'Bought one, works.' } });
        assert.strictEqual(c.status, 303);
        const r = await t.get(`/d/${deal.slug}`, { as: bob });
        assert.match(r.text, /aria-pressed="true">▲ Hot/);
        assert.match(r.text, /Bought one, works./);
        assert.match(r.headers.get('cache-control'), /private, no-store/);
        const thread = [...t.community.threads.values()][0];
        assert.deepStrictEqual(thread.ref, { service: 'deals', type: 'offer', id: deal.id, label: 'Mini drone with camera' });
        const cols = (await t.ctx.store.db.prepare("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'deal_offer_discussion_refs' ORDER BY ordinal_position").all()).map((x) => x.name).join(',');
        assert.doesNotMatch(cols, /message|body|text/);
        t.community.setDown(true);
        const down = await t.get(`/d/${deal.slug}`);
        assert.match(down.text, /Comments are unavailable right now/);
        t.community.setDown(false);
    });

    await check('product, store and search pages', async () => {
        const p = await t.submit(alice, { url: 'https://gadgets.example/drone-pro', title: 'Drone Pro', price: '199', currency: 'USD', product_name: 'SkyCam Drone Pro' });
        const prod = await t.ctx.catalog.product(p.product_id);
        const pr = await t.get(`/p/${prod.slug}`);
        assert.strictEqual(pr.status, 200);
        assert.match(pr.text, /Price comparison/);
        assert.match(pr.text, /199 USD/);
        const st = await t.get('/s/gadgets.example');
        assert.strictEqual(st.status, 200);
        assert.match(st.text, /Mini drone with camera/);
        const s = await t.get('/search?q=drone+camera');
        assert.strictEqual(s.status, 200);
        assert.match(s.text, /Mini drone with camera/);
        assert.doesNotMatch(s.text, /Drone Pro<\/a>/);
        assert.strictEqual(robotsOf(s.text), 'noindex, nofollow');
        assert.strictEqual((await t.get('/p/nope')).status, 404);
    });

    await check('search caps its query: 100 characters and 5 words, extra words ignored', async () => {
        // Five words that all match the deal (title "Mini drone with camera", description "Folding **mini** drone.").
        const five = await t.get(`/search?q=${encodeURIComponent('mini drone with camera folding')}`);
        assert.strictEqual(five.status, 200);
        assert.match(five.text, /Mini drone with camera/);
        // A sixth word that matches nothing is ignored rather than required, so the deal still matches.
        const six = await t.get(`/search?q=${encodeURIComponent('mini drone with camera folding zzznomatch')}`);
        assert.strictEqual(six.status, 200);
        assert.match(six.text, /Mini drone with camera/, 'the 6th word is ignored');
        assert.doesNotMatch(six.text, /No active deals match/);
        // The raw query is truncated to 100 characters before it is echoed or searched: the search box
        // holds exactly 100 characters (the quote right after the 100th proves no more survive there).
        const capped = await t.get(`/search?q=${'a'.repeat(150)}`);
        assert.ok(capped.text.includes(`value="${'a'.repeat(100)}"`), 'the echoed query is capped at 100 characters');
    });

    await check('the submitter marks it expired: badge, noindex (expired), deals.offer.expired, out of lists and sitemaps', async () => {
        const other = await t.get(`/d/${deal.slug}/expire`, { as: bob, form: {} });
        assert.strictEqual(other.status, 403, 'only the submitter or a moderator');
        const r = await t.get(`/d/${deal.slug}/expire`, { as: alice, form: {} });
        assert.strictEqual(r.status, 303);
        const page = await t.get(`/d/${deal.slug}`);
        assert.match(page.text, /This deal expired/);
        assert.strictEqual(robotsOf(page.text), 'noindex, follow');
        const e = await t.events('deals.offer.expired');
        assert.strictEqual(e.length, 1);
        assert.strictEqual(e[0].payload.reason, 'submitter');
        assert.ok(!(await t.get('/')).text.includes(deal.slug));
        assert.ok(!(await t.get('/sitemap-0.xml')).text.includes(deal.slug));
    });

    await check('a stated end time expires the deal on the worker tick; an unknown end never expires by itself', async () => {
        timed = await t.submit(alice, { url: 'https://gadgets.example/flash', title: 'Flash sale earbuds', price: '15', currency: 'USD', expires_at: '2026-09-22T14:00' });
        const open = await t.submit(alice, { url: 'https://gadgets.example/open', title: 'Open-ended cable deal', price: '3', currency: 'USD' });
        assert.match((await t.get(`/d/${open.slug}`)).text, /End date: not stated/);
        t.clock.advance(3 * HOUR);
        await t.ctx.worker.tick();
        assert.strictEqual((await t.ctx.reads.get(timed.id)).status, 'expired');
        assert.strictEqual((await t.ctx.reads.get(timed.id)).expired_reason, 'stated_expiry');
        assert.strictEqual((await t.ctx.reads.get(open.id)).status, 'active');
        t.clock.advance(30 * 24 * HOUR);
        await t.ctx.worker.tick();
        assert.strictEqual((await t.ctx.reads.get(open.id)).status, 'active', 'stale, but never assumed expired');
    });

    await check('moderators disable a deal: 410, out of feeds, sitemaps and Search; enable brings it back', async () => {
        const target = await t.ctx.store.db.prepare("SELECT * FROM deal_offers WHERE title = 'Drone Pro'").get();
        await t.get(`/d/${target.slug}`);
        const thread = [...t.community.threads.values()].find((x) => x.ref.id === target.id);
        assert.ok(thread, 'the page resolved its Community thread');
        const r = await t.get(`/mod/offers/${target.slug}/disable`, { as: t.mod, form: { reason: 'misleading' } });
        assert.strictEqual(r.status, 303);
        await new Promise((ok) => setTimeout(ok, 100));
        assert.strictEqual(thread.visibility, 'hidden', 'the disabled deal\'s discussion is hidden too');
        assert.strictEqual((await t.get(`/d/${target.slug}`)).status, 410);
        assert.strictEqual((await t.get(`/d/${target.slug}.json`)).status, 410);
        for (const id of [target.id, target.slug]) {
            const api = await t.get(`/api/v1/offers/${id}`);
            assert.strictEqual(api.status, 410, 'the API does not serve a removed deal either');
            assert.ok(!api.text.includes('Drone Pro'), 'no title, description or link of a removed deal');
        }
        assert.strictEqual((await t.get(`/api/v1/offers/${target.id}`, { as: t.mod })).status, 200, 'moderators still read it');
        assert.ok(!(await t.get('/feed.xml')).text.includes(target.slug));
        assert.ok((await t.events('deals.index_document.deleted')).some((e) => e.payload.id === target.id));
        const en = await t.get(`/mod/offers/${target.slug}/enable`, { as: t.mod, form: {} });
        assert.strictEqual(en.status, 303);
        assert.strictEqual((await t.get(`/d/${target.slug}`)).status, 200);
        await new Promise((ok) => setTimeout(ok, 100));
        assert.strictEqual(thread.visibility, 'public');
        const log = (await t.ctx.store.db.prepare('SELECT action FROM moderation_log WHERE offer_id = ? ORDER BY id').all(target.id)).map((x) => x.action);
        assert.deepStrictEqual(log, ['disable', 'enable']);
    });

    await check('feeds (RSS, Atom, JSON Feed) carry "as of" times and stable ids', async () => {
        const fresh = await t.submit(bob, { url: 'https://books.example/novel', title: 'Hardcover novel', price: '12.50', currency: 'GBP' });
        const rss = await t.get('/feed.xml');
        assert.match(rss.headers.get('content-type'), /rss\+xml/);
        assert.strictEqual(rss.headers.get('cache-control'), 'public, max-age=300');
        assert.ok(rss.headers.get('etag'), 'RSS has an ETag');
        assert.match(rss.text, new RegExp(`<guid isPermaLink="false">tag:openvibe\.deals,2026:offer/${fresh.id}</guid>`));
        assert.match(rss.text, /12.50 GBP as of 2026-/);
        const atom = await t.get('/feed.atom');
        assert.match(atom.text, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/);
        assert.strictEqual(atom.headers.get('cache-control'), 'public, max-age=300');
        assert.ok(atom.headers.get('etag'), 'Atom has an ETag');
        assert.match(atom.text, /<title>Hardcover novel<\/title>/);
        assert.match(atom.text, /<author><name>OpenVibe\.Deals<\/name><\/author>/);
        assert.doesNotMatch(atom.text, /<id>deals:/, 'Atom ids use the registered tag: URI scheme');
        const cached = await t.get('/feed.atom', { headers: { 'if-none-match': atom.headers.get('etag') } });
        assert.strictEqual(cached.status, 304, 'If-None-Match revalidates with 304');
        const legacy = await t.get('/atom.xml');
        assert.ok(legacy.text.includes('<feed xmlns="http://www.w3.org/2005/Atom"'));
        const jf = (await t.get('/feed.json')).json();
        assert.ok(jf.items.some((i) => i.id === `tag:openvibe.deals,2026:offer/${fresh.id}`));
        const llms = (await t.get('/llms.txt')).text;
        assert.ok(llms.includes('- [Feeds](https://openvibe.deals/feed.xml): RSS and Atom (https://openvibe.deals/feed.atom) for new deals'));
        for (const path of ['/', '/new']) {
            const page = (await t.get(path)).text;
            assert.ok(page.includes('<link rel="alternate" type="application/rss+xml" title="New deals" href="/feed.xml">'), `${path}: RSS head link`);
            assert.ok(page.includes('<link rel="alternate" type="application/atom+xml" title="New deals" href="/feed.atom">'), `${path}: Atom head link`);
        }
    });

    await check('the advertised MCP discovery card names only the Network server', async () => {
        const card = await t.get('/.well-known/mcp.json');
        assert.strictEqual(card.status, 200);
        assert.match(card.headers.get('content-type'), /^application\/json/);
        assert.deepStrictEqual(card.json().servers.map(({ name, url }) => [name, url]), [
            ['openvibe-network', 'https://openvibe.services/mcp'],
        ]);
        const alias = await t.get('/.well-known/mcp');
        assert.strictEqual(alias.status, 200);
        assert.deepStrictEqual(alias.json(), card.json());
        assert.strictEqual((await t.get('/mcp')).status, 404, 'discovery never enables a local protocol endpoint');
    });

    await check('robots.txt, llms.txt and the sitemap index; sitemaps list only indexable deals', async () => {
        const robots = await t.get('/robots.txt');
        assert.match(robots.text, /Sitemap: https:\/\/openvibe.deals\/sitemap.xml/);
        assert.match(robots.text, /Disallow: \/api\//);
        assert.match(robots.text, /as of/);
        const llms = await t.get('/llms.txt');
        assert.match(llms.text, /OpenVibe.Deals/);
        assert.match(llms.text, /never 0/);
        assert.match(llms.text, /\n## Optional\n/);
        assert.match(llms.text, /\(https:\/\/openvibe\.deals\/index\.md\)/);
        // Every URL the file lists must answer when it is fetched as a link: a language model that
        // follows one and gets a 404 or a timeout has learned nothing from it.
        for (const url of [...llms.text.matchAll(/\((https?:\/\/[^)]+)\)/g)].map((m) => m[1])) {
            if (!url.startsWith('https://openvibe.deals/')) continue;
            const u = new URL(url);
            assert.ok((await t.get(u.pathname + u.search)).status < 400, url + ' does not answer');
        }
        const idx = await t.get('/sitemap.xml');
        assert.match(idx.text, /<loc>https:\/\/openvibe\.deals\/sitemap-pages\.xml<\/loc>/);
        assert.match(idx.text, /<loc>https:\/\/openvibe\.deals\/sitemap-0\.xml<\/loc>/);
        const offers = await t.get('/sitemap-0.xml');
        const fresh = (await t.ctx.store.db.prepare("SELECT slug FROM deal_offers WHERE title = 'Hardcover novel'").get()).slug;
        assert.ok(offers.text.includes(fresh));
        assertSitemapLastmods(offers.text);
        const offerRow = await t.ctx.store.db.prepare('SELECT id, updated_at FROM deal_offers WHERE slug = ?').get(fresh);
        const observation = await t.ctx.store.db.prepare('SELECT MAX(observed_at) AS time FROM deal_price_observations WHERE offer_id = ?').get(offerRow.id);
        const expected = new Date(Math.max(offerRow.updated_at, observation.time || 0)).toISOString().slice(0, 10);
        assert.ok(offers.text.includes(`<lastmod>${expected}</lastmod>`));
        // An index entry carries its child's newest lastmod; an empty child has no honest date and none is invented.
        const catalogEntry = /<sitemap><loc>[^<]*\/sitemap-0\.xml<\/loc>(<lastmod>[^<]+<\/lastmod>)?<\/sitemap>/.exec(idx.text);
        assert.ok(catalogEntry, idx.text);
        if (!offers.text.includes('<url>')) assert.ok(!catalogEntry[1], 'no lastmod for an empty map');
        else assert.ok(catalogEntry[1], 'the child\'s newest lastmod');
        assertSitemapLastmods(idx.text, 'sitemap');
        assert.strictEqual((await t.get('/sitemap-1.xml')).status, 404, 'a chunk number that does not exist');
        assert.ok(!offers.text.includes(timed.slug), 'expired');
        assert.ok(!offers.text.includes(deal.slug), 'expired');
    });

    await check('llms-full.txt lists the glossary and only indexable deal summaries, within maxBytes', async () => {
        const full = await t.get('/llms-full.txt');
        assert.strictEqual(full.status, 200);
        assert.match(full.headers.get('content-type'), /text\/plain/);
        assert.ok(Buffer.byteLength(full.text) <= 512 * 1024, 'stays within maxBytes (512 KiB)');
        assert.match(full.headers.get('cache-control'), /max-age=3600/);
        assert.match(full.text, /^# OpenVibe\.Deals/);
        const urls = [...full.text.matchAll(/^URL: (\S+)$/gm)].map((m) => m[1]);
        const glossary = 'https://openvibe.deals/glossary';
        assert.equal(urls.filter((u) => u === glossary).length, 1, 'lists the glossary once');
        assert.match((await t.get('/sitemap-pages.xml')).text, /<loc>https:\/\/openvibe\.deals\/glossary<\/loc>/);
        const dealUrls = urls.filter((u) => u !== glossary);
        assert.ok(dealUrls.length >= 1, 'lists an indexable deal');
        // Non-glossary URLs still have to pass the indexable-deal sitemap gate.
        const locs = new Set([...(await t.get('/sitemap-0.xml')).text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]));
        assert.ok(!locs.has(glossary), 'glossary is a page, not a deal');
        for (const u of dealUrls) assert.ok(locs.has(u), `only indexable deals: ${u}`);
        assert.ok(!urls.some((u) => u.endsWith(`/d/${timed.slug}`)), 'an expired deal stays out');
        assert.ok(!urls.some((u) => u.endsWith(`/d/${deal.slug}`)), 'an expired deal stays out');
    });

    await check('/ carries the AI summary head (ai-summary meta and WebPage JSON-LD)', async () => {
        const home = await t.get('/');
        assert.match(home.text, /<meta name="ai-summary" content="[^"]+">/);
        const ld = jsonLd(home.text);
        assert.ok(ld.some((x) => x['@type'] === 'WebPage' && x.description && x.url === 'https://openvibe.deals/'), 'WebPage JSON-LD names the home URL and summary');
    });

    await check('the front page: one h1, a search, its sections and questions (FAQPage JSON-LD); the hot list lives at /hot', async () => {
        const home = await t.get('/');
        assert.strictEqual((home.text.match(/<h1[\s>]/g) || []).length, 1, 'one h1');
        assert.ok(home.text.includes('action="/search"') && home.text.includes('id="hm-new"') && home.text.includes('id="hm-faq"'));
        const ld = jsonLd(home.text);
        for (const type of ['WebSite', 'FAQPage', 'ItemList']) assert.ok(ld.some((x) => x['@type'] === type), type);
        const faq = ld.find((x) => x['@type'] === 'FAQPage');
        for (const q of faq.mainEntity) assert.ok(home.text.includes(`<summary>${q.name.replace(/"/g, '&quot;').replace(/'/g, '&#39;')}</summary>`), `the question is on the page: ${q.name}`);
        assert.doesNotMatch(home.text, /coming soon/i);
        const old = await t.get('/?page=2');
        assert.deepStrictEqual([old.status, old.headers.get('location')], [301, '/hot?page=2']);
        for (const p of ['/hot', '/ending', '/picks', '/c']) assert.strictEqual((await t.get(p)).status, 200, p);
        assert.ok((await t.get('/sitemap.xml')).text.includes('<loc>https://openvibe.deals/sitemap-pages.xml</loc>'));
        assert.ok((await t.get('/sitemap-pages.xml')).text.includes('<loc>https://openvibe.deals/</loc>'));
    });

    await check('operations: health, readiness, release.json, metrics (loopback), legal pages', async () => {
        assert.strictEqual((await t.get('/api/health')).json().service, 'openvibe-deals');
        const ready = await t.get('/api/ready');
        assert.strictEqual(ready.status, 200);
        const rj = ready.json();
        assert.strictEqual(rj.checks.db.status, 'ok');
        assert.ok(rj.checks.events_relay, 'relay state reported');
        const rel = await t.get('/release.json');
        assert.strictEqual(rel.status, 200);
        assert.strictEqual(rel.json().service, 'deals');
        assert.deepStrictEqual(require('openvibe-contracts').validate('registry.release-manifest@1', rel.json()).errors, []);
        assert.strictEqual(rel.json().metrics_url, '/release-metrics');
        const m = await t.get('/metrics');
        assert.strictEqual(m.status, 200);
        assert.match(m.text, /http_requests_total|openvibe_/);
        assert.strictEqual((await t.get('/terms')).status, 200);
        assert.strictEqual((await t.get('/nope/nope')).status, 404);
    });

    await t.close();
    done();
})();
