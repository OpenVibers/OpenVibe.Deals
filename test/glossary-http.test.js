'use strict';
/**
 * /glossary over real HTTP (review round on #541): the served page — HTML and JSON-LD alike —
 * carries only approved-origin, non-profile terms, and its DefinedTermSet arrives inside the
 * one-graph wrapper with the Schema.org @context and hasDefinedTerm links. The mock network
 * (test/helpers/mocks.js) serves the registry fixture; test/glossary-terms.test.js pins the
 * border rules themselves.
 *   node test/glossary-http.test.js
 */
const assert = require('assert');
const { boot } = require('./helpers/boot');
const markdown = { accept: 'text/markdown' };
const cases = [
    ['/glossary', {}, false],
    ['/glossary', { accept: 'text/html;q=1, text/markdown;q=0.2' }, false],
    ['/glossary', { accept: 'text/markdown;q=0, */*;q=0.4' }, false],
    ['/glossary.md', { accept: 'text/html' }, true],
    ['/glossary?format=markdown', { accept: 'text/html' }, true],
    ['/glossary', markdown, true],
    ['/glossary', { accept: 'text/html;q=0.4, text/markdown;q=0.8' }, true],
];
const hasVary = (headers) => {
    const vary = (headers.get('vary') || '').toLowerCase().split(/,\s*/);
    for (const name of ['accept', 'cookie', 'authorization']) assert.ok(vary.includes(name), `missing Vary: ${name}`);
};
// The canonical redirect must keep query-format overrides and apply before either router.
async function getGlossary(t, url, options, trailingSlash) {
    if (trailingSlash) {
        const alias = url.replace(/^(\/glossary(?:\.md)?)/, '$1/');
        const redirect = await t.get(alias, options);
        assert.equal(redirect.status, 308, `${options.method || 'GET'} ${alias}`);
        assert.equal(redirect.headers.get('location'), url, alias);
        hasVary(redirect.headers);
        if (options.method === 'HEAD') assert.equal(redirect.text, '', alias);
    }
    return t.get(url, options);
}
const excluded = ['tool.example', 'openvibe.pharmacy', '/api/v1/profiles/bob', 'https://openvibe.network/u/ada',
    '/api/streams/channel/exampleviewer', '/api/streams/channel/by-subject/', 'Sample username profile', 'Sample subject profile'];


