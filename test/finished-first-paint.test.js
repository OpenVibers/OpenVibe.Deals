'use strict';
// A response must already contain the finished shared bar and its icons before any script runs.
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const member = t.network.addUser('first-paint-member');
    await check('served pages have a finished bar and drawn icons before JavaScript', async () => {
        for (const [path, as] of [['/', null], ['/watches', null], ['/', member], ['/watches', member]]) {
            const r = await t.get(path, as ? { as } : undefined);
            const who = `${path} (${as ? 'member' : 'anonymous'})`;
            assert.equal(r.status, 200, who);
            // A member's page is signed in, not a sign-in page: it has no passkey script.
            assert.equal(r.text.includes('/js/passkey-signin.js'), !as, `${who}: the page is rendered for this viewer`);
            const nav = /<nav class="openvibe-navbar[^\"]*"[^>]*data-ov-hydrate="[^"]+"[^>]*>([\s\S]*?)<\/nav>/.exec(r.text);
            assert.ok(nav, `${who}: server bar can hydrate`);
            assert.match(nav[1], /class="ov-mark[^\"]*"[^>]*><svg/, `${who}: mark is inline`);
            assert.match(nav[1], /id="openvibe-burger"[^>]*>[\s\S]*?<svg/, `${who}: menu icon is inline`);
            assert.match(nav[1], /class="openvibe-navbar-links"[\s\S]*?<svg/, `${who}: link icons are inline`);
            assert.equal((r.text.match(/<div id="navbar-mount">/g) || []).length, 1, `${who}: one bar mount`);
            const serverBars = r.text.match(/<nav\b[^>]*\bdata-ov-server-nav=[^>]*>/g) || [];
            assert.ok(serverBars.length === 1 && serverBars[0].includes('data-ov-hydrate='), `${who}: not the old text-link bar`);
            assert.doesNotMatch(r.text, /<i\b(?=[^>]*data-ov-(?:icon|brand)=)[^>]*>\s*<\/i>/, `${who}: no empty page icon`);
        }
    });
    await t.close();
    done();
})().catch(error => { console.error(error); process.exitCode = 1; });
