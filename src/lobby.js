'use strict';
// Live lobby: who is online and who is looking for a game, plus the list of open tables.
// Everything lives in memory (it is rebuilt as people reconnect after a restart). The server feeds in
// the connections; this module only keeps presence state and builds the snapshot sent to lobby viewers.
const E = require('./engine');

const clean = (n) => String(n || '').replace(/[<>&"'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
const cleanPid = (p) => (typeof p === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(p) ? p : null);

class Lobby {
  constructor(opts = {}) {
    this.mgr = opts.mgr;
    this.now = opts.now || Date.now;
    this.staleMs = opts.staleMs ?? 90000;      // a lobby viewer that has been silent this long is shown as gone
    this.noticeMs = opts.noticeMs ?? 60000;    // do not announce the same person again within this time
    this.members = new Map();                  // connection id -> { id, pid, name, looking, inLobby, seen }
    this.announced = new Map();                // pid or name -> last time "joined the lobby" was announced
  }

  fresh(m) { return this.now() - m.seen <= this.staleMs; }

  // A connection opens (or refreshes) the lobby screen. Returns a short notice for others, or null.
  enter(id, { name, pid, looking } = {}) {
    const nm = clean(name), p = cleanPid(pid);
    let m = this.members.get(id);
    if (!m) { m = { id, pid: p, name: '', looking: false, inLobby: false, seen: 0 }; this.members.set(id, m); }
    const wasListed = m.inLobby && m.name;
    m.pid = p || m.pid; m.name = nm; m.inLobby = true; m.seen = this.now();
    m.looking = !!nm && !!looking;
    if (!nm || wasListed) return null;
    const key = m.pid || nm.toLowerCase(), last = this.announced.get(key);
    this.announced.set(key, this.now());
    if (this.announced.size > 500) for (const [k, t] of this.announced) if (this.now() - t > this.noticeMs) this.announced.delete(k);
    return last === undefined || this.now() - last > this.noticeMs ? nm + ' joined the lobby' : null;
  }

  // Any message from the connection counts as a sign of life. True if it brought the person back from "gone".
  touch(id) {
    const m = this.members.get(id); if (!m) return false;
    const was = this.fresh(m); m.seen = this.now(); return !was && m.inLobby;
  }

  setLooking(id, on) {
    const m = this.members.get(id);
    if (!m || !m.inLobby) throw new Error('Open the lobby first');
    if (!m.name) throw new Error('Enter your name first');
    const was = m.looking; m.looking = !!on; m.seen = this.now();
    return on && !was ? m.name + ' is looking for a game' : null;
  }

  // Leaves the lobby screen (to the home screen or to a table). Looking-for-game is cleared.
  exit(id) { const m = this.members.get(id); if (m) { m.inLobby = false; m.looking = false; } }
  remove(id) { this.members.delete(id); }
  isViewer(id) { const m = this.members.get(id); return !!(m && m.inLobby && this.fresh(m)); }

  // seated: [{ id, pid, name, code, seat }] for connections currently sitting at a table.
  snapshot(seated = [], myId = null) {
    const me = this.members.get(myId), myPid = me && me.pid;
    const byKey = new Map();
    for (const m of this.members.values()) {
      if (!m.inLobby || !m.name || !this.fresh(m)) continue;
      const key = m.pid || 'c' + m.id, prev = byKey.get(key);
      if (prev && prev.at >= m.seen) continue;
      byKey.set(key, { name: m.name, status: m.looking ? 'looking' : 'lobby', me: m.id === myId || (!!myPid && m.pid === myPid), at: m.seen });
    }
    for (const s of seated) {
      const key = s.pid || 't' + s.code + s.seat;
      byKey.set(key, { name: s.name, status: 'table', table: s.code, me: s.id === myId || (!!myPid && s.pid === myPid), at: 0 });
    }
    const rank = { looking: 0, lobby: 1, table: 2 };
    const people = [...byKey.values()].map(({ at, ...p }) => p)
      .sort((a, b) => rank[a.status] - rank[b.status] || a.name.localeCompare(b.name));
    return { people, tables: this.tables() };
  }

  tables() {
    const out = [];
    for (const room of this.mgr.rooms.values()) {
      if (!room.listed) continue;
      const seats = E.SEATS.map((s) => {
        const st = room.seats[s];
        return { seat: s, type: st.type, name: st.type === 'human' ? st.name : '', connected: st.type === 'human' ? !!st.connected : true };
      });
      if (!seats.some((s) => s.type === 'human' && s.connected)) continue; // nobody is there: not a live table
      const free = seats.filter((s) => s.type === 'open').length, bots = seats.filter((s) => s.type === 'bot').length;
      if (!free && !bots) continue;                                           // four people: full
      out.push({ code: room.code, seats, free, bots, started: !!room.board, boardNo: room.boardNo, updated: room.updated });
    }
    out.sort((a, b) => (b.free > 0) - (a.free > 0) || b.updated - a.updated);
    return out.slice(0, 30).map(({ updated, ...t }) => t);
  }
}

module.exports = { Lobby, clean, cleanPid };
