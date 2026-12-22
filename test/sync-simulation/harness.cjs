'use strict';
const { stable, clone } = require('./designs.cjs');
const DEVS = ['hub', 'p1', 'p2'];
const stats = {};
const count = (k, n = 1) => (stats[k] = (stats[k] || 0) + n);
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const OPS = ['create', 'add', 'add', 'add', 'add', 'edit', 'edit', 'regen', 'del', 'newThread', 'rename', 'settings', 'delChat'];

// An event list is data, so it can be shrunk by deleting events.
function generate(seed, prof, n = 60) {
  const R2 = rng(seed + 99991);
  const R = rng(seed), ev = [], pick = a => a[Math.floor(R() * a.length)];
  for (let i = 0; i < n; i++) {
    const x = R();
    if (x < 0.50) ev.push({ t: 'op', d: pick(DEVS), op: i < 2 ? 'create' : pick(OPS), a: R(), b: R(), c: R() });
    else if (x < 0.64) ev.push({ t: 'send', d: pick(DEVS.slice(1)) });
    else if (x < 0.92) {
      const f = prof.faults ? pick(['ok', 'ok', 'ok', 'drop', 'dup', 'cut']) : 'ok';
      ev.push({ t: 'net', f, a: prof.faults ? R() : 0, b: R() });
    } else if (prof.restore && x < 0.96) ev.push({ t: R() < 0.5 ? 'backup' : 'restore', d: pick(DEVS) });
    else if (prof.restore && x < 0.98) ev.push({ t: 'clone', d: R() < 0.5 ? 'p1' : 'p2' });
    else ev.push({ t: 'send', d: pick(DEVS.slice(1)) });
    const last = ev[ev.length - 1];
    if (prof.during && (last.t === 'send' || last.t === 'net') && R2() < 0.25) // user types while this step is running
      last.during = { t: 'op', d: null, op: OPS[1 + Math.floor(R2() * (OPS.length - 1))], a: R2(), b: R2(), c: R2() };
    if (prof.imports && R2() < 0.03) ev.push({ t: 'import', d: DEVS[Math.floor(R2() * 3)] });
  }
  return ev;
}

const versions = v => { const s = new Set(); for (const c of Object.values(v)) for (const t of c.threads) for (const m of t.msgs) s.add(m.ver); return s; };

