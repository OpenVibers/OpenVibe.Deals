'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseHTML } = require('linkedom');
const { firstPaint, OWN_LINKS } = require('./helpers/finished-first-paint');

for (const [path, active, ref] of [['/', null], ['/hot', '/hot'], ['/watches', '/watches'], ['/d/fixture', null, 'deals:offer:fixture']]) {
    test(path + ' is finished using the installed Shared pin, without a source override', () => {
        const html = firstPaint(path, ref);
        const { document } = parseHTML(html);
        const mount = document.querySelector('#navbar-mount');
        assert.equal(document.querySelectorAll('#navbar-mount').length, 1);
        const nav = mount.querySelector('nav[data-ov-hydrate]');
        assert.ok(nav?.getAttribute('data-ov-hydrate'), 'first paint contains the hydratable navbar');
        assert.equal(mount.querySelectorAll('nav[data-ov-hydrate]').length, 1);
        assert.ok(nav.querySelector('.ov-mark svg'), 'brand drawn');
        assert.ok(nav.querySelector('#openvibe-burger svg'), 'menu drawn');
        assert.ok(nav.querySelector('.openvibe-navbar-links svg'), 'navigation icons drawn');
        assert.ok(nav.querySelector('.openvibe-navbar-login svg'), 'reserved account control drawn');
        assert.deepEqual([...new Set([...nav.querySelectorAll('a.active')].map(a => a.getAttribute('href')))], active ? [active] : []);
        assert.ok(document.querySelector('#fixture-main [data-ov-icon="tag"] svg'), 'actual page icon drawn');
        assert.equal(document.querySelector('main').getAttribute('data-ov-view-open'), ref || null);
        const fallback = [...mount.querySelectorAll('noscript nav a')].map(a => a.getAttribute('href'));
        for (const href of OWN_LINKS) assert.equal(fallback.filter(x => x === href).length, 1, 'no-JS link ' + href);
        assert.equal(document.querySelectorAll('style[data-ov-first-nav]').length, 1);
    });
}