(async () => {
    const t = await boot();
    try {
        const res = await t.get('/glossary');
        assert.strictEqual(res.status, 200, `glossary serves (${res.status})`);

        // HTML: approved origins in, everything else out.
        for (const kept of ['https://live.openvibe.network/', 'https://open.shoes/guide', 'https://openre.stream/']) {
            assert.ok(res.text.includes(`href="${kept}"`), `HTML links ${kept}`);
        }
        for (const dropped of excluded) {
            assert.ok(!res.text.includes(dropped), `HTML+JSON-LD never publish ${dropped}`);
        }

        // JSON-LD: exactly one script, @context on the graph, terms under hasDefinedTerm.
        const scripts = [...res.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
        assert.strictEqual(scripts.length, 1, 'one JSON-LD script');
        const doc = scripts[0];
        assert.strictEqual(doc['@context'], 'https://schema.org', 'served graph carries the Schema.org context (real HTTP response)');
        // openvibe-shared 4.562.0: OpenVibe's Organization and the site's WebSite join the one graph, after the set.
        assert.deepStrictEqual(doc['@graph'].map((n) => n['@type']), ['DefinedTermSet', 'Organization', 'WebSite']);
        assert.strictEqual(doc['@graph'][1]['@id'], 'https://openvibe.network/#org');
        assert.deepStrictEqual([doc['@graph'][2]['@id'], doc['@graph'][2].name, doc['@graph'][2].publisher['@id']], ['https://openvibe.deals/#site', 'OpenVibe.Deals', 'https://openvibe.network/#org']);
        const set = doc['@graph'][0];
        assert.strictEqual(set['@type'], 'DefinedTermSet');
        assert.strictEqual(set.hasPart, undefined, 'hasPart is not the DefinedTermSet relation');
        const names = (set.hasDefinedTerm || []).map((d) => d.name);
        assert.deepStrictEqual(names.sort(), ['Open Shoes', 'OpenRe Stream', 'OpenVibe.Live'], `only approved terms are DefinedTerms (${names.join(',')})`);
        for (const d of set.hasDefinedTerm) assert.strictEqual(d['@type'], 'DefinedTerm');

        assert.match(res.headers.get('link'), /<https:\/\/openvibe.deals\/glossary\.md>; rel="alternate"; type="text\/markdown"/);
        assert.match(res.text, /<link rel="alternate" type="text\/markdown" href="https:\/\/openvibe.deals\/glossary\.md">/);
        assert.match(res.headers.get('cache-control'), /public, max-age=60/);
        for (const trailingSlash of [false, true]) for (const [url, headers, isMd] of cases) {
            const get = await getGlossary(t, url, { headers }, trailingSlash);
            const head = await getGlossary(t, url, { headers, method: 'HEAD' }, trailingSlash);
            assert.equal(get.status, 200, url);
            assert.equal(head.status, get.status, url);
            assert.equal(head.text, '', url);
            for (const ans of [get, head]) hasVary(ans.headers);
            for (const k of ['content-type', 'cache-control', 'link']) assert.equal(head.headers.get(k), get.headers.get(k), `${url} ${k}`);
            assert.match(get.headers.get('content-type'), isMd ? /^text\/markdown/ : /^text\/html/);
            if (isMd) {
                assert.match(get.headers.get('link'), /<https:\/\/openvibe.deals\/glossary>; rel="canonical"/);
                assert.match(get.text, /# Glossary/);
                for (const kept of ['https://live.openvibe.network/', 'https://open.shoes/guide', 'https://openre.stream/']) assert.ok(get.text.includes(kept));
                for (const dropped of excluded) assert.ok(!get.text.includes(dropped), `Markdown never publishes ${dropped}`);
            }
        }
        const reader = t.network.addUser('glossaryreader');
        for (const trailingSlash of [false, true]) for (const as of [reader, t.network.userToken(reader)]) {
            const member = await getGlossary(t, '/glossary', { as, headers: cases[1][1] }, trailingSlash);
            assert.equal(member.status, 200);
            assert.match(member.headers.get('content-type'), /^text\/html/);
            assert.match(member.headers.get('cache-control'), /private, no-store/);
            assert.ok(member.text.includes('Watches'), 'preferred authenticated HTML retains signed-in UI');
            hasVary(member.headers);
        }

        for (const path of ['/llms.txt', '/llms-full.txt', '/sitemap-pages.xml']) {
            const catalog = await t.get(path);
            assert.equal(catalog.status, 200, path);
            assert.match(catalog.text, /https:\/\/openvibe.deals\/glossary(?:\.md)?(?:[^a-z0-9/]|$)/, path);
            for (const dropped of excluded) assert.ok(!catalog.text.includes(dropped));
        }
        assert.match((await t.get('/sitemap.xml')).text, /<loc>https:\/\/openvibe.deals\/sitemap-pages.xml<\/loc>/);
        assert.deepEqual((await t.get('/sitemap-pages.xml')).text.match(/<loc>https:\/\/openvibe.deals\/glossary<\/loc>/g)?.length, 1);
        // Warm last-good snapshot is shared across representations. Restart clears that snapshot,
        // so the same loopback outage then proves cold 503 instead of an absent twin.
        t.network.setTermsDown(true);
        for (const trailingSlash of [false, true]) for (const [url, headers, isMd] of cases) {
            for (const method of ['GET', 'HEAD']) {
                const result = await getGlossary(t, url, { headers, method }, trailingSlash);
                assert.equal(result.status, 200, `warm fallback: ${method} ${url}`);
                assert.match(result.headers.get('content-type'), isMd ? /^text\/markdown/ : /^text\/html/);
                hasVary(result.headers);
            }
        }
        await t.restart();
        for (const trailingSlash of [false, true]) for (const [url, headers, isMd] of cases) {
            for (const method of ['GET', 'HEAD']) {
                const result = await getGlossary(t, url, { headers, method }, trailingSlash);
                assert.equal(result.status, 503, `${method} ${url}`);
                assert.match(result.headers.get('content-type'), isMd ? /^text\/markdown/ : /^text\/html/);
                assert.match(result.headers.get('cache-control'), /private, no-store/);
                assert.match(result.headers.get('x-robots-tag'), /noindex/);
                assert.equal(result.headers.get('retry-after'), '30');
                hasVary(result.headers);
                if (method === 'HEAD') assert.equal(result.text, '');
                else assert.match(result.text, /Please try again/);
            }
        }
        t.network.setTermsDown(false);
        for (const trailingSlash of [false, true]) for (const [url, headers, isMd] of cases) {
            for (const method of ['GET', 'HEAD']) {
                const result = await getGlossary(t, url, { headers, method }, trailingSlash);
                assert.equal(result.status, 200, `recovered: ${method} ${url}`);
                assert.match(result.headers.get('content-type'), isMd ? /^text\/markdown/ : /^text\/html/);
                hasVary(result.headers);
            }
        }
        console.log('glossary-http: profile isolation in HTML/JSON-LD/Markdown, discovery catalogs, response Vary partition, cold/warm/recovered GET and HEAD passed');
    } finally {
        await t.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
