'use strict';

/**
 * Comments are OpenVibe.Community threads, referenced — never copied. An offer's thread is the one
 * Community resolves for EntityRef { service: 'deals', type: 'offer', id } (openvibe-publishing/
 * discussion stores only the thread id, in deal_offer_discussion_refs). Pages read the thread from
 * Community on render, so moderation and deletion there are always what readers see; a failure is
 * shown as "comments are unavailable", never as an empty or invented thread. A merged offer keeps
 * its own thread; the canonical offer's page shows it under "discussion from merged listings".
 *
 * Calls go through openvibe-sdk/community (12-13, plan 10r(b): every site's comment threads through the one shared
 * client), with Deals' service token (audience openvibe.community):
 *   community.comment.write     resolve a thread; comment as the signed-in member (X-OV-Subject)
 *   community.comment.moderate  (optional) hide the thread of an offer moderators disabled
 */
const { serviceAuth } = require('openvibe-contracts');
const { createClient } = require('openvibe-sdk/core');
const { createCommunityClient } = require('openvibe-sdk/community');
const { createDiscussionClient } = require('openvibe-publishing/discussion');

function createCommunity({ store, config, fetchImpl = globalThis.fetch }) {
    const base = config.community.internalUrl;
    const enabled = Boolean(config.oauth.clientSecret && base);
    const tokenClient = (scope) => serviceAuth.createTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.community', scope, fetchImpl,
    });
    const writeTokens = enabled ? tokenClient('community.comment.write') : null;
    const modTokens = enabled ? tokenClient('community.comment.moderate') : null;
    const discussion = enabled ? createDiscussionClient({ communityUrl: base, tokenClient: writeTokens, fetchImpl }) : null;

    const refFor = (offer, label) => ({ service: 'deals', type: 'offer', id: offer.id, ...(label ? { label: String(label).slice(0, 200) } : {}) });

    // The SDK's Community client: anonymous (public reads), as Deals for its members (write), as a moderator.
    const sdk = (tokens) => createCommunityClient(createClient({
        baseUrls: { community: base }, autoDiscover: false, retries: 0, timeoutMs: 4000, fetch: fetchImpl,
        getToken: tokens ? async () => String((await tokens.authHeaders()).Authorization || '').replace(/^Bearer\s+/i, '') || null : async () => null,
        ...(tokens && tokens.invalidate ? { invalidateToken: () => tokens.invalidate() } : {}),
    }));
    const anon = enabled ? sdk(null) : null;
    const writer = writeTokens ? sdk(writeTokens) : null;
    const moderator = modTokens ? sdk(modTokens) : null;
    /** An SDK failure as Deals' callers read it: status, code and Community's own words. */
    async function call(fn) {
        try { return await fn(); }
        catch (e) {
            const err = new Error((e && (e.detail || e.message)) || 'Community did not answer');
            err.status = Number(e && e.status) || 503;
            const code = (e && e.problem && e.problem.code) || (e && e.code);
            err.code = code && !/^(http\.\d+|sdk\.|network)/.test(String(code)) ? code : undefined;
            throw err;
        }
    }

    return {
        enabled,
        publicUrl: config.community.publicUrl,

        /** The stored thread id (no network call), or null. */
        async knownThread(offer) { const k = await store.discussion.get(offer.id); return k ? k.threadId : null; },

        /** The stored thread id, or resolve it once through Community. */
        async threadFor(offer, label, ctx) {
            const known = await store.discussion.get(offer.id);
            if (known) return known.threadId;
            if (!discussion) return null;
            const out = await store.discussion.threadFor(offer.id, refFor(offer, label), { client: discussion, traceparent: ctx && ctx.traceparent, requestId: ctx && ctx.requestId });
            return out.threadId;
        },

        /** { thread, comments, next_cursor } read as an anonymous visitor (public data only). */
        async readThread(threadId, { after, ctx } = {}) {
            if (!anon) { const e = new Error('comments are not configured'); e.status = 503; throw e; }
            return await call(() => anon.comments.get(threadId, after ? { after } : {}));
        },

        /** Comment as the signed-in member. */
        async comment(threadId, subject, { message, parentId } = {}, ctx) {
            if (!writeTokens) { const e = new Error('comments are not configured'); e.status = 503; throw e; }
            return await call(() => writer.comments.create(threadId, { message, ...(parentId ? { parent_id: parentId } : {}) }, subject ? { actingSubject: subject } : {}));
        },

        /**
         * Best effort: hide an offer's thread when moderators disable it, show it again when enabled. Needs community.comment.moderate.
         */
        async setThreadVisibility(offer, visibility, ctx) {
            const known = await store.discussion.get(offer.id);
            if (!known || !moderator) return false;
            try {
                await call(() => moderator.comments.visibility(known.threadId, visibility));
                return true;
            } catch (err) {
                console.warn(`[Deals] could not set the comment thread of ${offer.id} to ${visibility}: ${err.message}`);
                return false;
            }
        },
    };
}

module.exports = { createCommunity };
