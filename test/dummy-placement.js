'use strict';
// Dummy placement at phone size (v1.4.1): the dummy keeps its real seat relative to the viewer.
// Across the top only when the viewer's side is declaring and the viewer plays dummy (viewer is
// declarer, or dummy running a computer declarer's cards); defenders see dummy on the left or right,
// on the same side as that seat's name plate.
// Usage: node test/dummy-placement.js   (needs playwright + Chrome; set CHROME=/path/to/chrome)
const { chromium, devices } = require('playwright');
const { startServer } = require('../server');
const E = require('../src/engine');
const WebSocket = require('ws');
const fs = require('fs');

const REL = ['bottom', 'left', 'top', 'right'];
const rel = (you, seat) => REL[(E.SEATS.indexOf(seat) - E.SEATS.indexOf(you) + 4) % 4];
let failures = 0;
function check(cond, msg) { if (cond) console.log('  ok   ' + msg); else { failures++; console.log('  FAIL ' + msg); } }

function wsClient(url) {
  const ws = new WebSocket(url);
  const c = { msgs: [], waiters: [] };
  ws.on('message', (d) => { const m = JSON.parse(d); c.msgs.push(m); for (const w of c.waiters.splice(0)) w(); });
  c.send = (m) => ws.send(JSON.stringify(m));
  c.wait = (pred) => new Promise((res) => { const chk = () => { const m = c.msgs.find(pred); if (m) res(m); else c.waiters.push(chk); }; chk(); });
  return new Promise((r) => ws.on('open', () => r(c)));
}
function setPlay(room, declarer) {
  const b = room.board, nx = E.nextSeat;
  b.phase = 'play';
  b.auction = [declarer, nx(declarer), nx(nx(declarer)), nx(nx(nx(declarer)))].map((s, i) => ({ seat: s, call: i ? 'P' : '3N' }));
  b.contract = { level: 3, strain: 'N', doubled: 0, declarer };
  b.hands = JSON.parse(JSON.stringify(b.original));
  b.tricks = []; b.trickComplete = false; b.result = null;
  const leader = nx(declarer), card = b.hands[leader][0];
  b.trick = [{ seat: leader, card }];
  b.hands[leader] = b.hands[leader].filter((c) => c !== card);
  b.turn = nx(leader);
}
const readDummy = (p) => p.evaluate(() => {
  const da = document.getElementById('dummyArea');
  const plates = {};
  for (const pos of ['left', 'top', 'right', 'bottom']) { const el = document.querySelector('#plate-' + pos + ' .seat'); plates[pos] = el ? el.textContent : ''; }
  const cards = [...da.querySelectorAll('.card')].map((c) => c.getBoundingClientRect());
  return { you: window.__bridge.view.you, shown: da.classList.contains('show'), pos: da.dataset.pos || '', seat: da.dataset.seat || '', plates,
    clipped: cards.filter((r) => r.left < 0 || r.right > innerWidth).length, minCardW: cards.length ? Math.min(...cards.map((r) => r.width)) : 0 };
});

(async () => {
  const srv = await startServer({ port: 0, dataFile: null, botDelay: 1e9, bidDelay: 1e9, trickPause: 1e9 });
  const chrome = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((f) => fs.existsSync(f));
  const browser = await chromium.launch(chrome ? { executablePath: chrome } : {});
  const base = `http://localhost:${srv.port}`;
  async function open(code, tok, vp = { width: 390, height: 844 }) {
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: devices['iPhone 13'].userAgent });
    await ctx.addInitScript(([code, tok]) => { localStorage.setItem('bridge.introSeen', '1'); localStorage.setItem('bridge.tokens', JSON.stringify({ [code]: tok })); localStorage.setItem('bridge.tips', '0'); }, [code, tok]);
    const p = await ctx.newPage();
    await p.goto(base + '/?r=' + code);
    await p.waitForFunction(() => window.__bridge.view && window.__bridge.view.board);
    return p;
  }

  // four humans at one table
  const c0 = await wsClient(`ws://localhost:${srv.port}/ws`);
  c0.send({ t: 'create', name: 'S', seat: 'S', partner: 'open', opponents: 'open' });
  const j = await c0.wait((m) => m.t === 'joined');
  const room = srv.mgr.get(j.code);
  const toks = { S: j.token };
  for (const s of ['N', 'E', 'W']) toks[s] = srv.mgr.sit(room, s, s).token;
  const pages = {};
  for (const s of E.SEATS) pages[s] = await open(j.code, toks[s]);

  for (const declarer of E.SEATS) {
    setPlay(room, declarer); srv.mgr.changed(room);
    await pages.S.waitForTimeout(400);
    const dummy = E.partnerOf(declarer);
    for (const you of E.SEATS) {
      const d = await readDummy(pages[you]);
      const expected = you === dummy ? '' : rel(you, dummy);
      check(d.pos === expected && d.shown === !!expected, `declarer ${declarer}, dummy ${dummy}, viewer ${you}: dummy ${expected || 'not shown (you are dummy)'}${d.pos === expected ? '' : `, got ${d.pos || 'hidden'}`}`);
      if (expected) {
        check(d.seat === dummy, `  shows ${dummy}'s cards`);
        check(d.plates[expected] === dummy, `  same side as ${dummy}'s name plate (${expected})`);
        check(d.clipped === 0, '  no dummy card clipped by the screen edge');
      }
      if (you === declarer) check(d.pos === 'top', '  declarer sees dummy across');
    }
  }

  // declarer can still tap dummy's cards
  setPlay(room, 'S'); srv.mgr.changed(room);
  await pages.S.waitForTimeout(400);
  const legal = await pages.S.evaluate(() => window.__bridge.view.board.legalCards);
  const turn = room.board.turn;
  if (turn === 'N' && legal.length) {
    const n0 = room.board.hands.N.length;
    await pages.S.click(`#dummyArea .card.legal[data-card="${legal[0]}"]`, { position: { x: 8, y: 12 } });
    await pages.S.waitForTimeout(400);
    check(room.board.hands.N.length === n0 - 1, 'declarer South plays a dummy card by tapping it at the top');
  } else console.log('  (skipped tap: dummy not on turn)');

  // end of hand: dummy area hidden for everyone
  room.board.phase = 'done'; room.board.turn = null; room.board.trick = [];
  room.board.result = { passedOut: false, tricks: 9, score: 400, nsScore: 400, made: true, diff: 0 };
  srv.mgr.changed(room);
  await pages.S.waitForTimeout(400);
  for (const s of E.SEATS) check(!(await readDummy(pages[s])).shown, `end of hand: no dummy area for viewer ${s}`);

  // narrow phone
  const small = await open(j.code, toks.E, { width: 320, height: 568 });
  setPlay(room, 'S'); srv.mgr.changed(room);
  await small.waitForTimeout(400);
  const ds = await readDummy(small);
  check(ds.pos === rel('E', 'N') && ds.clipped === 0 && ds.minCardW >= 26, `320px phone: viewer E sees dummy N on the ${rel('E', 'N')}, cards ${Math.round(ds.minCardW)}px wide, none clipped`);

  await browser.close(); await srv.close();
  console.log(failures ? `dummy placement: ${failures} FAILED` : 'dummy placement: all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
