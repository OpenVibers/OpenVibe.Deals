'use strict';
// OpenVibe.Deals' agent discovery and command line (plan-seo-agents-1216, section 2): the agent descriptor names the
// network MCP server, both MCP discovery paths answer the shared network card, /llms.txt has one Command line block
// before Optional and /llms-full.txt keeps the recipes before the deals within its cap. The four published commands
// run against this loopback fixture.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const pexec = promisify(execFile);
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const EXPECTED = [
        `curl -fsS "https://openvibe.deals/openapi.json" | jq '.paths | keys | length'`,
        `curl -fsS "https://openvibe.deals/crowdfunding.json" | jq '{platforms: (.platforms | length), campaigns: .total}'`,
        `curl -fsS "https://openvibe.deals/feed.xml" | head -5`,
        `curl -fsS "https://openvibe.deals/llms.txt" | grep -A 20 '^## Command line'`,
    ];
    // curl in the fixture must never inherit proxy settings or a user curlrc: the test runs it with a clean,
    // empty HOME/CURL_HOME and without *_proxy variables, so only the loopback fixture can be reached.
    const curlHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-deals-curl-home-'));
    const cleanCurlEnv = () => {
        const env = { ...process.env };
        for (const k of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(k)) delete env[k];
        env.HOME = curlHome;
        env.CURL_HOME = curlHome;
        env.XDG_CONFIG_HOME = curlHome;
        return env;
    };
    const runPublished = async (cmd) => {
        if (!EXPECTED.includes(cmd)) throw new Error('Refusing unpublished or altered command');
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(t.base)) throw new Error('Refusing non-loopback fixture');
        for (const m of cmd.matchAll(/https?:\/\/[^\s"']+/g)) {
            if (!m[0].startsWith('https://openvibe.deals/')) throw new Error(`Refusing unexpected URL ${m[0]}`);
        }
        // --disable first stops curl reading the OS account's curlrc (the env alone cannot override every lookup).
        const local = cmd.replaceAll('https://openvibe.deals', t.base).replace(/^curl -fsS /, 'curl --disable -fsS ');
        return (await pexec('bash', ['-c', local], { encoding: 'utf8', timeout: 15000, env: cleanCurlEnv() })).stdout;
    };
    try {
        await t.submit(alice, { url: 'https://gadgets.example/cli-deal', title: 'CLI fixture deal', price: '12.50', currency: 'USD', store_name: 'CLI Store' });
        await check('agent.json names the network MCP server; both discovery paths answer the shared card', async () => {
            const agent = await t.get('/.well-known/agent.json');
            assert.strictEqual(agent.status, 200);
            const manifest = agent.json();
            assert.strictEqual(manifest.id, 'deals');
            assert.deepStrictEqual(manifest.mcp, { transport: 'streamable-http', url: 'https://openvibe.services/mcp' });
            for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
                const card = await t.get(path);
                assert.strictEqual(card.status, 200, path);
                assert.strictEqual(card.headers.get('cache-control'), 'public, max-age=3600');
                const doc = card.json();
                assert.strictEqual(doc.site, 'openvibe.deals');
                assert.deepStrictEqual(doc.servers.map(({ name, url }) => [name, url]), [['openvibe-network', 'https://openvibe.services/mcp']]);
                assert.strictEqual(doc.agentCard, 'https://openvibe.deals/.well-known/agent.json');
                assert.strictEqual(doc.llms, 'https://openvibe.deals/llms.txt');
                assert.strictEqual(doc.network_map, 'https://openvibe.network/llms.txt');
            }
        });

        await check('llms.txt has one Command line block before Optional and links its agents; llms-full keeps recipes first', async () => {
            const llms = await t.get('/llms.txt');
            assert.strictEqual(llms.status, 200);
            const text = llms.text;
            assert.strictEqual((text.match(/^## Command line$/gm) || []).length, 1, 'one Command line section');
            const cliAt = text.indexOf('## Command line');
            const optAt = text.indexOf('\n## Optional\n');
            assert.ok(cliAt > 0 && optAt > cliAt, 'Command line before Optional');
            assert.strictEqual(text.lastIndexOf('\n## '), optAt, 'Optional stays last');
            const cli = text.slice(cliAt, optAt);
            for (const recipe of [
                `curl -fsS "https://openvibe.deals/openapi.json" | jq '.paths | keys | length'`,
                `curl -fsS "https://openvibe.deals/crowdfunding.json" | jq '{platforms: (.platforms | length), campaigns: .total}'`,
                `curl -fsS "https://openvibe.deals/feed.xml" | head -5`,
                `curl -fsS "https://openvibe.deals/llms.txt" | grep -A 20 '^## Command line'`,
            ]) assert.ok(cli.includes(recipe), `published recipe: ${recipe}`);
            for (const link of ['https://openvibe.deals/.well-known/agent.json', 'https://openvibe.deals/.well-known/mcp.json', 'https://openvibe.services/mcp', 'https://openvibe.deals/openapi.json', 'https://openvibe.network/agents', 'https://openvibe.network/llms.txt']) assert.ok(cli.includes(link), `Command line links ${link}`);

            const full = await t.get('/llms-full.txt');
            assert.strictEqual(full.status, 200);
            assert.ok(Buffer.byteLength(full.text) <= 512 * 1024, 'llms-full stays within its cap');
            assert.strictEqual((full.text.match(/^## Command line$/gm) || []).length, 1, 'one Command line section in llms-full');
            assert.ok(full.text.indexOf('## Command line') < full.text.indexOf('\n## Deals\n'), 'recipes come before the deals');
            assert.ok(full.text.includes(`curl -fsS "https://openvibe.deals/openapi.json" | jq '.paths | keys | length'`), 'llms-full carries the recipes');
        });

        await check('the four published commands run on the loopback fixture', async () => {
            const llms = await t.get('/llms.txt');
            const text = llms.text;
            const cli = text.slice(text.indexOf('## Command line'), text.indexOf('\n## Optional\n'));
            const cmds = cli.split('\n').filter((l) => l.startsWith('curl -fsS '));
            assert.deepStrictEqual(cmds, EXPECTED, 'only the four exact expected commands are executable');
            // Anything not on the exact allowlist, or any unexpected URL/stage, is refused before a shell runs.
            await assert.rejects(() => runPublished('curl -fsS "https://evil.example/x" | jq .'), /Refusing unpublished or altered command/);
            await assert.rejects(() => runPublished(EXPECTED[0] + ' && echo injected'), /Refusing unpublished or altered command/);
            const run = runPublished;

            // Poison the inherited proxy variables and $HOME/.curlrc: the test-only clean env must still reach loopback.
            const evilHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-deals-evil-curl-'));
            fs.writeFileSync(path.join(evilHome, '.curlrc'), 'proxy = "http://127.0.0.1:9"\nurl = "https://evil.example/x"\n');
            const saved = {};
            for (const k of ['HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) saved[k] = process.env[k];
            process.env.HOME = evilHome;
            for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) process.env[k] = 'http://127.0.0.1:9';
            try {
                const openApi = (await t.get('/openapi.json')).json();
                const pathCount = Number((await run(cmds[0])).trim());
                assert.strictEqual(pathCount, Object.keys(openApi.paths || {}).length, 'OpenAPI jq recipe matches the fixture document');
                assert.ok(pathCount > 0);

                const cf = (await t.get('/crowdfunding.json')).json();
                assert.deepStrictEqual(JSON.parse(await run(cmds[1])), { platforms: cf.platforms.length, campaigns: cf.total }, 'crowdfunding jq recipe matches the fixture');
                assert.ok(cf.platforms.length > 0);

                const feed = await run(cmds[2]);
                assert.ok(feed.includes('<?xml') && feed.includes('<rss'), 'feed recipe prints the RSS document');
                assert.ok(feed.includes('CLI fixture deal'), 'the fixture deal is in the feed');

                const block = await run(cmds[3]);
                assert.ok(block.includes('## Command line') && block.includes('openapi.json') && block.includes('.well-known/agent.json'), 'llms recipe prints the Command line block');
            } finally {
                for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
                fs.rmSync(evilHome, { recursive: true, force: true });
                fs.rmSync(curlHome, { recursive: true, force: true });
            }
        });
    } finally {
        await t.close();
    }
    done('agent cli');
})();
