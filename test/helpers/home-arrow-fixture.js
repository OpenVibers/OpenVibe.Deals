'use strict';
const express = require('express');
const path = require('path');
const home = require('../../server/render/home');
const urls = { offerPath: r => '/d/' + r.slug, sellerPath: s => '/at/' + s.toLowerCase().replace(/ /g, '-'), abs: p => 'https://openvibe.deals' + p };
const offer = { root: { id: 'fixture-deal', slug: 'desk-lamp', title: 'Desk lamp', seller: 'Fixture Shop' }, latest: { price: 25, currency: 'USD', observed_at: Date.parse('2026-12-20T12:00:00Z') }, freshness: { state: 'fresh' }, now: Date.parse('2026-12-20T12:00:00Z') };
const data = { stats: { active: 1, shops: 1, seenDay: 1, endingWeek: 0, categories: 1, campaigns: 0 }, picks: [offer], upvoted: [offer], latest: [offer], ending: [offer], under: [], underLimit: null, campaigns: [],
    sellers: [{ seller: 'Fixture Shop', slug: 'fixture-shop', count: 1 }], categories: [{ category: 'Home', slug: 'home', count: 1 }], freshnessHours: 72, faq: home.faqItems({ freshnessHours: 72 }) };

async function start({ serve = require('openvibe-shared/serve'), trending = false } = {}) {
    const app = express();
    app.use('/shared', serve.handler());
    app.use(express.static(path.join(__dirname, '../../public')));
    const body = String(home.homePage(data, urls));
    app.get('/', (req, res) => {
        if (trending) res.set('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'none'");
        res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${serve.url('showcase.css')}"><link rel="stylesheet" href="/css/deals.css">
<script src="${serve.url('theme-loader.js')}"></script></head><body class="home"><main id="main" class="page">${body}</main><script src="${serve.url('ov-glyphs.js')}"></script>${trending ? `<script src="${serve.url('ov-trending.js')}" defer></script>` : ''}</body></html>`);
    });
    if (trending) app.get('/search', (req, res) => res.type('text').send('Local search fixture'));
    const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    return { url: 'http://127.0.0.1:' + server.address().port + '/', close: () => new Promise(resolve => server.close(resolve)) };
}
module.exports = { start };
