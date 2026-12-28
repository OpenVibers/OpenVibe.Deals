'use strict';
// The real Deals document renderer, with no application boot, user state or source reads.
const { renderPage } = require('../../server/render/layout');
const OWN_LINKS = ['/', '/hot', '/new', '/c', '/at', '/submit', '/crowdfunding', '/watches', '/mine'];
function firstPaint(path, viewOpen) {
    return renderPage({
        path, title: 'Public fixture', canonical: 'https://openvibe.deals' + path,
        config: { baseUrl: 'https://openvibe.deals' }, decision: { indexable: false },
        body: '<p id="fixture-main"><i data-ov-icon="tag"></i> Public fixture</p>',
        viewOpen,
    });
}
module.exports = { firstPaint, OWN_LINKS };
