'use strict';
/**
 * /glossary body + structured data (plan-link-graph-1218 piece 7): every term the network
 * registry links to, grouped by kind, each linking to its best page — a site, a docs section, a
 * tool or a wiki article, never a person. Pure builders (no fetch, no store), so the grouping,
 * escaping and JSON-LD shape are unit-testable without a boot; server/http/pages.js owns the route.
 */
const showcase = require('openvibe-shared/showcase');

const esc = showcase.esc;

// The glossary's kind order (plan-link-graph-1218 piece 2): sites first, then the things said
// about them; any other kind follows alphabetically so a new registry kind still renders.
const GLOSSARY_KINDS = [['site', 'Sites'], ['concept', 'Concepts'], ['product', 'Products'], ['service', 'Services'], ['feature', 'Features']];

/** The glossary section body (without the page frame): heading, counts, kind nav, grouped terms. */
function glossaryBody({ terms = [], version = '' } = {}) {
    const byKind = new Map();
    for (const term of terms) {
        if (!byKind.has(term.kind)) byKind.set(term.kind, []);
        byKind.get(term.kind).push(term);
    }
    for (const list of byKind.values()) list.sort((a, b) => a.label.localeCompare(b.label));
    const ordered = [...GLOSSARY_KINDS.filter(([k]) => byKind.has(k)),
        ...[...byKind.keys()].filter((k) => !GLOSSARY_KINDS.some(([g]) => g === k)).sort().map((k) => [k, k])];
    if (!ordered.length) {
        return `<h1>Glossary</h1><p>Nothing is in the network glossary yet. When the term registry has entries, they will be listed here.</p>`;
    }
    const row = (t) => `<dt><a href="${esc(t.url)}">${esc(t.label)}</a></dt>`
        + (t.summary ? `<dd>${esc(t.summary)}${t.site ? ` <span class="muted">(${esc(t.site)})</span>` : ''}</dd>` : (t.site ? `<dd class="muted">${esc(t.site)}</dd>` : ''))
        + (t.aliases && t.aliases.length ? `<dd class="muted">Also called: ${esc(t.aliases.join(', '))}</dd>` : '');
    return `<h1>Glossary</h1>
<p class="muted">${terms.length} term${terms.length === 1 ? '' : 's'} OpenVibe links to, from the network registry${version ? ` (version ${esc(version)})` : ''}. Each one links to the best page for it: a site, a docs section, a tool or a wiki article.</p>
<nav aria-label="Glossary sections"><ul>${ordered.map(([k, label]) => `<li><a href="#glossary-${esc(k)}">${esc(label)} (${byKind.get(k).length})</a></li>`).join('')}</ul></nav>
${ordered.map(([k, label]) => `<section><h2 id="glossary-${esc(k)}">${esc(label)}</h2><dl>${byKind.get(k).map(row).join('')}</dl></section>`).join('\n')}`;
}

/** DefinedTermSet JSON-LD node for the page graph (pages.js wraps it with oneGraph). */
function glossaryJsonLd({ terms = [], version = '', url = '' } = {}) {
    return {
        '@type': 'DefinedTermSet',
        name: 'OpenVibe glossary',
        url,
        ...(version ? { version } : {}),
        hasDefinedTerm: terms.map((t) => ({
            '@type': 'DefinedTerm',
            name: t.label,
            url: t.url,
            ...(t.summary ? { description: t.summary } : {}),
            ...(t.aliases && t.aliases.length ? { alternateName: t.aliases } : {}),
        })),
    };
}

module.exports = { glossaryBody, glossaryJsonLd, GLOSSARY_KINDS };
