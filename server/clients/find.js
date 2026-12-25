'use strict';
/**
 * OpenVibe Find for Deals (plan-find-1221): openvibe-sdk's exchange.find, which posts to OpenVibe.AI's POST /v1/find
 * with Deals' own Exchange key and is never retried (each find is charged for what ran). → find(input, { signal }) or
 * null, and null keeps the fill off: the switch (DEALS_FIND=on) is off, the key or the Find origin is missing, or the
 * pinned SDK has no exchange.find yet. Tests pass their own find to createApp.
 */
function createFind(config, { log = console } = {}) {
    const f = config.find;
    if (!f.enabled || !f.key || !f.url) return null;
    try {
        const exchange = require('openvibe-sdk/exchange').createExchangeClient({ developerKey: f.key, findUrl: f.url });
        if (typeof exchange.find === 'function') return (input, opts) => exchange.find(input, opts);
    } catch (err) {
        log.warn(`[OpenVibe.Deals] Find is off: ${String((err && err.message) || err).slice(0, 160)}`);
        return null;
    }
    log.warn('[OpenVibe.Deals] Find is off: the pinned openvibe-sdk has no exchange.find yet');
    return null;
}

module.exports = { createFind };
