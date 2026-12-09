'use strict';
// Intros are never clamped on a phone (UI note #257, 12-09: the Watches intro ended at "(at most…" and hid the
// one-notification rule): no stylesheet line-clamps .lede.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'public', 'css');
const sheets = fs.readdirSync(dir).filter((n) => n.endsWith('.css'));
assert.ok(sheets.length > 0, 'the stylesheets are there');
sheets.forEach((f) => {
    const css = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(!/\.lede\b[^{]*\{[^}]*line-clamp/.test(css), `${f}: an intro is never clamped`);
});
console.log('intro wraps: no stylesheet clamps an intro');
