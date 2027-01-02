'use strict';
// Size budgets for openvibe.deals' home page (openvibe-shared/perf-budget): the server as it runs (a
// fresh database), measured without a browser. Budgets sit a little above today's measurement; raising
// one is a decision to state in the commit.
//   node test/perf-budget.test.js
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { measure, check, format } = require('openvibe-shared/perf-budget');

// 2026-11-08: openvibe-shared v4.152.0; CI measured JS 356.6 KB raw / 85.0 KB brotli.
// 2026-11-08: openvibe-shared v4.150.0; CI measured JS 353.9 KB raw / 84.4 KB brotli.
// 2026-11-08: openvibe-shared v4.149.0; CI measured JS 352.9 KB raw / 84.2 KB brotli.
const BUDGETS = {
    htmlRawKB: 95, // 95 openvibe-shared v4.600.0 (2027-01-01: measured 94.8, raised by pin-bump from 91.5); 91.5 (2027-01-01, was 90.5: measured 90.6 with openvibe-shared v4.598.0); 90.5 openvibe-shared v4.576.0 (2026-12-29: measured 90.2, raised by pin-bump from 90); 90 openvibe-shared v4.562.0 (2026-12-28: measured 89.9, raised by pin-bump from 89.5); 89.5 the finished navigation in the first server paint (2026-12-27: measured 89.3, 70.8 before it; 12.8 KB brotli, 10.4 before): Shared's first-paint bar CSS, the drawn mark, place and menu icons, the no-JavaScript list, and the page's own icons drawn on the server; 82.5 openvibe-shared v4.530.0 (2026-12-26: measured 82.2, raised by pin-bump from 81); 81 openvibe-shared v4.492.0 (2026-12-23: measured 80.7, raised by pin-bump from 79.5); 79.5 openvibe-shared v4.479.0 (2026-12-21: measured 79.5, raised by pin-bump from 77); 77 openvibe-shared v4.422.0 (2026-12-13: measured 76.6, raised by pin-bump from 73.5); 73.5 openvibe-shared v4.405.0 (2026-12-11: measured 73.5, raised by pin-bump from 72.5); 72.5 openvibe-shared v4.366.1 (2026-12-06: measured 72.1, raised by pin-bump from 72); 72 openvibe-shared v4.291.0 (2026-11-17: measured 71.6, raised by pin-bump from 66); 66 openvibe-shared v4.285.0 (2026-11-16: measured 65.8, raised by pin-bump from 65.5); 65.5 openvibe-shared v4.256.0 (2026-11-14: measured 65.3, raised by pin-bump from 48); 48 openvibe-shared v4.249.0 (2026-11-14: measured 47.7, raised by pin-bump from 47.5); 47.5 openvibe-shared v4.228.0 (2026-11-12: measured 47.2, raised by pin-bump from 47); 47 openvibe-shared v4.202.0 (2026-11-11: measured 46.7, raised by pin-bump from 46); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 42.4 measured 2026-11-10: the empty home's kit empty state (the measured database is fresh); 41.1 with openvibe-shared 4.66.0: the mark with depth and motion, ov-fx loaded on request (2026-10-31); 40.1 with the short home's pick blocks and folds (2026-10-30); 33.2 with the Part of OpenVibe section (Shared 4.13, 2026-10-26); 29.1 with the curated front page's search, questions (FAQ + JSON-LD) and closing call (2026-10-22); 23.5 before
    htmlBrotliKB: 14.5, // 14.5 openvibe-shared v4.530.0 (2026-12-26: measured 14.1, raised by pin-bump from 14); 14 openvibe-shared v4.479.0 (2026-12-21: measured 13.7, raised by pin-bump from 13.5); 13.5 openvibe-shared v4.422.0 (2026-12-13: measured 13.2, raised by pin-bump from 13); 13 openvibe-shared v4.391.0 (2026-12-10: measured 12.6, raised by pin-bump from 12.5); 12.5 openvibe-shared v4.291.0 (2026-11-17: measured 12.3, raised by pin-bump from 12); 12 openvibe-shared v4.256.0 (2026-11-14: measured 11.8, raised by pin-bump from 10.5); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 8.3 openvibe-shared 4.15 footer: the compact footer opens into the whole one, and the pulse line; 7.1 with the curated front page (6.0 before; 4.5 before the showcase)
    jsFiles: 8, // 8 openvibe-shared v4.583.0 (2026-12-30: measured 8, raised by pin-bump from 7); 7 openvibe-shared v4.576.0 (2026-12-29: measured 7, raised by pin-bump from 6); 6: the signed-out page's passkey enhancement (2026-11-11, related-origin passkeys); 5 before it, with openvibe-shared 2.10's web-runtime.js
    jsRawKB: 394.5, // 394.5: measured 394.1 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 376.4: measured 376.3 KB raw with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 375.1: measured 367.1 with openvibe-shared 4.161.0, plus room for 4.162.0–4.163.0, 2026-11-09
    jsBrotliKB: 94, // 2026-11-11: openvibe-shared 4.190.0 (the site name's dropdown, the footer's online strip, the balances pill); 89.8: measured 89.7 KB brotli with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 89.5: measured 87.5 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
    cssFiles: 6, // 6 openvibe-shared v4.576.0 (2026-12-29: measured 6, raised by pin-bump from 4); 4 openvibe-shared v4.547.0 (2026-12-27: measured 4, raised by pin-bump from 3); 3 on the empty home (deals.css, shared showcase.css and kit.css for the empty state); 2 on every other home
    cssRawKB: 180.5, // 180.5 openvibe-shared v4.600.0 (2027-01-01: measured 180.2, raised by pin-bump from 179.5); 179.5 openvibe-contracts v0.522.0 (2026-12-31: measured 179.3, raised by pin-bump from 179.2); 179.2 device-photo input styling (2026-12-31: measured 179.1 on the six empty-home CSS assets with the pinned serving helpers, 178.8 before); 179 openvibe-shared v4.583.0 (2026-12-30: measured 178.8, raised by pin-bump from 178.5); 178.5 openvibe-shared v4.576.0 (2026-12-29: measured 178.3, raised by pin-bump from 169.5); 169.5 openvibe-shared v4.567.0 (2026-12-29: measured 169.1, raised by pin-bump from 168.5); 168.5 openvibe-shared v4.561.0 (2026-12-28: measured 168.5, raised by pin-bump from 167); 167 the finished first paint's one-representation rule for the bar's optional places (2026-12-27: measured 166.7, 166 before it); 166 openvibe-shared v4.554.0 (2026-12-27: measured 165.9, raised by pin-bump from 165.7); 165.7 the home links' centred arrow cells and their 44 px touch band (2026-12-27: measured 165.7, 165.4 before it); 165.5 openvibe-shared v4.549.0 (2026-12-27: measured 165.4, raised by pin-bump from 164.5); 164.5 openvibe-shared v4.547.0 (2026-12-27: measured 164.4, raised by pin-bump from 138); 138 the views place on every deal (2026-12-26: measured 137.7, 137.5 before it); 137.5 openvibe-shared v4.515.0 (2026-12-24: measured 137.1, raised by pin-bump from 136.5); 136.5 openvibe-shared v4.472.0 (2026-12-19: measured 136.2, raised by pin-bump from 134); 134 openvibe-shared v4.459.0 (2026-12-17: measured 133.6, raised by pin-bump from 133.5); 133.5 openvibe-shared v4.449.0 (2026-12-16: measured 133.1, raised by pin-bump from 133); 133 openvibe-shared v4.444.0 (2026-12-16: measured 132.8, raised by pin-bump from 132.5); 132.5 openvibe-shared v4.439.0 (2026-12-15: measured 132.1, raised by pin-bump from 132); 132 openvibe-shared v4.434.0 (2026-12-14: measured 132, raised by pin-bump from 127.1); 127.1 (2026-12-13: 44 px buttons on a touch screen, note #768; measured 127.1); 126.9 the watches page's folded defaults (2026-12-12: measured 126.8, UI note #644); 126.5 openvibe-shared v4.386.0 (2026-12-09: measured 126.3, raised by pin-bump from 126); 126 the deal page's vote row and folds (2026-12-08: measured 125.1); 124 openvibe-shared v4.366.1 (2026-12-06: measured 124, raised by pin-bump from 122); 122 openvibe-shared v4.350.0 (2026-11-29: measured 121.9, raised by pin-bump from 121.5); 121.5 no-text-arrows-1123 (2026-11-23: measured 121.1, the breadcrumbs' drawn chevron); 120.5 openvibe-shared v4.291.0 (2026-11-17: measured 120.1, raised by pin-bump from 113); 113 openvibe-shared v4.285.0 (2026-11-16: measured 112.8, raised by pin-bump from 111.5); 111.5 openvibe-shared v4.284.0 (2026-11-16: measured 111.4, raised by pin-bump from 109); 109 openvibe-shared v4.259.0 (2026-11-15: measured 108.6, raised by pin-bump from 108.5); 108.5 openvibe-shared v4.256.0 (2026-11-14: measured 108.5, raised by pin-bump from 107.5); 107.5 openvibe-shared v4.249.0 (2026-11-14: measured 107.2, raised by pin-bump from 105.5); 105.5 openvibe-shared v4.248.0 (2026-11-14: measured 105.2, raised by pin-bump from 103); 103 openvibe-shared v4.228.0 (2026-11-12: measured 102.8, raised by pin-bump from 100); 98.7 measured 2026-11-10: kit.css on the empty home; 49.9 with 2026-11-01: category and store tiles (2026-11-01); 48.2 with the pick chips and fold rules (2026-10-30); 45.1 with openvibe-shared 4.48.0 (the site switcher on the mark, the menu's Start tab and quick tools; Kit's touch hit areas and the phone navbar fix, 4.44-4.47.3); 43.3 touch targets on phones (2026-10-29); 38.2 openvibe-shared 4.26.1 (hero visual); 30.4 with Shared 4.13.0 (2026-10-26: account links); 24.2 with the front page's stats, cards, chips and questions (19.0 before)
    cssBrotliKB: 33, // 33 openvibe-shared v4.604.0 (2027-01-02: measured 32.6, raised by pin-bump from 32.5); 32.5 openvibe-shared v4.576.0 (2026-12-29: measured 32.2, raised by pin-bump from 30); 30 the finished first paint's one-representation rule for the bar's optional places (2026-12-27: measured 29.8, 29.5 before it); 29.5 openvibe-shared v4.547.0 (2026-12-27: measured 29.1, raised by pin-bump from 24.5); 24.5 openvibe-shared v4.515.0 (2026-12-24: measured 24.1, raised by pin-bump from 24); 24 openvibe-shared v4.444.0 (2026-12-16: measured 23.6, raised by pin-bump from 23.5); 23.5 openvibe-shared v4.434.0 (2026-12-14: measured 23.5, raised by pin-bump from 23); 23 openvibe-shared v4.386.0 (2026-12-09: measured 22.6, raised by pin-bump from 22.5); 22.5 openvibe-shared v4.366.1 (2026-12-06: measured 22.3, raised by pin-bump from 22); 22 openvibe-shared v4.291.0 (2026-11-17: measured 21.6, raised by pin-bump from 21); 20.2 measured 2026-11-10: kit.css on the empty home; 10.1 with the pick chips and fold rules (2026-10-30); 8.1 openvibe-shared 4.26.1 (hero visual); 6.5 with Shared 4.13.0 (2026-10-26: account links); 5.4 with the front page (2026-10-22); 4.7 with the crowdfunding rules; 1.5 before showcase.css
    externalFiles: 1,   // 0
};

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

(async () => {
    // A database of its own (not the shared dev PGlite in data/pglite, and not whatever the caller's
    // DATABASE_URL names), so the measurement is the server on a fresh database and the run leaves nothing.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-budget-'));
    const pgliteDir = path.join(dir, 'pglite');
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test',
            DATABASE_URL: '', DATABASE_DIRECT_URL: '', VALKEY_URL: '',
            DEALS_PGLITE_DIR: pgliteDir, DEALS_WORKER: 'off', DEALS_IMPORT: 'off',
            OV_SOURCES_INTERNAL_URL: '', EVENTS_URL: '', INDEXNOW_KEY: '',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    const base = `http://127.0.0.1:${port}`;
    try {
        let up = false;
        for (let i = 0; i < 150 && !up; i++) {
            up = await fetch(`${base}/api/health`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up, `the server did not start:\n${stderr}`);
        assert.ok(fs.existsSync(pgliteDir), 'the server did not use the isolated database (DEALS_PGLITE_DIR)');
        const m = await measure({ base });
        const over = check(m, BUDGETS);
        assert.deepStrictEqual(over, [], format(m, over));
        console.log(format(m));
        console.log('perf budget: all checks passed');
    } finally {
        child.kill();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
