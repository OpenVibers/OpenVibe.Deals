'use strict';
/**
 * Sharing a watch (design 2026-11-06, visibility step 6): the one Share sheet (openvibe-sdk/share) and the one
 * check, canView, on the watch page and its API.
 *
 *   - a new watch is Only me; the list and the watch's page carry the Share button for its owner;
 *   - Anyone with the link reads the page and the API, and only its owner deletes it;
 *   - Specific people shows the gate, never what the watch looks for, to somebody not on the list;
 *   - the person's default for new watches, and "apply to all", work;
 *   - a watch is never on a gathered page: not the sitemap, not llms.txt.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const sharing = require('../server/sharing');
const { createWatches } = require('../server/domain/watches');
const { createPages } = require('../server/http/pages');
const { createApi } = require('../server/http/api');
const views = require('../server/render/views');

(async () => {
    const t = await boot();
    try {
        await check('the sharing wiring loads: watches are never Everyone, and a moderator is not staff here', async () => {
            assert.strictEqual(sharing.SERVICE, 'deals');
            assert.strictEqual(sharing.KIND, 'watch');
            assert.deepStrictEqual(sharing.OFFERED, ['private', 'link', 'people']);
            assert.strictEqual(sharing.shareViewer({ kind: 'anonymous', subject: null }), null);
            assert.deepStrictEqual(sharing.shareViewer({ kind: 'user', subject: 'usr_x', staff: true }), { subject: { type: 'user', id: 'usr_x' }, staff: false });
            assert.strictEqual(typeof createWatches, 'function');
            assert.strictEqual(typeof createPages, 'function');
            assert.strictEqual(typeof createApi, 'function');
            assert.strictEqual(typeof views.watchPage, 'function');
            assert.strictEqual(typeof views.watchGate, 'function');
        });
        const kim = t.network.addUser('kim');
        const bo = t.network.addUser('bo');
        const cy = t.network.addUser('cy');

        const call = (pathname, o = {}) => {
            const { headers, ...rest } = o;
            return t.get(pathname, { ...rest, headers: { 'x-requested-with': 'ov-share', ...(headers || {}) } });
        };
        const share = (id, o = {}) => call(`/api/v1/watch/${encodeURIComponent(id)}/share`, o);
        const setShare = async (id, body, as) => {
            const first = await share(id, { as });
            assert.strictEqual(first.status, 200, first.text);
            const etag = first.headers.get('etag');
            assert.ok(etag);
            return await share(id, { as, method: 'PUT', json: body, headers: { 'if-match': etag } });
        };
        const audienceRow = async (id) => await t.ctx.store.db.maybe(
            'SELECT audience FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3', ['deals', 'watch', id]);
        const newWatch = async (as, body = { kind: 'keyword', query: 'zappos shoes' }) => {
            const made = await t.get('/api/v1/watches', { as, json: body });
            assert.strictEqual(made.status, 201, made.text);
            return made.json().watch.id;
        };

        let id;
        await check('a new watch is Only me, and the list carries the Share button for its owner', async () => {
            id = await newWatch(kim);
            assert.deepStrictEqual(await audienceRow(id), { audience: 'private' });
            const mine = await t.get('/watches', { as: kim });
            assert.strictEqual(mine.status, 200, mine.text);
            assert.ok(mine.text.includes('data-ov-share-sheet') && mine.text.includes('data-kind="watch"'));
            assert.ok(mine.text.includes('ov-share.js'));
            assert.ok(mine.text.includes('Who can open a new watch'));
            // UI note #644 (12-12): Add first, then the watches, then who can open new ones, folded.
            const at = (s) => mine.text.indexOf(s);
            assert.ok(at('id="add-watch-h"') > 0 && at('id="add-watch-h"') < at('id="your-watches-h"') && at('id="your-watches-h"') < at('class="card watch-defaults"'), 'Add, the list, then the defaults');
            assert.ok(/<details class="card watch-defaults">/.test(mine.text), 'the defaults are folded');
            const own = await t.get(`/watches/${id}`, { as: kim });
            assert.strictEqual(own.status, 200, own.text);
            assert.ok(own.text.includes('zappos shoes'));
            assert.ok(own.text.includes('data-ov-share-sheet'));
            const other = await t.get(`/watches/${id}`, { as: bo });
            assert.strictEqual(other.status, 404);
            assert.ok(!other.text.includes('zappos shoes'), 'the watch is never named to somebody else');
            assert.strictEqual((await t.get(`/watches/${id}`)).status, 404);
            assert.strictEqual((await t.get(`/api/v1/watches/${id}`)).status, 404);
        });

        await check('Anyone with the link reads the page and the API, and cannot delete it', async () => {
            const saved = await setShare(id, { audience: 'link' }, kim);
            assert.strictEqual(saved.status, 200, saved.text);
            assert.strictEqual(saved.json().audience, 'link');
            const guest = await t.get(`/watches/${id}`);
            assert.strictEqual(guest.status, 200, guest.text);
            assert.ok(guest.text.includes('zappos shoes'));
            assert.ok(guest.text.includes('Anyone with the link'));
            assert.ok(!guest.text.includes('data-ov-share-sheet'), 'a reader gets no Share sheet');
            assert.ok(!guest.text.includes('Delete this watch'));
            const api = await t.get(`/api/v1/watches/${id}`);
            assert.strictEqual(api.status, 200);
            assert.strictEqual(api.json().watch.query, 'zappos shoes');
            assert.strictEqual((await t.get(`/api/v1/watches/${id}`, { method: 'DELETE', as: bo })).status, 404);
        });

        await check('Specific people: a viewer reads, a stranger gets the gate', async () => {
            const saved = await setShare(id, { audience: 'people', members: [{ name: 'bo', role: 'viewer' }] }, kim);
            assert.strictEqual(saved.status, 200, saved.text);
            assert.strictEqual(saved.json().audience, 'people');
            const viewer = await t.get(`/watches/${id}`, { as: bo });
            assert.strictEqual(viewer.status, 200, viewer.text);
            assert.ok(viewer.text.includes('zappos shoes'));
            assert.ok(viewer.text.includes('Specific people'));
            const stranger = t.network.addUser('di');
            const gate = await t.get(`/watches/${id}`, { as: stranger });
            assert.strictEqual(gate.status, 404);
            assert.ok(gate.text.includes('shared with specific people'));
            assert.ok(!gate.text.includes('zappos shoes'), 'the gate never shows what the watch looks for');
            assert.ok(gate.text.includes('data-ov-share-gate'));
            assert.strictEqual((await t.get(`/api/v1/watches/${id}`, { as: stranger })).status, 404);
        });

        await check('the default applies to the next watch, and "apply to all" moves the existing one', async () => {
            const saved = await t.get('/watches/defaults', { as: kim, form: { csrf: t.csrf(kim), audience: 'link', apply_all: '1' } });
            assert.strictEqual(saved.status, 303, saved.text);
            assert.deepStrictEqual(await audienceRow(id), { audience: 'link' });
            const next = await newWatch(kim, { kind: 'search', query: 'running shoes' });
            assert.deepStrictEqual(await audienceRow(next), { audience: 'link' });
            const list = await t.get('/watches', { as: kim });
            assert.ok(list.text.includes('Who can open a new watch'), 'the default is on the product page');
            assert.strictEqual((await t.get(`/watches/${next}`)).status, 200, 'the next watch follows the default');
        });

        await check('a default that cannot be saved says so, and leaves both the default and the watches as they were', async () => {
            const db = t.ctx.store.db;
            const defaultRow = async () => await db.maybe('SELECT audience FROM deals_share_defaults WHERE subject = $1', [kim.subject]);
            assert.deepStrictEqual(await defaultRow(), { audience: 'link' });
            // The second write (apply to all) fails in the database itself, with no DDL the serving role may lack: one
            // of kim's share rows sits at the top of its integer revision, so `revision + 1` is refused (out of range)
            // after the default has already been written inside the transaction.
            const revisionOf = async () => (await db.maybe('SELECT revision FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3', ['deals', 'watch', id])).revision;
            const before = await revisionOf();
            const refuse = async () => await db.exec('UPDATE shares SET revision = 2147483647 WHERE service = $1 AND kind = $2 AND resource_id = $3', ['deals', 'watch', id]);
            const restore = async () => await db.exec('UPDATE shares SET revision = $4 WHERE service = $1 AND kind = $2 AND resource_id = $3', ['deals', 'watch', id, before]);
            await refuse();
            try {
                const failed = await t.get('/watches/defaults', { as: kim, form: { csrf: t.csrf(kim), audience: 'private', apply_all: '1' } });
                assert.strictEqual(failed.status, 500, 'the person is not sent on as if it worked');
                assert.ok(failed.text.includes('Your setting was not saved'), 'the page says the setting was not saved');
                assert.ok(failed.text.includes('Who can open a new watch: Anyone with the link'), 'the page shows the setting still in force');
                assert.ok(failed.text.includes('<option value="link" selected>'), 'the confirmed link default stays selected');
                assert.deepStrictEqual(await defaultRow(), { audience: 'link' }, 'the default is not saved without its "apply to all"');
                assert.deepStrictEqual(await audienceRow(id), { audience: 'link' });
                assert.strictEqual(await revisionOf(), 2147483647, 'the refused update changed nothing');
            } finally {
                await restore();
            }
            const saved = await t.get('/watches/defaults', { as: kim, form: { csrf: t.csrf(kim), audience: 'private', apply_all: '1' } });
            assert.strictEqual(saved.status, 303, saved.text);
            assert.deepStrictEqual(await defaultRow(), { audience: 'private' });
            assert.deepStrictEqual(await audienceRow(id), { audience: 'private' });
            assert.strictEqual((await t.get(`/watches/${id}`)).status, 404, 'the watch is Only me again');
        });

        await check('a failed save whose default then cannot be read says it is not known, never Only me', async () => {
            const db = t.ctx.store.db;
            // A confirmed "Anyone with the link" default, as before the failure.
            await db.exec(`INSERT INTO deals_share_defaults (subject, audience, updated_at) VALUES ($1, 'link', now())
                ON CONFLICT (subject) DO UPDATE SET audience = excluded.audience, updated_at = now()`, [kim.subject]);
            const confirmed = await t.get('/watches', { as: kim });
            assert.ok(confirmed.text.includes('Who can open a new watch: Anyone with the link'), 'a confirmed default is shown');
            assert.ok(confirmed.text.includes('<option value="link" selected>'));
            const before = (await db.maybe('SELECT revision FROM shares WHERE service = $1 AND kind = $2 AND resource_id = $3', ['deals', 'watch', id])).revision;
            await db.exec('UPDATE shares SET revision = 2147483647 WHERE service = $1 AND kind = $2 AND resource_id = $3', ['deals', 'watch', id]);
            const readDefault = t.ctx.sharing.defaultOf;
            t.ctx.sharing.defaultOf = async () => { throw new Error('the default could not be read'); };
            try {
                const failed = await t.get('/watches/defaults', { as: kim, form: { csrf: t.csrf(kim), audience: 'private', apply_all: '1' } });
                assert.strictEqual(failed.status, 500);
                assert.ok(failed.text.includes('Your setting was not saved'));
                assert.ok(failed.text.includes('Who can open a new watch: not known right now'), 'the page says the default is not known');
                assert.ok(!failed.text.includes('Who can open a new watch: Only me'), 'an unread default is never shown as Only me');
                assert.ok(!/<option value="(private|people|link)" selected>/.test(failed.text), 'no setting is preselected');
                assert.ok(failed.text.includes('<option value="" selected disabled>Not known right now: choose one</option>'));
                assert.ok(failed.text.includes('<select name="audience" required>'), 'saving again needs a choice');
                const page = await t.get('/watches', { as: kim });
                assert.strictEqual(page.status, 200);
                assert.ok(page.text.includes('Who can open a new watch: not known right now'), 'the plain page says so too');
                assert.ok(!page.text.includes('Who can open a new watch: Only me'));
            } finally {
                t.ctx.sharing.defaultOf = readDefault;
                await db.exec('UPDATE shares SET revision = $4 WHERE service = $1 AND kind = $2 AND resource_id = $3', ['deals', 'watch', id, before]);
            }
            assert.deepStrictEqual(await db.maybe('SELECT audience FROM deals_share_defaults WHERE subject = $1', [kim.subject]), { audience: 'link' }, 'the confirmed link default is kept');
            assert.deepStrictEqual(await audienceRow(id), { audience: 'private' }, 'the watch is unchanged by the failed save');
            const again = await t.get('/watches', { as: kim });
            assert.ok(again.text.includes('Who can open a new watch: Anyone with the link'), 'once it can be read, the confirmed default shows');
        });

        await check('deleting a watch takes its share row with it', async () => {
            const gone = await t.get(`/api/v1/watches/${id}`, { method: 'DELETE', as: kim });
            assert.strictEqual(gone.status, 200, gone.text);
            assert.strictEqual(await audienceRow(id), null);
        });

        await check('a watch is never on a gathered page: not the sitemap, not llms.txt', async () => {
            assert.ok(!(await t.get('/sitemap.xml')).text.includes(id));
            assert.ok(!(await t.get('/llms.txt')).text.includes(id));
        });

        done();
    } finally {
        await t.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
