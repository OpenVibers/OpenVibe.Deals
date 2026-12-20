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

(async () => {
    const t = await boot();
    try {
        const res = await t.get('/glossary');
        assert.strictEqual(res.status, 200, `glossary serves (${res.status})`);

        // HTML: approved origins in, everything else out.
        for (const kept of ['https://live.openvibe.network/', 'https://open.shoes/guide', 'https://openre.stream/']) {
            assert.ok(res.text.includes(`href="${kept}"`), `HTML links ${kept}`);
        }
        for (const dropped of ['tool.example', 'openvibe.pharmacy', '/api/v1/profiles/bob', 'https://openvibe.network/u/ada']) {
            assert.ok(!res.text.includes(dropped), `HTML+JSON-LD never publish ${dropped}`);
        }

        // JSON-LD: exactly one script, @context on the graph, terms under hasDefinedTerm.
        const scripts = [...res.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
        assert.strictEqual(scripts.length, 1, 'one JSON-LD script');
        const doc = scripts[0];
        assert.strictEqual(doc['@context'], 'https://schema.org', 'served graph carries the Schema.org context (real HTTP response)');
        assert.strictEqual(doc['@graph'].length, 1);
        const set = doc['@graph'][0];
        assert.strictEqual(set['@type'], 'DefinedTermSet');
        assert.strictEqual(set.hasPart, undefined, 'hasPart is not the DefinedTermSet relation');
        const names = (set.hasDefinedTerm || []).map((d) => d.name);
        assert.deepStrictEqual(names.sort(), ['Open Shoes', 'OpenRe Stream', 'OpenVibe.Live'], `only approved terms are DefinedTerms (${names.join(',')})`);
        for (const d of set.hasDefinedTerm) assert.strictEqual(d['@type'], 'DefinedTerm');

        console.log('glossary-http: real /glossary response carries approved-only terms in HTML + JSON-LD, @context graph, hasDefinedTerm: passed');
    } finally {
        await t.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
