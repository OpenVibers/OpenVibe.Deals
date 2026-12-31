'use strict';

/**
 * Fill in a deal from a link or a photo (plan-find-1221 step 6). OpenVibe Find (OpenVibe.AI POST /v1/find, called through
 * openvibe-sdk's exchange.find) reads what was pasted twice at once: with the `deal` profile (price, store, end, code)
 * and the `product` profile (brand, model, barcode). Every filled field keeps its status (`confirmed` or `reported`)
 * and the pages that say it, and every other value the pages give, so the submit form can show where each came from.
 * The product is matched to one Deals already has, read only: a lookup never adds an alias. A shoe links its
 * OpenVibe.Shoes page.
 *
 * Nothing is stored and nothing is posted: the person checks every field and posts the form themselves. One person's
 * identical fills in flight share one call (a double click is charged once); two people never share a call or an
 * answer, and nothing is cached. A Find that fails, times out or answers something unreadable is an error, never
 * "nothing found". Each call carries a dollar limit (DEALS_FIND_MAX_USD), and a fill everyone who asked for it has
 * left is stopped: Find charges what ran, so a read nobody waits for is not paid to the end.
 */
const { ApiError, normalizeUrl, pictureUrl } = require('./values');

const SHOE_KINDS = new Set(['shoe', 'shoes', 'sneaker', 'sneakers', 'boot', 'boots', 'shoe_release']);
// What one field shows at most: its pages, the other values pages give, and the notes. A longer answer is cut here,
// so a huge one can neither hold the process for seconds nor overflow the stack.
const MAX_PAGES = 10;
const MAX_OTHERS = 10;
const MAX_GAPS = 6;

const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const readable = (a) => isObj(a) && Array.isArray(a.things) && Array.isArray(a.sources) && Array.isArray(a.gaps);
const firstThing = (a) => (a && a.things.find((t) => isObj(t) && typeof t.name === 'string' && t.name.trim())) || null;
const factOf = (thing, field) => (thing && Array.isArray(thing.facts) && thing.facts.find((f) => isObj(f) && f.field === field)) || null;
const words = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** A money value as the form's two fields, or null: an amount with no currency is not a price Deals can show. */
function moneyOf(v) {
    if (!isObj(v) || typeof v.amount !== 'number' || !Number.isFinite(v.amount) || v.amount < 0 || v.amount >= 1e9) return null;
    if (typeof v.currency !== 'string' || !/^[A-Z]{3}$/.test(v.currency)) return null;
    // More decimals than a price form holds is not rounded into a different price: it is left for the person.
    if (Number(v.amount.toFixed(4)) !== v.amount) return null;
    return { price: String(v.amount), currency: v.currency };
}

/** An end time the form can hold (UTC, minutes): only a stated time with its zone. A bare date has no hour to fill. */
function endOf(v) {
    if (typeof v !== 'string' || !/T\d\d:\d\d.*(Z|[+-]\d\d:?\d\d)$/.test(v)) return null;
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16) : null;
}

function valueText(v) {
    const m = moneyOf(v);
    if (m) return `${m.currency} ${m.price}`;
    return typeof v === 'number' && Number.isFinite(v) ? String(v) : words(v, 200);
}

