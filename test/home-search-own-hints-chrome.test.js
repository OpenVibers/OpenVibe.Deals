'use strict';
// The real home renderer plus the installed Shared search helper, on an offline local page.
const assert = require('node:assert/strict');
const { parseHTML } = require('linkedom');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { start } = require('./helpers/home-arrow-fixture');
const HINTS = ['air fryer under $80', 'wireless earbuds under $50', 'running shoes on sale', 'coffee maker under $100'];
const KEY = (p, key, code, vk) => p.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, ...(key === 'Enter' ? {text:'\r'} : {}) }).then(() => p.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk }));
const ghost = `document.querySelector('#hm-q + .ovt-ghost .ovt-term')?.textContent || ''`;
const chips = `Array.from(document.querySelectorAll('.ovt-chips .ovt-chip'), e => e.textContent)`;
(async () => {
    const fixture = await start({ trending: true });
    let browser;
    try {
        const { document } = parseHTML(await (await fetch(fixture.url)).text());
        const input = document.querySelector('.hm-search #hm-q');
        assert.equal(input.getAttribute('placeholder'), HINTS[0], 'the first paint has the real starting search');
        assert.deepEqual(JSON.parse(input.getAttribute('data-ov-trending-items')), HINTS, 'only the home search owns these four hints');
        assert.equal(document.querySelector('label[for="hm-q"]').textContent, 'Search deals');
        assert.equal(input.closest('form').getAttribute('action'), '/search');
        if (!h.findChrome() && process.env.OV_REQUIRE_BROWSER !== '1') { console.log('home-search-own-hints-chrome: markup passed, Chrome skipped'); return; }
        browser = await h.launch({ args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const width of [390, 1280]) for (const scheme of ['dark', 'light']) {
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width, height: 900, block: ['https://*'] });
            try {
                const theme = BUILTIN_THEMES.find(t => t.id === (scheme === 'light' ? 'paper' : 'vibe'));
                await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_theme',${JSON.stringify(JSON.stringify({ id: theme.id, variables: theme.variables }))});localStorage.setItem('ov_display',JSON.stringify({scheme:'manual',seasonal:'off',motion:'off'}));` });
                await p.goto(fixture.url);
                await KEY(p, 'Tab', 'Tab', 9);
                await h.eventually(async () => assert.equal(await p.evaluate('document.activeElement.id'), 'hm-q'));
                await h.eventually(async () => assert.equal(await p.evaluate(ghost), HINTS[0]));
                await h.eventually(async () => assert.deepEqual(await p.evaluate(chips), HINTS));
                assert.equal(await p.evaluate("document.documentElement.getAttribute('data-ov-motion')"), 'off');
                assert.equal(await p.evaluate("getComputedStyle(document.querySelector('#hm-q + .ovt-ghost .ovt-line')).transitionDuration"), '0s');
                const geometry = await p.evaluate(`(() => {const q=document.querySelector('#hm-q'), b=q.form.querySelector('button'), r=q.getBoundingClientRect(), s=b.getBoundingClientRect(), c=document.querySelector('.ovt-chips').getBoundingClientRect();return {input:[r.width,r.height],button:[s.width,s.height],chips:[c.left,c.right],wide:document.documentElement.scrollWidth>innerWidth};})()`);
                assert.ok(geometry.input.every(v=>v>=44) && geometry.button.every(v=>v>=44), JSON.stringify(geometry));
                assert.ok(geometry.chips[0] >= 0 && geometry.chips[1] <= width && !geometry.wide, JSON.stringify(geometry));
                await KEY(p, 'Escape', 'Escape', 27);
                await p.evaluate("document.getElementById('hm-q').blur();document.documentElement.setAttribute('data-ov-motion','full')");
                await h.eventually(async () => assert.equal(await p.evaluate(ghost), HINTS[1]), { timeout: 8000 });
                await p.evaluate("document.documentElement.setAttribute('data-ov-motion','off')");
                // Focus with actual input. A pointer on phones; keyboard on wide screens.
                if (width === 390) {
                    const point = await p.evaluate(`(() => {const r=document.getElementById('hm-q').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                } else {
                    await p.evaluate("document.getElementById('hm-q').focus()");
                }
                await h.eventually(async()=>assert.deepEqual(await p.evaluate(chips), HINTS));
                if (width === 390) {
                    const point = await p.evaluate(`(() => {const r=document.querySelector('.ovt-chip').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                } else {
                    await KEY(p,'ArrowDown','ArrowDown',40);
                    assert.equal(await p.evaluate('document.activeElement.textContent'), HINTS[0]);
                    await KEY(p,'Enter','Enter',13);
                }
                await h.eventually(async()=>assert.equal(await p.evaluate("new URL(location.href).searchParams.get('q')"), HINTS[0]));
                assert.equal(await p.evaluate('location.pathname'), '/search');
                console.log(`home search: ${width} ${scheme}, own first/second hints, motion off, ${width===390?'touch':'keyboard'}, native search`);
            } finally { await p.close(); await ctx.dispose(); }
        }
    } finally { if (browser) await browser.close(); await fixture.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