// Runs one trace. The ledger below never looks inside design state: only at views and at which packets arrived.
function run(make, events, narrate, opt = {}) {
  const D = make(), S = {}, K = {}, bak = {}, net = [];
  let uid = 0, n = 0, clk = 0;
  const skew = { hub: 0, p1: 40, p2: -40 };
  let pending = null;
  const ctx = { uid: () => 'r' + String(++uid).padStart(5, '0'), clock: d => ++clk + skew[d], yield: () => { if (pending) { const e = pending; pending = null; doOp(e); share(); } } };
  const mustF = new Map(), acted = []; // whole chat versions (design V)
  const fps = d => Object.entries(D.view(S[d])).map(([id, c]) => [stable(c), id]);
  const holdWhole = d => { if (D.whole) for (const [f, id] of fps(d)) mustF.set(f, id); };
  for (const d of DEVS) { S[d] = D.init(); K[d] = new Set(); }
  const must = new Set();
  let kills = []; // versions the current user action deletes or replaces
  const ops = []; // {id, chat, dev, del, known:Set}
  const say = s => narrate && narrate.push(s);
  const share = () => { // a version held by two devices has been synced
    const vs = DEVS.map(d => versions(D.view(S[d])));
    vs.forEach((a, i) => { for (const v of a) if (vs.some((b, j) => i !== j && b.has(v))) must.add(v); });
  };

  function doOp(e) {
    kills = [];
    const d = e.d, s = S[d], v = D.view(s), ids = opt.noCopyOps ? Object.keys(v).filter(x => !x.includes('~')) : Object.keys(v);
    if (e.op === 'create' && ids.filter(x => !x.includes('~')).length >= 3) return;
    count('user ops');
    const note = (chat, del) => {
      const o = { id: 'o' + ops.length, chat, dev: d, del, kills, known: new Set(K[d]) }; ops.push(o); K[d].add(o.id);
      if (!D.whole) return;
      o.traceless = del && !s.meta[chat];
      if (v[chat]) acted.push([stable(v[chat]), o.id]);
      const now = D.view(s)[chat]; if (now) mustF.set(stable(now), chat);
    };
    if (e.op === 'create') { const id = 'c' + ++n; D.create(s, ctx, d, id, 'T' + n); note(id); say(`${d}: create ${id}`); return; }
    if (!ids.length) return;
    const id = ids[Math.floor(e.a * ids.length)], c = v[id];
    const ti = e.b < 0.7 ? 0 : Math.floor((e.b - 0.7) / 0.3 * c.threads.length), th = c.threads[ti];
    const i = Math.floor(e.c * th.msgs.length), k = ++n, w = `${d}: ${e.op} ${id}`;
    switch (e.op) {
      case 'add': D.add(s, ctx, d, id, th, 'm' + k, 'v' + k); say(`${w} thread#${ti} +v${k}`); break;
      case 'edit': if (!th.msgs.length) return; kills.push(th.msgs[i].ver); D.edit(s, ctx, d, id, th, i, 'v' + k); say(`${w} thread#${ti} ${th.msgs[i].ver}->v${k}`); break;
      case 'del': if (!th.msgs.length) return; kills.push(th.msgs[i].ver); D.del(s, ctx, d, id, th, i); say(`${w} thread#${ti} -${th.msgs[i].ver}`); break;
      case 'regen': if (!th.msgs.length) return; kills.push(th.msgs.at(-1).ver); D.regen(s, ctx, d, id, th, 'm' + k, 'v' + k); say(`${w} thread#${ti} ${th.msgs.at(-1).ver}=>v${k}`); break;
      case 'newThread': if (!c.threads[0].msgs.length) return; D.newThread(s, ctx, d, id, id + '/' + k); say(w); break;
      case 'rename': D.rename(s, ctx, d, id, 'T' + k); say(`${w} T${k}`); break;
      case 'settings': D.settings(s, ctx, d, id, 'S' + k); say(`${w} S${k}`); break;
      case 'delChat': for (const t of c.threads) for (const m of t.msgs) kills.push(m.ver); D.delChat(s, ctx, d, id); say(w); break;
    }
    note(id, e.op === 'delChat'); count('op ' + e.op);
  }
  const onDevice = d => { holdWhole(d); versions(D.view(S[d])).forEach(v => must.add(v)); }; // "existed on a device when it synced"
  const send = d => { say(`${d}: send sync request`); const k = new Set(K[d]); const body = D.request(S[d], ctx); onDevice(d); net.push({ dir: 'req', d, body, k }); };
  function deliver(e) {
    if (!net.length) return;
    const idx = Math.floor(e.a * net.length), p = net[idx];
    if (e.f !== 'dup') net.splice(idx, 1);
    const name = (p.dir === 'req' ? `request ${p.d}->hub` : `response hub->${p.d}`);
    count('packet ' + e.f);
    if (e.f === 'drop') return say(`net: LOSE ${name}`);
    const body = clone(p.body);
    const h = p.dir === 'req' ? D.hubHandle(S.hub, body, ctx) : null;
    const writes = h ? h.writes : D.phoneApply(S[p.d], body, ctx);
    const upto = e.f === 'cut' ? Math.floor(e.b * writes.length) : writes.length;
    say(`net: ${e.f === 'dup' ? 'deliver (and keep a duplicate of) ' : ''}${name}${e.f === 'cut' ? `, receiver KILLED after ${upto}/${writes.length} writes` : ''}`);
    const arrive = chat => { for (const x of p.k) if (ops.some(o => o.id === x && o.chat === chat)) K[h ? 'hub' : p.d].add(x); };
    for (let i = 0; i < upto; i++) { writes[i].result = writes[i](); if (writes[i].chat) { const applied = writes[i].result; if (applied !== false) arrive(writes[i].chat); } ctx.yield(); }
    const dest = h ? 'hub' : p.d;
    if (e.f !== 'cut' && !D.whole) for (const x of p.k) K[dest].add(x);
    if (h && e.f !== 'cut') onDevice('hub');
    if (h && e.f !== 'cut') net.push({ dir: 'resp', d: p.d, body: h.response(), k: new Set(K.hub) });
  }
  function wiped(d, imported) { // a restore/clone physically discards that device's state; excuse only what nobody else holds
    if (!imported) for (let i = net.length - 1; i >= 0; i--) if (d === 'hub' || net[i].d === d) net.splice(i, 1); // a restore kills the app, so its connections die with it
    const held = new Set(); for (const x of DEVS) for (const v of versions(D.view(S[x]))) held.add(v);
    for (const v of must) if (!held.has(v)) must.delete(v);
    if (D.whole) { const hf = new Set(DEVS.flatMap(x => fps(x).map(y => y[0]))); for (const f of mustF.keys()) if (!hf.has(f)) mustF.delete(f); }
  }
  // Copying state that holds never-committed content (clone, restore) creates a second unrelated line of that chat.
  // Design V cannot tell these apart, so the ledger counts it as a user action that brings the chat back.
  function uncommitted(state, dev) {
    if (!D.whole) return;
    for (const id of Object.keys(state.chats)) if (D.dirty(state, id)) ops.push({ id: 'o' + ops.length, chat: id, dev, del: false, imp: true, kills: [], known: new Set() });
  }
  for (const e of events) {
    pending = e.during ? { ...e.during, d: e.during.d || e.d || null } : null;
    if (pending && !pending.d) pending.d = DEVS[Math.floor(pending.a * 997) % 3];
    if (e.t === 'op') doOp(e);
    else if (e.t === 'import') {
      if (!D.importChat || !bak[e.d]) continue;
      share(); const before = D.view(S[e.d]);
      for (const [id, content] of Object.entries(bak[e.d].s.chats)) {
        if (stable(D.view(bak[e.d].s)[id]) === stable(before[id])) continue;
        // importing over a chat is an explicit user replacement of the version on THIS device
        const gone = before[id] ? [...versions({ x: before[id] })] : [];
        const elsewhere = before[id] && DEVS.some(x => x !== e.d && Object.values(D.view(S[x])).some(c => stable(c) === stable(before[id])));
        if (before[id] && !elsewhere) acted.push([stable(before[id]), 'import']); // a version others hold must survive an import
        D.importChat(S[e.d], id, content); count('chat imported');
        const kept = versions(D.view(S[e.d]));
        const o = { id: 'o' + ops.length, chat: id, dev: e.d, del: false, imp: true, kills: elsewhere ? [] : gone.filter(v => !kept.has(v)), known: new Set(K[e.d]) }; ops.push(o); K[e.d].add(o.id);
      }
      say(`${e.d}: IMPORT backup file (content only)`); wiped(e.d, true);
    }
    else if (e.t === 'send') send(e.d);
    else if (e.t === 'net') deliver(e);
    else if (e.t === 'backup') { count('backup'); share(); bak[e.d] = { s: clone(S[e.d]), k: new Set(K[e.d]) }; say(`${e.d}: BACKUP`); }
    else if (e.t === 'restore') { if (!bak[e.d]) continue; share(); count('restore'); S[e.d] = clone(bak[e.d].s); K[e.d] = new Set(bak[e.d].k); uncommitted(S[e.d], e.d); say(`${e.d}: RESTORE backup`); wiped(e.d); }
    else if (e.t === 'clone') { const o = e.d === 'p1' ? 'p2' : 'p1'; share(); count('clone'); S[e.d] = clone(S[o]); uncommitted(S[o], e.d); K[e.d] = new Set(K[o]); say(`${e.d}: replaced by CLONE of ${o}`); wiped(e.d); }
    ctx.yield(); // nothing was running: the typing happens right after
    share();
  }
  net.length = 0;
  say('-- quiescence: faults off, full syncs --');
  const round = () => { for (const d of ['p1', 'p2']) { send(d); deliver({ f: 'ok', a: 0 }); deliver({ f: 'ok', a: 0 }); share(); } };
  round(); round(); round();
  const snap = () => DEVS.map(d => stable(D.view(S[d])));
  const a = snap(); round(); round(); const b = snap();
  const fail = (inv, msg) => ({ inv, msg });
  if (stable(a) !== stable(b)) return fail('I3', 'extra syncs changed state');
  if (new Set(b).size > 1) return fail('I2', 'devices differ: ' + DEVS.map((d, i) => d + '=' + brief(D.view(S[d]))).join('  '));
  const killed = new Set(ops.filter(o => K.hub.has(o.id)).flatMap(o => o.kills));
  for (const d of DEVS) {
    const have = versions(D.view(S[d]));
    for (const v of must) if (!killed.has(v) && !have.has(v)) return fail('I1', `${v} was synced, never deleted/replaced by a user, and is unreadable on ${d}; ${d}=${brief(D.view(S[d]))}`);
  }
  const final = D.view(S.hub);
  const survived = ops.filter(o => K.hub.has(o.id) || (D.whole && o.imp)); // actions wiped by a restore before reaching anyone never happened
  if (D.whole) {
    const readable = new Set(Object.values(final).map(c => stable(c)));
    const used = new Set(acted.map(x => x[0]));
    for (const [f, id] of mustF) if (!readable.has(f) && !used.has(f))
      return fail('I6', `whole version of ${id} is gone and no user changed it: ${brief({ [id]: JSON.parse(f) })} title=${JSON.parse(f).title}; final=${brief(final)}`);
    const fam = {};
    for (const [id, c] of Object.entries(final)) if (id.includes('~')) (fam[id.split('~')[0]] ||= []).push([id, c]);
    for (const [root, l] of Object.entries(fam)) {
      const mine = ops.filter(o => o.chat.split('~')[0] === root); // a restore can erase one side of a real clash after the copy was made
      const conc = mine.filter(x => x.imp || mine.some(y => y !== x && !x.known.has(y.id) && !y.known.has(x.id))).length;
      if (l.length > conc) return fail('I4', `${root} has ${l.length} copies for ${conc} concurrent actions`);
      const quiet = l.filter(([id]) => !ops.some(o => o.chat === id)).map(([, c]) => stable(c));
      if (new Set(quiet).size !== quiet.length) return fail('I4', `${root} has two identical copies: ${brief(final)}`);
    }
    for (const l of Object.values(fam)) count('copies', l.length);
  }
  for (const [id, c] of Object.entries(final)) {
    const mine = survived.filter(o => o.chat === id);
    const dead = !D.moved?.has(id) && mine.find(o => o.del && !o.traceless && mine.every(x => x.del || o.known.has(x.id)));
    if (dead) return fail('I5', `${id} was deleted on ${dead.dev} with no unseen edit, but exists`);
    const concurrent = mine.filter(x => mine.some(y => y !== x && !x.known.has(y.id) && !y.known.has(x.id))).length;
    const copies = c.threads.filter(t => t.copy).length;
    if (copies > concurrent) return fail('I4', `${id} has ${copies} conflict copies for ${concurrent} concurrent user actions`);
    for (const t of c.threads) if (new Set(t.msgs.map(m => m.mid)).size !== t.msgs.length) return fail('I4', 'message repeated inside one thread');
  }
  for (const c of Object.values(final)) count('conflict copies at end', c.threads.filter(t => t.copy).length);
  count('chats deleted and revived by an edit', Object.keys(final).filter(id => ops.some(o => o.chat === id && o.del)).length);
  return null;
}
const brief = v => Object.entries(v).map(([id, c]) => id + '{' + c.threads.map(t => (t.isCur ? '*' : t.copy ? '~' : '') + '[' + t.msgs.map(m => m.ver) + ']').join(' ') + '}').join(' ') || '(empty)';

function shrink(make, events, inv) {
  let ev = events.slice();
  const bad = e => { try { return run(make, e)?.inv === inv; } catch { return false; } };
  for (let size = Math.floor(ev.length / 2); size >= 1; size = Math.floor(size / 2))
    for (let again = true; again;) { again = false; for (let i = 0; i < ev.length; i += size) { const t = ev.slice(0, i).concat(ev.slice(i + size)); if (bad(t)) { ev = t; again = true; break; } } }
  return ev;
}
module.exports = { generate, run, shrink, rng, stats };
