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
console.log('price-from: a starting price says From; any other price is plain');
