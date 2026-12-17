'use strict';
// A deal's price line says what its number is, as the title says it (12-16, Codex's UI notes):
//   #1480  "$100 to $500 off + free shipping" showed "100.00 USD", read as a guitar's price: now "$100 to $500 off";
//   #1481  "$14/sq. ft." showed "14.00 USD": the unit stays, "14.00 USD / sq. ft.";
//   #1258  "Price not stated" over "1 price on record": a deal seen without a price is "Deal seen", with no count.
const assert = require('assert');
const views = require('../server/render/views');
const o = (price, currency = 'USD') => ({ price, currency });
assert.strictEqual(views.priceText(o('100.00'), 'Taylor Guitar Deals: $100 to $500 off + free shipping'), '$100 to $500 off');
assert.strictEqual(views.priceText(o('14.00'), 'Merola Tile Hudson Penny Round: $14/sq. ft.'), '14.00 USD / sq. ft.');
assert.strictEqual(views.priceText(o('9.99'), 'Paramount+ for $9.99 per month'), '9.99 USD / month');
assert.strictEqual(views.priceText(o('20'), 'Spend $20 on Grocery Items, get $10 off $20'), 'Spend 20 USD', 'a spend threshold, as before');
assert.strictEqual(views.priceText(o('49.99'), 'Sony headphones $49.99 (save $30 off list)'), '49.99 USD', 'a plain price stays plain');
assert.strictEqual(views.priceText(o('10'), 'Take $10 off $50 orders'), '$10 off');
assert.strictEqual(views.priceText(o('0.00'), 'Samsung Galaxy A37 5G 128GB Smartphone Free w/ Qualified Plan'), 'Free with a qualifying plan');
assert.strictEqual(views.priceText(null), 'Price not stated');
console.log('price-means-what-title-says: discounts, units and unpriced sightings said plainly');
