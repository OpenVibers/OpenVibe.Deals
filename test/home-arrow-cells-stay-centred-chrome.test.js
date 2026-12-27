'use strict';
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { start } = require('./helpers/home-arrow-fixture');

(async () => {
    const fixture = await start();
    let browser;
    try {
        browser = await h.launch({});
        for (const width of [390, 1280]) for (const scheme of ['dark', 'light']) {
            const context = await browser.newContext(), page = await h.openPage(browser, context, { width, height: 900 });
            const theme = BUILTIN_THEMES.find(t => t.id === (scheme === 'light' ? 'paper' : 'vibe'));
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_theme',${JSON.stringify(JSON.stringify({ id: theme.id, variables: theme.variables }))});localStorage.setItem('ov_display',JSON.stringify({scheme:'manual',seasonal:'off',motion:'full'}));` });
            await page.goto(fixture.url);
            await page.evaluate('document.fonts.ready.then(()=>true)');
            const links = await page.evaluate(`Array.from(document.querySelectorAll('.hm-more'), link => {
                // Open the real phone tab and any folded section before measuring its arrow.
                const part = link.closest('.ov-part'), parts = part && part.parentElement;
                if (part) { const radio = [...parts.querySelectorAll(':scope > .ov-parts-r')].find(r => r.value === part.dataset.part); if (radio) radio.click(); }
                for (let node = link.parentElement; node; node = node.parentElement) if (node.tagName === 'DETAILS') node.open = true;
                const label = link.querySelector('.hm-link-label'), glyph = link.querySelector('svg');
                const r = link.getBoundingClientRect(), g = glyph.getBoundingClientRect();
                return { label: label && label.textContent, width: g.width, height: g.height,
                    dy: g.y + g.height/2 - r.y - r.height/2, raw: [...link.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()),
                    trim: label && getComputedStyle(label).textBoxTrim };
            })`);
            assert(links.length >= 6, 'all populated home sections expose their arrow links');
            for (const link of links) {
                assert(link.label && !link.raw, 'words have a separate measurable label cell');
                assert.equal(link.width, 16); assert.equal(link.height, 16);
                assert(Math.abs(link.dy) <= 1, 'glyph cell stays centred beside short and wrapped labels');
                assert.equal(link.trim, 'trim-both', 'font leading does not move the painted label from its cell');
            }
            assert(await page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), 'home links fit both widths');
            await page.close(); await context.dispose();
        }
        console.log('Deals home arrows have equal centred cells beside their labels in both themes and widths');
    } finally { if (browser) await browser.close(); await fixture.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
