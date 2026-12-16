'use strict';
// The crowdfunding search rotates example searches, not the page's headings (12-16, Codex's UI note #1299: its visible
// placeholder read "The platforms", the heading of the directory below, so it looked like a platform picker).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'crowdfunding.js'), 'utf8');
const m = /<form class="search cf-search"[^>]*data-ov-trending-items='([^']+)'/.exec(src);
assert.ok(m, 'the search form carries its own examples');
const items = JSON.parse(m[1]);
assert.ok(items.length >= 4 && items.includes('solar charger') && items.includes('board game'), `examples a reader can search: ${items}`);
assert.ok(!items.some((x) => /platforms/i.test(x)), 'never a heading');
console.log('crowdfunding-search-examples: the box rotates searches, not headings');
