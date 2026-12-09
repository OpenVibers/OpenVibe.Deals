'use strict';
// Your deals (UI note #256, 12-08: after Submit there was no place to find or manage your own listings): /mine lists the
// deals you submitted, newest first, with what became of each; signed out it asks you to sign in; the site menu has it.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const [alice, bob] = ['alice', 'bob'].map((n) => t.network.addUser(n));
    try {
        await check('your deals, newest first, only yours, each linked', async () => {
            const kettle = await t.submit(alice, { url: 'https://shop.example/kettle', title: 'Kettle <b>by</b> alice', price: '20', currency: 'EUR' });
            t.clock.advance(60_000);
            const lamp = await t.submit(alice, { url: 'https://shop.example/lamp', title: 'Desk lamp', price: '15', currency: 'EUR' });
            await t.submit(bob, { url: 'https://audio.example/nc700', title: 'Headphones by bob', price: '49.99', currency: 'USD' });
            const page = await t.get('/mine', { as: alice });
            assert.strictEqual(page.status, 200);
            assert.ok(page.text.includes('<h1>Your deals</h1>'));
            const lampAt = page.text.indexOf(`href="/d/${lamp.slug}"`);
            const kettleAt = page.text.indexOf(`href="/d/${kettle.slug}"`);
            assert.ok(lampAt > 0 && kettleAt > lampAt, 'newest first, each linked');
            assert.ok(page.text.includes('Kettle &lt;b&gt;by&lt;/b&gt; alice'), 'titles are text');
            assert.ok(!page.text.includes('Headphones by bob'), 'only yours');
            assert.ok(/href="\/mine"/.test(page.text), 'in the site menu');
        });
        await check('nothing yet: the way to Submit; signed out: Sign in', async () => {
            const carol = t.network.addUser('carol');
            const none = await t.get('/mine', { as: carol });
            assert.ok(none.text.includes('You have not submitted a deal yet.') && none.text.includes('href="/submit"'));
            const anon = await t.get('/mine');
            assert.ok(anon.text.includes('Sign in to see the deals you submitted.') && anon.text.includes('/auth/login?next=%2Fmine'));
        });
    } finally {
        await t.close();
    }
    done();
})();
