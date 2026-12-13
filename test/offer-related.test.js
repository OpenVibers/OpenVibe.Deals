'use strict';
// An offer page ends with Elsewhere on OpenVibe (plan 10r(c), 12-12): Shared ov-related.js (4.419.0, loaded by the navbar
// for [data-ov-related]) asks the Search Fabric for the offer's title on the other OpenVibe sites and hides when none.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'render', 'views.js'), 'utf8');
const page = src.slice(src.indexOf('function offerPage('), src.indexOf('function productPage('));
const at = page.indexOf('data-ov-related');
assert.ok(at > page.indexOf('<h2>Discussion</h2>'), 'after the discussion');
assert.match(page, /<section class="dl-related" data-ov-related data-q="\$\{r\.title\}" data-site="openvibe\.deals" data-limit="6"><\/section>/, 'the title, this site left out, six at most');
console.log('offer-related: the offer page asks Shared for the same thing elsewhere on OpenVibe');
