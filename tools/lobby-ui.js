// Headless mobile check of the lobby screen with three phones: Anna, Ben, Cleo. Saves screenshots/lobby.png.
// Usage: node tools/lobby-ui.js   (set CHROME=/path/to/chrome if playwright's own browser is not installed)
const { chromium, devices } = require('playwright');
const { startServer } = require('../server');
const out = __dirname + '/../screenshots/';
const assert = require('node:assert/strict');
(async () => {
  const srv = await startServer({ port: 0, dataFile: null, botDelay: 250, bidDelay: 200, trickPause: 600, lobbyDelay: 20 });
  const base = 'http://localhost:' + srv.port;
  const browser = await chromium.launch(process.env.CHROME || require('fs').existsSync('/usr/bin/google-chrome') ? { executablePath: process.env.CHROME || '/usr/bin/google-chrome' } : {});
  const phone = async (name) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: devices['iPhone 13'].userAgent });
    await ctx.addInitScript(() => localStorage.setItem('bridge.introSeen', '1'));
    const page = await ctx.newPage();
    page.on('pageerror', (e) => { console.error('PAGE ERROR', e.message); process.exitCode = 1; });
    await page.goto(base + '/');
    await page.fill('#nameInput', name);
    await page.evaluate((n) => localStorage.setItem('bridge.name', n), name);
    await page.click('#lobbyBtn');
    await page.waitForSelector('#lobby.active');
    return { ctx, page };
  };
  const text = (p, sel) => p.$$eval(sel, (els) => els.map((e) => e.innerText.replace(/\s+/g, ' ').trim()));
  const A = await phone('Anna'), B = await phone('Ben'), C = await phone('Cleo');
  await C.page.waitForFunction(() => document.querySelectorAll('#lbPeople li.lobby, #lbPeople li.looking').length === 3);
  // Ben says he wants to play
  await B.page.click('#lbLook');
  await C.page.waitForSelector('#lbPeople li.looking');
  assert.match((await text(C.page, '#lbPeople li.looking'))[0], /Ben.*Looking for a game/);
  // Anna creates a table for four people from the lobby
  await A.page.click('#lbNewToggle');
  await A.page.click('#lbOpenSeg button[data-v="all"]');
  await A.page.click('#lbCreate');
  await A.page.waitForSelector('#table.active');
  await C.page.waitForSelector('#lbTables .lb-table');
  assert.equal((await C.page.$$('#lbTables .seat-btn.open')).length, 3);
  assert.match((await text(C.page, '#lbPeople li.table'))[0], /Anna.*At table/);
  await C.page.waitForTimeout(3000); // let the "is looking for a game" notice fade
  await C.page.screenshot({ path: out + 'lobby.png' });
  // Ben taps a free seat: one tap, he is at the table
  await B.page.click('#lbTables .seat-btn.open >> nth=0');
  await B.page.waitForSelector('#table.active');
  await C.page.waitForFunction(() => document.querySelectorAll('#lbTables .seat-btn.open').length === 2);
  assert.match((await text(C.page, '#lbPeople li.table')).join('|'), /Ben.*At table/);
  assert.equal((await C.page.$$('#lbPeople li.looking')).length, 0);
  // Ben closes his tab: presence clears for Cleo
  await B.ctx.close();
  await C.page.waitForFunction(() => !/Ben/.test(document.getElementById('lbPeople').innerText), null, { timeout: 8000 });
  // Anna leaves her table from the menu and lands back in the lobby
  await A.page.click('#menuBtn');
  A.page.once('dialog', (d) => d.accept());
  await A.page.click('[data-a="leave"]');
  await A.page.waitForSelector('#lobby.active');
  // home screen shows the live summary
  await C.page.click('#lbBack');
  await C.page.waitForSelector('#home.active');
  await C.page.waitForFunction(() => /online/.test(document.getElementById('lobbyHint').textContent));
  console.log('lobby UI OK; hint =', (await text(C.page, '#lobbyHint'))[0]);
  await browser.close(); await srv.close(); process.exit(process.exitCode || 0);
})().catch((e) => { console.error('lobby UI FAILED', e); process.exit(1); });
