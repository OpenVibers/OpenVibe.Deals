'use strict';
/**
 * An editors' pick a moderator merges into a duplicate is still a pick. A merge moves nothing, so the statement stays
 * on the listing the source named: /picks and the front page list the deal under the offer it was merged into, the
 * merged listing itself is never listed, a removed listing lends nothing, and unmerging gives the pick back. Main's
 * three-day rule (test/fresh-picks.test.js) holds for such a root too: it is listed while its group was seen in the last
 * three days, and the health line dates it the same way.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const titles = (page) => [...page.matchAll(/<h2 class="deal-title"><a href="[^"]*">([^<]+)<\/a>/g)].map((m) => m[1]);

/** The front page's section with this heading id (hm-picks …), up to the next section's heading. */
const section = (page, id, required = true) => {
    const start = page.indexOf(`<h2 id="${id}">`);
    if (!required && start < 0) return null;
    assert.ok(start > 0, `the ${id} section is on the front page`);
    const next = page.indexOf('<h2 id="', start + 10);
    return page.slice(start, next > 0 ? next : page.length);
};

(async () => {
    const t = await boot();
    const db = t.ctx.store.db;
    const [alice, bob, cara] = ['alice', 'bob', 'cara'].map((n) => t.network.addUser(n));
    const picked = (offer) => db.prepare('UPDATE deal_offers SET staff_pick = true WHERE id = ?').run(offer.id);
    const merged = (offer, into) => db.prepare('UPDATE deal_offers SET merged_into = ?, merged_at = ? WHERE id = ?').run(into.id, t.clock.now(), offer.id);
    let root, listed;

    await check('an editors\' pick is listed on /picks and on the front page', async () => {
        root = await t.submit(alice, { url: 'https://shop.example/blender', title: 'Blender', price: '59.00', currency: 'USD' });
        t.clock.advance(60 * 1000);
        listed = await t.submit(bob, { url: 'https://shop.example/blender?color=red', title: 'Blender second listing', price: '59.00', currency: 'USD' });
        await picked(listed);
        assert.deepStrictEqual(titles((await t.get('/picks')).text), ['Blender second listing']);
        assert.match(section((await t.get('/')).text, 'hm-picks'), /Blender second listing/);
        assert.strictEqual(await t.ctx.listings.countPicks(), 1);
    });

    await check('a pick merged into a duplicate is listed under the offer it was merged into', async () => {
        const r = await t.get(`/mod/offers/${listed.slug}/merge`, { as: t.mod, form: { into: root.slug, reason: 'the same blender' } });
        assert.strictEqual(r.status, 303, r.text.slice(0, 300));
        const page = await t.get('/picks');
        assert.deepStrictEqual(titles(page.text), ['Blender'], 'the surviving offer, not the merged listing');
        assert.strictEqual(await t.ctx.listings.countPicks(), 1);
        assert.match(section((await t.get('/')).text, 'hm-picks'), />Blender</, 'the front page lists it under the root');
        assert.match(page.text, /dl-band--pick">Editors(&#39;|') pick/, 'the card says it is a pick');
    });

    await check('the merged listing is never listed on its own; its page goes to the canonical offer', async () => {
        assert.ok(!(await t.get('/picks')).text.includes('Blender second listing'));
        const redirect = await t.get(`/d/${listed.slug}`);
        assert.strictEqual(redirect.status, 301);
        assert.strictEqual(redirect.headers.get('location'), `/d/${root.slug}`);
    });

    await check('a pick that reaches the root through another merged listing is listed under the root', async () => {
        const base = await t.submit(alice, { url: 'https://shop.example/kettle', title: 'Kettle', price: '39.00', currency: 'USD' });
        t.clock.advance(60 * 1000);
        const middle = await t.submit(bob, { url: 'https://shop.example/kettle-two', title: 'Kettle second listing', price: '39.00', currency: 'USD' });
        t.clock.advance(60 * 1000);
        const far = await t.submit(cara, { url: 'https://shop.example/kettle-three', title: 'Kettle third listing', price: '39.00', currency: 'USD' });
        await picked(far);
        // A merge resolves its target to the root, so a chain only exists in rows written before that: set it here.
        await merged(middle, base);
        await merged(far, middle);
        assert.deepStrictEqual(titles((await t.get('/picks')).text).sort(), ['Blender', 'Kettle']);
        assert.strictEqual(await t.ctx.listings.countPicks(), 2);
    });

    await check('a removed listing lends no pick', async () => {
        const base = await t.submit(alice, { url: 'https://shop.example/toaster', title: 'Toaster', price: '29.00', currency: 'USD' });
        t.clock.advance(60 * 1000);
        const gone = await t.submit(bob, { url: 'https://shop.example/toaster-two', title: 'Toaster second listing', price: '29.00', currency: 'USD' });
        await picked(gone);
        const off = await t.get(`/mod/offers/${gone.slug}/disable`, { as: t.mod, form: { reason: 'a broken listing' } });
        assert.strictEqual(off.status, 303, off.text.slice(0, 300));
        const into = await t.get(`/mod/offers/${gone.slug}/merge`, { as: t.mod, form: { into: base.slug, reason: 'the same toaster' } });
        assert.strictEqual(into.status, 303, into.text.slice(0, 300));
        const page = await t.get('/picks');
        assert.deepStrictEqual(titles(page.text).sort(), ['Blender', 'Kettle'], 'the removed listing lends nothing');
        assert.strictEqual(await t.ctx.listings.countPicks(), 2);
    });

    await check('unmerging gives the pick back to the listing the source named', async () => {
        const r = await t.get(`/mod/offers/${listed.slug}/unmerge`, { as: t.mod, form: { reason: 'a different model' } });
        assert.strictEqual(r.status, 303, r.text.slice(0, 300));
        const shown = titles((await t.get('/picks')).text);
        assert.ok(shown.includes('Blender second listing'), 'the listing the source picked is listed again');
        assert.ok(!shown.includes('Blender'), 'the offer it was merged into is not a pick');
    });

    await check('a root that holds a merged pick follows the three-day rule: out when unseen, back when seen', async () => {
        const base = await t.submit(alice, { url: 'https://shop.example/grinder', title: 'Grinder', price: '49.00', currency: 'USD' });
        t.clock.advance(60 * 1000);
        const twin = await t.submit(bob, { url: 'https://shop.example/grinder-two', title: 'Grinder second listing', price: '49.00', currency: 'USD' });
        await picked(twin);
        const r = await t.get(`/mod/offers/${twin.slug}/merge`, { as: t.mod, form: { into: base.slug, reason: 'the same grinder' } });
        assert.strictEqual(r.status, 303, r.text.slice(0, 300));
        assert.ok(titles((await t.get('/picks')).text).includes('Grinder'), 'listed while seen');
        t.clock.advance(3.5 * 86_400_000);
        assert.ok(!titles((await t.get('/picks')).text).includes('Grinder'), 'a group last seen 3.5 days ago is not listed');
        assert.strictEqual(await t.ctx.listings.countPicks(t.clock.now()), 0, 'the count and pager agree');
        assert.strictEqual(section((await t.get('/')).text, 'hm-picks', false), null, 'the front page has no picks section');
        const seen = await t.get(`/d/${base.slug}/observe`, { as: cara, form: { price: '47.00', currency: 'USD', csrf: t.csrf(cara) } });
        assert.ok([200, 303].includes(seen.status), `observe ${seen.status}: ${seen.text.slice(0, 200)}`);
        assert.deepStrictEqual(titles((await t.get('/picks')).text), ['Grinder'], 'seen again: listed again, under the root');
        assert.match(section((await t.get('/')).text, 'hm-picks'), />Grinder</);
        assert.strictEqual((await t.ctx.listings.sectionNewest()).picks, t.clock.now(), 'the health line dates the root by its group');
    });

    await t.close();
    done();
})();
