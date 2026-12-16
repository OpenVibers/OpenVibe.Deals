'use strict';
// A collection's starting price keeps its "From" (12-16, Codex's UI note #1346: Amazon's Holiday Sale card read "From $22"
// in its title and "22.00 USD" as the price). Only when the title's own number is the price; any other price is plain.
const assert = require('assert');
const { priceText } = require('../server/render/views');
assert.strictEqual(priceText({ title: 'Amazon Holiday Sale: home and garden from $22', price: '22.00', currency: 'USD' }), 'From 22.00 USD');
assert.strictEqual(priceText({ title: 'Patio set, starting at $149.99', price: '149.99', currency: 'USD' }), 'From 149.99 USD');
assert.strictEqual(priceText({ title: 'Garden hose, 50 ft', price: '22.00', currency: 'USD' }), '22.00 USD', 'a plain price stays plain');
assert.strictEqual(priceText({ title: 'Sale from $10, this one 22', price: '22.00', currency: 'USD' }), '22.00 USD', 'another number in the title is not this price');
assert.strictEqual(priceText({ title: 'x', price: null }), 'Price not stated');
// The card passes the offer's own title: the observation it prices carries none (the first fix read o.title and never
// fired in production).
assert.strictEqual(priceText({ price: '22.00', currency: 'USD' }, 'Amazon Holiday Sale: home and garden from $22'), 'From 22.00 USD', 'the offer title');
// A price that is the spend a deal needs (UI note #1388).
assert.strictEqual(priceText({ price: '20.00', currency: 'USD' }, 'Spend $20 on Grocery Items, get $10 off $20'), 'Spend 20.00 USD');
assert.strictEqual(priceText({ price: '50.00', currency: 'USD' }, '$15 off $50 at the pantry shop'), 'Spend 50.00 USD');
// The $10 in "get $10 off $20" is the discount, said as the title says it (12-16, UI note #1480; it read "10.00 USD").
assert.strictEqual(priceText({ price: '10.00', currency: 'USD' }, 'Spend $20 on Grocery Items, get $10 off $20'), '$10 off', 'the amount off');
assert.strictEqual(priceText({ price: '12.00', currency: 'USD' }, 'Spend $20 on Grocery Items, get $10 off $20'), '12.00 USD', 'another amount is a price');
console.log('price-from: a starting price says From; any other price is plain');
