'use strict';
// A generated 1x1 PNG and local stand-in only: the person picks a file in the existing fill form.
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');

(async () => {
    const calls = [];
    const find = async (input) => {
        calls.push({ profile: input.profile, private: input.private, image: input.image?.data_url === `data:image/png;base64,${PNG.toString('base64')}` });
        return { things: [], sources: [], gaps: ['Nothing in this fictional photo could be named.'] };
    };
    let limitsAt = Date.now();
    const t = await boot({ find, env: { DEALS_FIND: 'on' }, limitsNow: () => limitsAt });
    const user = t.network.addUser('fixture-photo');
    const step = (name, fn) => check(name, async () => { limitsAt += 61000; calls.length = 0; await fn(); });
    const post = (image, type = 'image/png', extras = {}) => {
        const form = new FormData();
        form.set('csrf', t.csrf(user));
        if (image) form.set('image_file', new Blob([image], { type }), 'fixture.png');
        Object.entries(extras).forEach(([k,v]) => form.set(k,v));
        return t.get('/submit/fill', { as: user, body: form });
    };
    try {
        await step('the submit page offers a labelled device photo, no script required', async () => {
            const page = await t.get('/submit', { as: user });
            assert.equal(page.status, 200);
            assert.match(page.text, /<form[^>]*action="\/submit\/fill"[^>]*enctype="multipart\/form-data"/);
            assert.match(page.text, /<label for="f-file">[^<]+<\/label>/);
            assert.match(page.text, /<input[^>]*id="f-file"[^>]*name="image_file"[^>]*type="file"/);
        });
        await step('a synthetic file fills without echoing the file, its name or bytes', async () => {
            const r = await post(PNG);
            assert.equal(r.status, 200);
            assert.equal(calls.length, 2);
            assert.ok(calls.every(c => c.image && c.private));
            assert.match(r.text, /Nothing in this fictional photo could be named/);
            assert.doesNotMatch(r.text, /fixture\.png|iVBORw0KGgo|data:image\/png;base64/);
            assert.match(r.headers.get('cache-control'), /private/);
        });
        await step('legacy link form remains accepted', async () => {
            const r = await t.get('/submit/fill', { as: user, form: { image_url: 'https://fixture.invalid/photo.png' } });
            assert.equal(r.status, 200);
            assert.equal(calls.length, 2);
            assert.ok(calls.every(c => !c.image && c.private));
        });
        await step('multipart with no selected file keeps the photo link path', async () => {
            const form = new FormData();
            form.set('csrf', t.csrf(user));
            form.set('image_url', 'https://fixture.invalid/photo.png');
            form.set('image_file', new Blob([], { type: 'application/octet-stream' }), '');
            const r = await t.get('/submit/fill', { as: user, body: form });
            assert.equal(r.status, 200);
            assert.equal(calls.length, 2);
            assert.ok(calls.every(c => !c.image && c.private));
        });
        await step('a selected file and photo link give a clear choice, no read', async () => {
            const r = await post(PNG, 'image/png', { image_url: 'https://fixture.invalid/photo.png' });
            assert.equal(r.status, 422);
            assert.match(r.text, /device photo or a photo link, not both/);
            assert.equal(calls.length, 0);
        });
        await step('unsupported selected file gives readable feedback, no read', async () => {
            const r = await post(Buffer.from('fictional text'), 'text/plain');
            assert.equal(r.status, 422);
            assert.match(r.text, /JPEG, PNG or WebP/);
            assert.equal(calls.length, 0);
        });
        await step('photo-size boundary is checked before the read', async () => {
            const { PHOTO_MAX, photoDataUrl } = require('../server/http/fill-photo');
            // Harmless synthetic buffers exercise the byte boundary only; this is not an image decoder test.
            for (const size of [PHOTO_MAX - 1, PHOTO_MAX]) {
                const bytes = Buffer.alloc(size); PNG.copy(bytes);
                const url = await photoDataUrl(new Blob([bytes], { type: 'image/png' }));
                assert.equal(Buffer.from(url.split(',')[1], 'base64').length, size);
            }
            const tooBig = Buffer.alloc(PHOTO_MAX + 1); PNG.copy(tooBig);
            const r = await post(tooBig);
            assert.equal(r.status, 413);
            assert.match(r.text, /2 MB or less/);
            assert.equal(calls.length, 0);
        });
    } finally { await t.close(); }
    done();
})().catch(e => { console.error(e); process.exit(1); });
