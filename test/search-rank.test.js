'use strict';
/**
 * Search ranks title matches first (12-23, plan card 87 PRODUCT-02, UI note #1076): Deals answered newest first, so on
 * production a racing wheel and a Keurig coffee maker whose descriptions held "desk" and "lamp" led "desk lamp", with
 * the LED Desk Lamp sixth. Synthetic unrelated items are posted after the relevant ones; the relevant titles must
 * still lead, on the /search page and on /api/v1/search (what Markets reads), and the paging must stay whole.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const HOUR = 3600 * 1000;

(async () => {
    const t = await boot();
    const svc = (caps) => t.network.serviceToken('live', caps);
    let n = 0;
    // One poster per deal and an hour between them: each is newer than the one before.
    const add = async (title, description) => {
        n += 1;
        const who = t.network.addUser(`poster${n}`);
        t.clock.advance(HOUR);
        const r = await t.get('/api/v1/offers', {
            as: svc(['deals.offer.submit']), headers: { 'X-OV-Subject': who.subject },
            json: { url: `https://shop.example/item-${n}`, title, description, price: '20.00', currency: 'USD' },
        });
        assert.strictEqual(r.status, 201, r.text);
    };

    // Oldest first: the relevant items, then the unrelated ones that only mention the words.
    await add('Desk lamps, set of 2', 'Warm light.');
    await add('10X LED Desk Magnifying Lamp', 'Clamp-on arm.');
    await add('LED Desk Lamp w/ USB Charging Port', 'Dimmable.');
    await add('desk lamp', 'Just the lamp.');
    await add('Lamp shade for a desktop light', 'Fits most desk bases.');
    await add('Keurig K-Mini Coffee Maker', 'Small enough for a desk, next to your lamp.');
    await add('Thrustmaster T128 Racing Wheel', 'Clamps to a desk; lamp not included.');

    const want = [
        'desk lamp',                           // the exact title
        'LED Desk Lamp w/ USB Charging Port',  // the phrase, newer of the two
        'Desk lamps, set of 2',                // the phrase starts it (lamps), older
        '10X LED Desk Magnifying Lamp',        // both words, not as a phrase
        'Lamp shade for a desktop light',      // one word, and the start of the other
        'Thrustmaster T128 Racing Wheel',      // the description only, newest first
        'Keurig K-Mini Coffee Maker',
    ];

    await check('the API puts the matching titles before newer description-only offers', async () => {
        const body = (await t.get('/api/v1/search?q=desk%20lamp&limit=50')).json();
        assert.strictEqual(body.total, 7);
        assert.deepStrictEqual(body.offers.map((o) => o.title), want);
    });

    await check('the order holds across pages, with nothing repeated or lost', async () => {
        const seen = [];
        for (let offset = 0; offset < 7; offset += 2) {
            seen.push(...(await t.get(`/api/v1/search?q=Desk+LAMP&limit=2&offset=${offset}`)).json().offers.map((o) => o.title));
        }
        assert.deepStrictEqual(seen, want);
    });

    await check('the /search page shows the same order', async () => {
        const r = await t.get('/search?q=desk+lamp');
        assert.strictEqual(r.status, 200);
        const titles = [...r.text.matchAll(/<h2 class="deal-title"><a[^>]*>([^<]*)/g)].map((m) => m[1].replace(/&amp;/g, '&').trim());
        assert.deepStrictEqual(titles, want);
    });

    await check('one word: whole-word titles first, then a longer word, then the description', async () => {
        const body = (await t.get('/api/v1/search?q=lamp')).json();
        assert.deepStrictEqual(body.offers.map((o) => o.title), [
            'Lamp shade for a desktop light', 'desk lamp', 'LED Desk Lamp w/ USB Charging Port', '10X LED Desk Magnifying Lamp',
            'Desk lamps, set of 2', 'Thrustmaster T128 Racing Wheel', 'Keurig K-Mini Coffee Maker',
        ]);
        // LIKE's own characters are not words: they neither break the order nor match anything.
        const odd = (await t.get('/api/v1/search?q=' + encodeURIComponent('lamp_% \\'))).json();
        assert.deepStrictEqual(odd.offers.map((o) => o.title), body.offers.map((o) => o.title));
    });

    await done(t);
})().catch((err) => { console.error(err); process.exit(1); });