function createDealFill({ config, catalog, publication, find = null, timeoutMs = 30000 }) {
    const inflight = new Map();
    const maxCostUsd = config.find && config.find.maxCostUsd > 0 ? config.find.maxCostUsd : 0.05;
    const shoesBase = String(config.shoesUrl || 'https://open.shoes').replace(/\/+$/, '');
    // A mistyped OV_SHOES_URL drops the OpenVibe.Shoes link; it never stops Deals from starting.
    let shoesHost = null;
    try { const u = new URL(shoesBase); if (u.protocol === 'https:' || u.protocol === 'http:') shoesHost = u.host; } catch { shoesHost = null; }

    const enabled = () => Boolean(config.find && config.find.enabled && typeof find === 'function');

    /** The request as Find takes it; → { url, image, q }. */
    function request(body = {}) {
        const url = body.url ? normalizeUrl(body.url) : null;
        const photo = body.image_url ? pictureUrl(body.image_url) : null;
        if (body.url && !url) throw new ApiError(422, 'request.invalid', 'Paste a link that starts with https://');
        if (body.image_url && !photo) throw new ApiError(422, 'request.invalid', 'A photo link starts with https://');
        // Only the browser's bounded multipart reader supplies image_data_url; the JSON API still accepts links only.
        const photoData = typeof body.image_data_url === 'string' ? body.image_data_url : null;
        if (photo && photoData) throw new ApiError(422, 'request.invalid', 'Choose a device photo or a photo link, not both.');
        if (!url && !photo && !photoData) throw new ApiError(422, 'request.invalid', 'Paste a link to the deal or choose a photo of it');
        return { url, image: photoData ? { data_url: photoData } : photo ? { url: photo } : null, q: words(body.q, 200) || null };
    }

    /** One Find call, ended at the timeout or when `stop` aborts. A failure, a timeout, a stop or an unreadable answer → { error }. */
    async function ask(profile, input, stop) {
        const ac = new AbortController();
        let timer;
        let onStop;
        const late = new Promise((resolve) => { timer = setTimeout(() => { ac.abort(); resolve({ error: 'timeout' }); }, timeoutMs); });
        const stopped = new Promise((resolve) => { onStop = () => { ac.abort(); resolve({ error: 'stopped' }); }; stop.addEventListener('abort', onStop, { once: true }); });
        const call = Promise.resolve()
            .then(() => (ac.signal.aborted ? Promise.reject(new Error('stopped')) : find({ profile, ...(input.url ? { url: input.url } : {}), ...(input.image ? { image: input.image } : {}), ...(input.q ? { q: input.q } : {}), private: true, purpose: 'Fill in a deal on OpenVibe.Deals', max_cost_usd: maxCostUsd }, { signal: ac.signal })))
            .then((answer) => (readable(answer) ? { answer } : { error: 'unreadable' }), () => ({ error: 'failed' }));
        try { return await Promise.race([call, late, stopped]); } finally { clearTimeout(timer); stop.removeEventListener('abort', onStop); }
    }

    /** A fact as a form field: its text, status, pages and the values other pages give. */
    function field(answer, fact, value) {
        const pages = (nums) => (Array.isArray(nums) ? nums : []).slice(0, MAX_PAGES)
            .map((n) => answer.sources.find((s) => isObj(s) && s.n === n))
            .filter((s) => s && normalizeUrl(s.url))
            .map((s) => ({ url: normalizeUrl(s.url), title: words(s.title, 120) || new URL(s.url).host }));
        return {
            value,
            status: fact.status === 'confirmed' ? 'confirmed' : 'reported',
            sources: pages(fact.sources),
            others: (Array.isArray(fact.others) ? fact.others : []).slice(0, MAX_OTHERS).filter(isObj).map((o) => ({ value: valueText(o.value), sources: pages(o.sources) })).filter((o) => o.value),
        };
    }

    function shoesLink(things) {
        if (!shoesHost) return null;
        for (const t of things) {
            for (const m of Array.isArray(t.matches) ? t.matches : []) {
                const u = isObj(m) ? normalizeUrl(m.url) : null;
                if (u && new URL(u).host === shoesHost) return u;
            }
        }
        const shoe = things.find((t) => SHOE_KINDS.has(String(t.kind || '').toLowerCase()));
        return shoe ? `${shoesBase}/shoes?q=${encodeURIComponent(words(shoe.name, 80))}` : null;
    }

    async function build(input, stop) {
        const [deal, product] = await Promise.all([ask('deal', input, stop), ask('product', input, stop)]);
        if (stop.aborted) throw new ApiError(503, 'find.stopped', 'Stopped: the page was left before the link was read.');
        const d = deal.answer ? firstThing(deal.answer) : null;
        const p = product.answer ? firstThing(product.answer) : null;
        // Nothing named while one of the two reads failed is a failure, not "nothing found": the read that failed
        // may well have named it.
        const failed = deal.error || product.error;
        if (failed && !d && !p) throw new ApiError(502, 'find.unavailable', failed === 'timeout' ? 'Reading that took too long. Fill in the form yourself, or try again.' : 'That could not be read just now. Fill in the form yourself, or try again.');
        const fields = {};
        const gaps = [];
        const notes = (answer) => answer.gaps.slice(0, MAX_GAPS);
        if (d) {
            const put = (name, fact, value) => { if (fact && value) fields[name] = field(deal.answer, fact, value); };
            const page = factOf(d, 'page');
            if (!input.url) put('url', page, page && normalizeUrl(page.value));
            const title = factOf(d, 'product');
            put('title', title || { status: 'reported', sources: [] }, words(title ? title.value : d.name, 200));
            const price = factOf(d, 'price');
            const money = price && moneyOf(price.value);
            if (money) { put('price', price, money.price); put('currency', price, money.currency); }
            const ends = factOf(d, 'ends');
            put('expires_at', ends, ends && endOf(ends.value));
            if (ends && !endOf(ends.value)) gaps.push(`The end was given as ${valueText(ends.value)}, with no time: add it yourself if the store states one.`);
            const st = factOf(d, 'store');
            put('store_name', st, st && words(st.value, 120));
            const lines = [['code', 'Code'], ['was', 'Was'], ['conditions', 'Conditions']]
                .map(([f, label]) => [factOf(d, f), label]).filter(([f]) => f && valueText(f.value));
            if (lines.length) {
                const facts = lines.map(([f]) => f);
                put('description', { status: facts.every((f) => f.status === 'confirmed') ? 'confirmed' : 'reported', sources: [...new Set(facts.flatMap((f) => f.sources || []))] },
                    lines.map(([f, label]) => `${label}: ${valueText(f.value)}`).join('\n'));
            }
        } else gaps.push(...(deal.answer ? notes(deal.answer) : ['The offer could not be read just now.']));
        if (p) {
            fields.product_name = field(product.answer, { status: p.confidence === 'high' ? 'confirmed' : 'reported', sources: (factOf(p, 'model') || {}).sources }, words(p.name, 200));
            const code = factOf(p, 'code');
            const gtin = code && catalog.normAlias('gtin', String(code.value));
            if (gtin) fields.product_gtin = field(product.answer, code, String(code.value).replace(/[\s-]/g, ''));
        } else if (product.error) gaps.push('The product could not be looked up just now.');
        const things = [d, p].filter(Boolean);
        // Read only: the first product an alias names, never a new product or a new alias.
        let match = null;
        for (const [kind, value] of [['gtin', fields.product_gtin && fields.product_gtin.value], ['url', input.url], ['name', fields.product_name && fields.product_name.value]]) {
            const hit = value ? await catalog.matchAlias(kind, value) : null;
            if (hit) { match = { slug: hit.slug, name: hit.name, url: publication.productPath(hit) }; break; }
        }
        if (!d && !p) gaps.push(...(product.answer ? notes(product.answer) : []));
        return { url: input.url || (fields.url ? fields.url.value : null), fields, product: match, shoes: shoesLink(things), gaps: [...new Set(gaps.filter((g) => typeof g === 'string' && g))].slice(0, MAX_GAPS), recognised: things.length > 0 };
    }

    /**
     * Fill for one signed-in person. → { url, fields, product, shoes, gaps, recognised }. `signal` aborts when the asker
     * left: the shared read stops once no one waits for it, and a later click starts a new one.
     */
    async function fill(subject, body, { signal } = {}) {
        if (!enabled()) throw new ApiError(404, 'not_found', 'There is nothing at this address.');
        if (!subject) throw new ApiError(401, 'auth.required', 'Sign in first');
        const input = request(body);
        const gone = () => new ApiError(503, 'find.stopped', 'Stopped: the page was left before the link was read.');
        if (signal && signal.aborted) throw gone();
        const key = `${subject}\n${JSON.stringify(input)}`;
        let run = inflight.get(key);
        if (!run) {
            const stop = new AbortController();
            run = { stop, waiting: 0, done: null };
            const made = run;
            made.done = build(input, stop.signal).finally(() => { if (inflight.get(key) === made) inflight.delete(key); });
            inflight.set(key, made);
        }
        run.waiting += 1;
        if (!signal) { try { return await run.done; } finally { run.waiting -= 1; } }
        let onLeft;
        const left = new Promise((resolve, reject) => {
            onLeft = () => {
                run.waiting -= 1;
                if (run.waiting === 0) { if (inflight.get(key) === run) inflight.delete(key); run.stop.abort(); }
                reject(gone());
            };
            signal.addEventListener('abort', onLeft, { once: true });
        });
        left.catch(() => {});
        try {
            return await Promise.race([run.done, left]);
        } finally {
            if (!signal.aborted) run.waiting -= 1;
            signal.removeEventListener('abort', onLeft);
        }
    }

    return { enabled, fill };
}

module.exports = { createDealFill, moneyOf, endOf };
