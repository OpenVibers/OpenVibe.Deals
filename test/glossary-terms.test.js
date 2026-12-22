'use strict';
/**
 * /glossary (plan-link-graph-1218 piece 7): Deals renders the network term registry as an
 * indexable page. The client enforces the plan's border rules (approved OpenVibe hosts only,
 * never people or member-profile routes), caches per registry version with stale-on-failure, and propagates a cold failure so
 * the route answers 503 instead of inventing terms. The body builder groups by kind and escapes.
 */
const assert = require('assert');
const { createTermsClient, cleanTerm } = require('../server/clients/terms');
const { glossaryBody, glossaryJsonLd } = require('../server/render/glossary');

(async () => {
    // cleanTerm border rules.
    assert.strictEqual(cleanTerm({ label: ' Live ', url: 'http://live.example/x' }), null, 'non-https targets dropped');
    assert.strictEqual(cleanTerm({ label: 'Tailscale Funnel', url: 'https://tailscale.com/funnel', kind: 'tool' }), null, 'external https tool destinations dropped (approved OpenVibe hosts only)');
    assert.strictEqual(cleanTerm({ label: 'Mirror', url: 'https://notopenvibe.network.evil.example/', kind: 'concept' }), null, 'look-alike hosts dropped');
    assert.strictEqual(cleanTerm({ label: 'Ada', url: 'https://openvibe.network/u/ada', kind: 'person' }), null, 'people are never terms');
    assert.strictEqual(cleanTerm({ label: 'Ada', url: 'https://openvibe.network/u/ada', kind: 'concept' }), null, 'profile routes dropped regardless of kind');
    assert.strictEqual(cleanTerm({ label: 'Ada Lovelace', url: 'https://openvibe.network/members/ada', kind: 'concept' }), null, 'member routes dropped regardless of kind');
    assert.strictEqual(cleanTerm({ label: 'Ada', url: 'https://live.openvibe.network/@ada', kind: 'site' }), null, '@handle routes dropped regardless of kind');
    assert.strictEqual(cleanTerm({ label: 'Bob', url: 'https://openvibe.network/api/v1/profiles/bob', kind: 'concept' }), null, 'API profile destinations dropped regardless of kind');
    for (const origin of ['https://openvibe.live', 'https://live.openvibe.network']) {
        for (const suffix of ['exampleviewer', 'by-subject/usr_01J00000000000000000000000']) {
            for (const kind of ['site', 'concept', 'feature', 'person', undefined]) {
                assert.strictEqual(cleanTerm({ label: 'Example profile', url: `${origin}/api/streams/channel/${suffix}`, kind }), null,
                    `a Live channel profile is not a term (${suffix}, ${kind})`);
            }
        }
        assert.ok(cleanTerm({ label: 'Streaming help', url: `${origin}/help`, kind: 'feature' }), 'ordinary Live page retained');
    }
    assert.strictEqual(cleanTerm({ label: 'OpenVibe Pharmacy', url: 'https://openvibe.pharmacy/', kind: 'concept' }), null, 'unapproved openvibe.* origins dropped (anyone can register one)');
    assert.strictEqual(cleanTerm({ label: 'Tenant', url: 'https://someone.openvibe.host/', kind: 'site' }), null, 'user-content zone subdomains are people\'s own content, not approved origins');
    assert.strictEqual(cleanTerm({ label: 'Share', url: 'https://abc--xyz.openvibe.link/', kind: 'feature' }), null, 'tenant share hosts dropped');
    assert.ok(cleanTerm({ label: 'Open Shoes', url: 'https://open.shoes/guide', kind: 'concept' }), 'approved non-openvibe origin open.shoes kept');
    assert.ok(cleanTerm({ label: 'OpenRe Stream', url: 'https://openre.stream/', kind: 'service' }), 'approved openre.stream kept');
    assert.ok(cleanTerm({ label: 'OpenVibe Video', url: 'https://openvibe.video/watch/1', kind: 'site' }), 'manifest-listed origin kept');
    assert.strictEqual(cleanTerm({ label: '  ', url: 'https://openvibe.network/' }), null, 'labelless dropped');
    assert.strictEqual(cleanTerm(null), null);
    assert.deepStrictEqual(
        cleanTerm({ id: 't1', label: 'OpenVibe.Live', url: 'https://live.openvibe.network/', summary: ' Streams ', site: 'live', kind: 'site', aliases: [' Live ', '', 7] }),
        { id: 't1', label: 'OpenVibe.Live', url: 'https://live.openvibe.network/', summary: 'Streams', site: 'live', kind: 'site', aliases: ['Live'] },
        'valid term cleaned');
    assert.strictEqual(cleanTerm({ label: 'X', url: 'https://wiki.openvibe.network/x' }).kind, 'concept', 'kind defaults to concept');

    // Client: fetch, clean, cache within TTL, serve stale on failed refresh, throw cold.
    let now = 1000000;
    let calls = 0;
    let fail = false;
    const fetchImpl = async (url) => {
        calls++;
        assert.strictEqual(url, 'https://openvibe.network/api/v1/terms');
        if (fail) return { ok: false, status: 503, json: async () => ({}) };
        return {
            ok: true, status: 200,
            json: async () => ({
                version: 'v42',
                terms: [
                    { label: 'OpenVibe.Live', url: 'https://live.openvibe.network/', kind: 'site', site: 'live', summary: 'Watch live streams.' },
                    { label: 'OpenVibe Connect', url: 'https://connect.openvibe.link/', kind: 'feature', site: 'connect', summary: 'Share one port.' },
                    { label: 'Ada', url: 'https://openvibe.network/u/ada', kind: 'person' },
                    { label: 'Ada Lovelace', url: 'https://openvibe.network/members/ada', kind: 'concept' },
                    { label: 'Some External Tool', url: 'https://tool.example/app', kind: 'tool' },
                    { label: 'Mirror', url: 'http://insecure.example/' },
                ],
            }),
        };
    };
    const client = createTermsClient({ networkUrl: 'https://openvibe.network', fetchImpl, ttlMs: 60000, timeoutMs: 1000, now: () => now });
    const first = await client.list();
    assert.strictEqual(first.version, 'v42');
    assert.deepStrictEqual(first.terms.map((t) => t.label), ['OpenVibe.Live', 'OpenVibe Connect'], 'only approved-host, non-profile terms survive');
    const second = await client.list();
    assert.strictEqual(calls, 1, 'fresh cache serves without a fetch');
    assert.strictEqual(second, first);
    now += 61000;
    fail = true;
    const stale = await client.list();
    assert.strictEqual(calls, 2, 'expired cache refetches');
    assert.strictEqual(stale.version, 'v42', 'failed refresh serves the last good entry');

    const cold = createTermsClient({ networkUrl: 'https://openvibe.network', fetchImpl: async () => { throw new Error('down'); }, timeoutMs: 1000 });
    await assert.rejects(() => cold.list(), /down/, 'cold failure propagates (route answers 503)');

    // Body: grouping, kind order, counts, escaping, empty state.
    assert.match(glossaryBody({ terms: [] }), /Nothing is in the network glossary yet/);
    const body = glossaryBody({
        version: 'v42',
        terms: [
            { label: 'Zeta <b>', url: 'https://z.example/?a=1&b=2', kind: 'feature', summary: 'x & y', site: '', aliases: [] },
            { label: 'OpenVibe.Live', url: 'https://live.openvibe.network/', kind: 'site', site: 'live', summary: 'Watch.', aliases: ['Live'] },
            { label: 'Alpha', url: 'https://a.example/', kind: 'widget', summary: '', site: '', aliases: [] },
        ],
    });
    assert.ok(body.indexOf('Sites (1)') < body.indexOf('Features (1)') && body.indexOf('Features (1)') < body.indexOf('widget (1)'), 'known kinds first in plan order, then alphabetical');
    assert.ok(body.includes('href="https://z.example/?a=1&amp;b=2"'), 'URLs escaped');
    assert.ok(body.includes('Zeta &lt;b&gt;'), 'labels escaped');
    assert.ok(body.includes('x &amp; y'), 'summaries escaped');
    assert.ok(body.includes('Also called: Live'), 'aliases listed');
    assert.ok(body.includes('3 terms'), 'count line');

    // JSON-LD: DefinedTermSet with DefinedTerm parts.
    const ld = glossaryJsonLd({ terms: first.terms, version: 'v42', url: 'https://deals.openvibe.network/glossary' });
    assert.strictEqual(ld['@type'], 'DefinedTermSet');
    assert.strictEqual(ld.version, 'v42');
    assert.deepStrictEqual(ld.hasDefinedTerm, [
        { '@type': 'DefinedTerm', name: 'OpenVibe.Live', url: 'https://live.openvibe.network/', description: 'Watch live streams.' },
        { '@type': 'DefinedTerm', name: 'OpenVibe Connect', url: 'https://connect.openvibe.link/', description: 'Share one port.' },
    ], 'DefinedTermSet links its terms with hasDefinedTerm (Schema.org), not hasPart');

    // Rendered output: pages.js wraps the node with layout.oneGraph so the served script carries
    // the Schema.org @context once, over the DefinedTermSet in @graph (review round on #541).
    const { oneGraph } = require('../server/render/layout');
    const rendered = oneGraph([ld]);
    assert.strictEqual(rendered.length, 1);
    assert.strictEqual(rendered[0]['@context'], 'https://schema.org', 'served DefinedTermSet carries the Schema.org context');
    assert.strictEqual(rendered[0]['@graph'][0]['@type'], 'DefinedTermSet');
    assert.strictEqual(rendered[0]['@graph'][0]['@context'], undefined, 'context lives on the graph, not each node');

    console.log('glossary-terms: registry border rules (https only, never people), cache/stale/cold behaviour, grouped+escaped body, DefinedTermSet JSON-LD: passed');
})().catch((e) => { console.error(e); process.exit(1); });
