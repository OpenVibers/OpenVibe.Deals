'use strict';
/**
 * Submitting a link that is already on the site lands on its deal with a notice: what was typed was not
 * saved, the price form below is filled in with the typed price, and an expired deal says that only a
 * moderator can bring it back.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const bob = t.network.addUser('bob');
    const offer = await t.submit(alice, { url: 'https://lamps.example/desk-lamp', title: 'Desk lamp', price: '30.00', currency: 'USD' });
    const again = (fields = {}) => t.get('/submit', { as: bob, form: { url: 'https://lamps.example/desk-lamp?utm_source=x', title: 'Great lamp', ...fields } });
    const unescape = (s) => s.replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');

    await check('the existing deal says the link was already posted and fills the price form with the typed price', async () => {
        const r = await again({ price: '24.5', currency: 'usd' });
        assert.strictEqual(r.status, 303);
        const location = r.headers.get('location');
        assert.strictEqual(location, `/d/${offer.slug}?duplicate=1&price=24.5&currency=USD#report`);
        const page = await t.get(location.replace(/#.*/, ''), { as: bob });
        assert.strictEqual(page.status, 200);
        const text = unescape(page.text);
        assert.match(text, /This link was already posted, so this is its deal\. Your title and price \(24\.5 USD\) were not saved\./);
        assert.match(text, /<a href="#report">report it below<\/a>/);
        assert.match(page.text, /<details class="card" id="report" open>/);
        assert.match(page.text, /id="o-price"[^>]*value="24\.5"/);
        assert.match(page.text, /id="o-currency"[^>]*value="USD"/);
        assert.doesNotMatch(String(page.headers.get('cache-control')), /public/);
    });

    await check('a submit without a price still gets the notice, with an empty form', async () => {
        const r = await again();
        assert.strictEqual(r.headers.get('location'), `/d/${offer.slug}?duplicate=1#report`);
        const page = await t.get(`/d/${offer.slug}?duplicate=1`, { as: bob });
        assert.match(unescape(page.text), /Your title and price were not saved\./);
        assert.match(page.text, /id="o-price"[^>]*value=""/);
    });

    await check('a price in the address that is not a price is not shown', async () => {
        const page = await t.get(`/d/${offer.slug}?duplicate=1&price=%3Cb%3E1%3C%2Fb%3E&currency=USD`, { as: bob });
        assert.doesNotMatch(page.text, /<b>1<\/b>|&lt;b&gt;/);
        assert.match(page.text, /id="o-price"[^>]*value=""/);
    });

    await check('an expired deal says a reported price does not bring it back, and who can', async () => {
        const ex = await t.get(`/d/${offer.slug}/expire`, { as: alice, form: {} });
        assert.strictEqual(ex.status, 303);
        const r = await again({ price: '19.99', currency: 'USD' });
        const page = await t.get(r.headers.get('location').replace(/#.*/, ''), { as: bob });
        assert.match(unescape(page.text), /The deal has expired: a price you report below is kept in its history, but only a moderator can bring the deal back\./);
        assert.match(page.text, /id="o-price"[^>]*value="19\.99"/);
    });

    await check('without ?duplicate the page shows no such notice', async () => {
        const page = await t.get(`/d/${offer.slug}`, { as: bob });
        assert.doesNotMatch(page.text, /already posted/);
        assert.match(page.text, /<details class="card" id="report">/);
    });

    await check('merge-before-following-duplicate: a link merged away before the notice is followed keeps it on the canonical deal', async () => {
        const first = await t.submit(alice, { url: 'https://lamps.example/floor-lamp', title: 'Floor lamp', price: '80.00', currency: 'USD' });
        t.clock.advance(60 * 1000);
        const canon = await t.submit(alice, { url: 'https://lamps.example/floor-lamp-black', title: 'Floor lamp, black', price: '79.00', currency: 'USD' });
        const r = await t.get('/submit', { as: bob, form: { url: 'https://lamps.example/floor-lamp?utm_source=x', title: 'Lamp', price: '24.5', currency: 'usd' } });
        const location = r.headers.get('location');
        assert.strictEqual(location, `/d/${first.slug}?duplicate=1&price=24.5&currency=USD#report`);
        const m = await t.get(`/mod/offers/${first.slug}/merge`, { as: t.mod, form: { into: canon.slug, reason: 'same lamp' } });
        assert.strictEqual(m.status, 303, m.text.slice(0, 300));

        const hop = await t.get(location.replace(/#.*/, ''), { as: bob });
        assert.strictEqual(hop.status, 302);
        assert.strictEqual(hop.headers.get('location'), `/d/${canon.slug}?duplicate=1&price=24.5&currency=USD#report`);
        assert.doesNotMatch(String(hop.headers.get('cache-control')), /public/);
        assert.match(String(hop.headers.get('cache-control')), /no-store/);
        const anon = await t.get(location.replace(/#.*/, ''));
        assert.strictEqual(anon.status, 302);
        assert.doesNotMatch(String(anon.headers.get('cache-control')), /public/);

        const page = await t.get(hop.headers.get('location').replace(/#.*/, ''), { as: bob });
        assert.strictEqual(page.status, 200);
        assert.match(unescape(page.text), /This link was already posted, so this is its deal\. Your title and price \(24\.5 USD\) were not saved\./);
        assert.match(page.text, /<details class="card" id="report" open>/);
        assert.match(page.text, /id="o-price"[^>]*value="24\.5"/);
        assert.match(page.text, /id="o-currency"[^>]*value="USD"/);
        assert.doesNotMatch(String(page.headers.get('cache-control')), /public/);

        const bad = await t.get(`/d/${first.slug}?duplicate=1&price=%3Cb%3E1%3C%2Fb%3E&currency=USD`, { as: bob });
        assert.strictEqual(bad.headers.get('location'), `/d/${canon.slug}?duplicate=1#report`, 'only a validated price travels');

        const ordinary = await t.get(`/d/${first.slug}`);
        assert.strictEqual(ordinary.status, 301);
        assert.strictEqual(ordinary.headers.get('location'), `/d/${canon.slug}`);
        assert.doesNotMatch(String(ordinary.headers.get('cache-control')), /private|no-store/);
        const json = await t.get(`/d/${first.slug}.json?duplicate=1`);
        assert.strictEqual(json.status, 301);
        assert.strictEqual(json.headers.get('location'), `/d/${canon.slug}.json`);
    });

    done();
})().catch((err) => { console.error(err); process.exit(1); });
