'use strict';
/**
 * Deals' comments through openvibe-sdk/community (plan 10r(b), 12-13): against a stand-in Community and Network, the
 * client reads a thread anonymously (no token), comments as the member with Deals' write token (X-OV-Subject), hides a
 * thread with the moderate token, and a refusal keeps its status and Community's code.
 *
 *   node test/community-client.test.js
 */
const assert = require('assert');
const http = require('http');
const { createCommunity } = require('../server/clients/community');

const seen = [];
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || null, subject: req.headers['x-ov-subject'] || null, body });
        const json = (status, o) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (req.url === '/oauth/token') {
            const scope = new URLSearchParams(body).get('scope') || '';
            return json(200, { access_token: scope.includes('moderate') ? 'tok-mod' : 'tok-write', token_type: 'Bearer', expires_in: 3600 });
        }
        if (req.method === 'GET' && req.url.startsWith('/api/v1/comments/threads/cth_X')) return json(200, { thread: { id: 'cth_X' }, comments: [{ id: 1, message: 'hi' }], next_cursor: null });
        if (req.method === 'POST' && req.url === '/api/v1/comments/threads/cth_X/comments') {
            if (JSON.parse(body).message === 'spam') return json(422, { code: 'comments.refused', detail: 'That looks like spam' });
            return json(201, { comment: { id: 2, message: JSON.parse(body).message } });
        }
        if (req.method === 'PUT' && req.url === '/api/v1/comments/threads/cth_X/visibility') return json(200, { thread: { id: 'cth_X', visibility: JSON.parse(body).visibility } });
        json(404, { code: 'not_found' });
    });
});

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    const store = { discussion: { get: async () => ({ threadId: 'cth_X' }) } };
    const config = { community: { internalUrl: url, publicUrl: 'https://openvibe.community' }, oauth: { clientId: 'deals', clientSecret: 'secret' }, networkInternalUrl: url };
    const community = createCommunity({ store, config });
    try {
        assert.strictEqual(community.enabled, true);
        const page = await community.readThread('cth_X', { after: 'c1' });
        assert.strictEqual(page.comments[0].message, 'hi');
        const read = seen.find((r) => r.method === 'GET');
        assert.strictEqual(read.url, '/api/v1/comments/threads/cth_X?after=c1');
        assert.strictEqual(read.auth, null, 'a public read carries no token');

        const out = await community.comment('cth_X', 'usr_01M9PEV4SRA6K394AM27781Q4X', { message: 'nice deal', parentId: 7 });
        assert.strictEqual(out.comment.message, 'nice deal');
        const post = seen.find((r) => r.method === 'POST' && r.url.endsWith('/comments'));
        assert.strictEqual(post.auth, 'Bearer tok-write', 'Deals\' write token');
        assert.strictEqual(post.subject, 'usr_01M9PEV4SRA6K394AM27781Q4X', 'as the member');
        assert.deepStrictEqual(JSON.parse(post.body), { message: 'nice deal', parent_id: 7 });

        await assert.rejects(community.comment('cth_X', 'usr_01M9PEV4SRA6K394AM27781Q4X', { message: 'spam' }),
            (e) => e.status === 422 && e.code === 'comments.refused' && /spam/.test(e.message), 'a refusal keeps its status, code and words');

        assert.strictEqual(await community.setThreadVisibility({ id: 'o1' }, 'hidden'), true);
        const put = seen.find((r) => r.method === 'PUT');
        assert.strictEqual(put.auth, 'Bearer tok-mod', 'the moderate token');
        assert.deepStrictEqual(JSON.parse(put.body), { visibility: 'hidden' });
        console.log('community-client: an anonymous read, a member comment with the write token, a moderator hide, refusals kept');
    } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
