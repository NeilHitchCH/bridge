'use strict';
// Live lobby, end to end over real WebSockets: three clients (Anna, Ben, Cleo) and a server.
// Presence shows, the looking-for-game toggle shows, a table is created, someone takes a seat,
// presence clears on disconnect, and a client that goes quiet times out.
// Usage: node test/lobby.js   (starts its own server on a random port)
const WebSocket = require('ws');
const assert = require('node:assert/strict');

function client(url, label) {
  const ws = new WebSocket(url);
  const c = { ws, label, lobby: null, notes: [], errors: [], view: null, seat: null, code: null, token: null, waiters: [] };
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.t === 'lobby') c.lobby = m;
    if (m.t === 'lobbyNote') c.notes.push(m.text);
    if (m.t === 'state') c.view = m.view;
    if (m.t === 'joined') { c.code = m.code; c.seat = m.seat; c.token = m.token; }
    if (m.t === 'error') c.errors.push(m.message);
    for (const w of c.waiters.slice()) if (w.pred(m, c)) { c.waiters.splice(c.waiters.indexOf(w), 1); w.res(m); }
  });
  c.send = (m) => ws.send(JSON.stringify(m));
  // wait until the latest lobby view satisfies pred (also checks the state we already have)
  c.until = (pred, ms = 5000) => new Promise((res, rej) => {
    if (c.lobby && pred(c.lobby)) return res(c.lobby);
    const t = setTimeout(() => rej(new Error(label + ': timeout waiting for lobby state; last = ' + JSON.stringify(c.lobby))), ms);
    c.waiters.push({ pred: (m) => m.t === 'lobby' && pred(m), res: (m) => { clearTimeout(t); res(m); } });
  });
  c.waitMsg = (type, ms = 5000) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(label + ': timeout waiting for ' + type)), ms); c.waiters.push({ pred: (m) => m.t === type, res: (m) => { clearTimeout(t); res(m); } }); });
  c.open = new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  return c;
}
const person = (L, name) => L.people.find((p) => p.name === name);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { startServer } = require('../server');
  const srv = await startServer({ port: 0, dataFile: null, botDelay: 5, bidDelay: 5, trickPause: 20, playMs: 60, lobbyDelay: 10, lobbyStaleMs: 1500, lobbySweepMs: 200 });
  const url = `ws://127.0.0.1:${srv.port}/ws`;
  const A = client(url, 'Anna'), B = client(url, 'Ben'), C = client(url, 'Cleo');
  await Promise.all([A.open, B.open, C.open]);
  const checks = [];
  const ok = (name) => checks.push(name);

  // 1. presence: names show with status "lobby"; an unnamed viewer sees the lobby but is not listed
  A.send({ t: 'lobby', name: 'Anna', pid: 'anna-device-1' });
  await A.until((L) => person(L, 'Anna'));
  assert.equal(person(A.lobby, 'Anna').status, 'lobby');
  assert.equal(person(A.lobby, 'Anna').me, true);
  C.send({ t: 'lobby', name: '', pid: 'cleo-device-1' });
  B.send({ t: 'lobby', name: 'Ben', pid: 'ben-device-1' });
  await A.until((L) => person(L, 'Ben'));
  await C.until((L) => person(L, 'Anna') && person(L, 'Ben'));
  assert.equal(C.lobby.people.length, 2, 'an unnamed viewer must not be listed');
  assert.equal(person(C.lobby, 'Ben').me, false);
  assert.ok(A.notes.includes('Ben joined the lobby'), 'Anna gets a join notice: ' + A.notes);
  assert.ok(!B.notes.includes('Ben joined the lobby'), 'nobody is told about themselves');
  ok('presence and join notice');

  // 2. looking for a game
  B.send({ t: 'lobbyLooking', on: true });
  await A.until((L) => person(L, 'Ben') && person(L, 'Ben').status === 'looking');
  assert.equal(A.lobby.people[0].name, 'Ben', 'people who are looking are listed first');
  assert.ok(A.notes.includes('Ben is looking for a game'));
  B.send({ t: 'lobbyLooking', on: false });
  await A.until((L) => person(L, 'Ben').status === 'lobby');
  B.send({ t: 'lobbyLooking', on: true });
  await A.until((L) => person(L, 'Ben').status === 'looking');
  C.send({ t: 'lobbyLooking', on: true }); // no name yet
  await C.waitMsg('error');
  ok('looking-for-game toggle');

  // 3. create a table from the lobby: listed, partner free, computer opponents
  A.send({ t: 'create', name: 'Anna', seat: 'S', partner: 'open', opponents: 'bot', listed: true, system: 'sayc' });
  await A.waitMsg('joined');
  const code = A.code;
  const T = await B.until((L) => L.tables.find((t) => t.code === code));
  const tab = T.tables.find((t) => t.code === code);
  assert.equal(tab.free, 1); assert.equal(tab.bots, 2);
  assert.deepEqual(tab.seats.map((s) => s.type).sort(), ['bot', 'bot', 'human', 'open']);
  assert.equal(tab.seats.find((s) => s.seat === 'S').name, 'Anna');
  assert.equal(tab.seats.find((s) => s.seat === 'N').type, 'open');
  assert.ok(!JSON.stringify(tab).includes('token'), 'tokens never go into the lobby');
  // Anna is at a table now: her status changes and she is shown only once
  await B.until((L) => person(L, 'Anna') && person(L, 'Anna').status === 'table' && person(L, 'Anna').table === code);
  assert.equal(B.lobby.people.filter((p) => p.name === 'Anna').length, 1);
  ok('table created and listed');

  // a private (home-screen) table is not listed
  const D = client(url, 'Dora'); await D.open;
  D.send({ t: 'create', name: 'Dora', seat: 'S', partner: 'open' });
  await D.waitMsg('joined');
  await sleep(100);
  assert.ok(!B.lobby.tables.some((t) => t.code === D.code), 'private table must not be listed');
  ok('private tables stay private');

  // 4. Ben takes the free seat with one message; the game starts; the table leaves the "free" list
  B.send({ t: 'take', code, seat: 'N', name: 'Ben', token: undefined });
  await B.waitMsg('joined');
  assert.equal(B.seat, 'N');
  await C.until((L) => person(L, 'Ben') && person(L, 'Ben').status === 'table');
  assert.equal(C.lobby.tables.find((t) => t.code === code).free, 0);
  assert.ok(!C.lobby.people.some((p) => p.status === 'looking'), 'looking is cleared once seated');
  // a taken seat cannot be taken twice
  C.send({ t: 'lobby', name: 'Cleo', pid: 'cleo-device-1' });
  C.send({ t: 'take', code, seat: 'N', name: 'Cleo' });
  await C.waitMsg('error');
  assert.equal(C.seat, null);
  // Cleo may take over a computer seat
  C.send({ t: 'take', code, seat: 'E', name: 'Cleo' });
  await C.waitMsg('joined');
  assert.equal(C.seat, 'E');
  await A.until(() => true);
  await sleep(60);
  assert.equal(A.view.seats.find((s) => s.seat === 'E').name, 'Cleo', 'the table sees the new player');
  ok('one-tap join (free seat and computer seat), no double booking');

  // 5. the owner can hide the table from the lobby; a non-owner cannot
  C.send({ t: 'setListed', on: false });
  await C.waitMsg('error');
  const L2 = client(url, 'Watcher'); await L2.open;
  L2.send({ t: 'lobby', name: 'Watcher', pid: 'watcher-pid-1' });
  await L2.until((L) => L.people.length >= 3);
  await sleep(50);
  A.send({ t: 'setListed', on: false });
  await sleep(100);
  assert.ok(!L2.lobby.tables.some((t) => t.code === code), 'unlisted table disappears');
  A.send({ t: 'setListed', on: true });
  await sleep(100);
  ok('owner-only lobby listing toggle');

  // 6. disconnect clears presence (and Ben's table seat shows as gone from the people list)
  C.ws.close();
  await L2.until((L) => !person(L, 'Cleo'));
  B.ws.close();
  await L2.until((L) => !person(L, 'Ben'));
  ok('presence clears on disconnect');

  // 7. quiet lobby viewers time out, and come back when they send anything again
  const E = client(url, 'Eve'); await E.open;
  E.send({ t: 'lobby', name: 'Eve', pid: 'eve-device-1' });
  await L2.until((L) => person(L, 'Eve'));
  for (let i = 0; i < 5; i++) { await sleep(400); L2.send({ t: 'ping' }); } // Watcher keeps pinging, Eve is silent
  await L2.until((L) => !person(L, 'Eve') && person(L, 'Watcher'), 4000);
  E.send({ t: 'ping' });
  await L2.until((L) => person(L, 'Eve'));
  ok('quiet viewers time out and return on activity');

  // 8. leaving the lobby screen removes the person; same device in two tabs is listed once
  const E2 = client(url, 'Eve2'); await E2.open;
  E2.send({ t: 'lobby', name: 'Eve', pid: 'eve-device-1' });
  await sleep(100);
  assert.equal(L2.lobby.people.filter((p) => p.name === 'Eve').length, 1, 'two tabs of one device show once');
  E2.ws.close();
  E.send({ t: 'lobbyLeave' });
  await L2.until((L) => !person(L, 'Eve'));
  ok('leave lobby / one entry per device');

  // 9. HTTP summary for the home screen, and the existing join-by-code flow still works
  const sum = await (await fetch(`http://127.0.0.1:${srv.port}/api/lobby`)).json();
  assert.ok(sum.online >= 1 && typeof sum.looking === 'number' && typeof sum.tables === 'number');
  const J = client(url, 'Joiner'); await J.open;
  J.send({ t: 'join', code: D.code });
  await J.waitMsg('state');
  J.send({ t: 'sit', seat: 'N', name: 'Joiner' });
  await J.waitMsg('joined');
  assert.equal(J.seat, 'N');
  ok('join by code still works');

  console.log('lobby test OK:', checks.join('; '));
  for (const c of [A, D, J, L2, E]) try { c.ws.close(); } catch {}
  await srv.close();
  process.exit(0);
}
main().catch((e) => { console.error('lobby test FAILED:', e.stack || e.message); process.exit(1); });
