'use strict';
// Two sync designs behind one interface.
// State is plain JSON. ctx = {uid(state,dev), clock(dev)}.
const J = x => JSON.stringify(x), clone = x => JSON.parse(J(x));
const sorted = o => Object.keys(o).sort();
const stable = x => Array.isArray(x) ? '[' + x.map(stable).join() + ']' : x && typeof x === 'object'
  ? '{' + sorted(x).map(k => J(k) + ':' + stable(x[k])).join() + '}' : J(x);

// ---------------------------------------------------------------- final design: versioned entries + grow-only sets
// chat = {e:{rev:entry}, dead:{rev:1}, gone:{rev:1}}  entry = {k:'m'|'title'|'set'|'cur'|'touch', rank, ...}
function causal(flags = {}) {
  const live = (c, k) => sorted(c.e).filter(r => c.e[r].k === k && !c.dead[r]);
  const ord = c => (a, b) => (c.e[a].rank ?? 1e12) - (c.e[b].rank ?? 1e12) || (a < b ? -1 : 1);
  const reg = (c, k) => { const l = live(c, k).sort(ord(c)); return l.length ? c.e[l[0]].val : null; };
  const hidden = c => Object.keys(c.e).every(r => c.gone[r]);

  function paths(c, tid) {
    const mids = {};
    for (const r of sorted(c.e)) {
      const x = c.e[r]; if (x.k !== 'm' || x.tid !== tid) continue;
      const m = mids[x.mid] ||= { mid: x.mid, prev: x.prev, rank: 1e12, revs: [] };
      m.rank = Math.min(m.rank, x.rank ?? 1e12); m.revs.push(r);
    }
    const kids = {};
    for (const m of Object.values(mids)) (kids[m.prev || ''] ||= []).push(m);
    const alive = m => m.revs.some(r => !c.dead[r]) || (kids[m.mid] || []).some(alive);
    const below = key => {
      const ch = (kids[key] || []).filter(alive).sort((a, b) => a.rank - b.rank || (a.mid < b.mid ? -1 : 1));
      const out = ch.flatMap(node);
      return out.length ? out : [[]];
    };
    const node = m => {
      const vs = m.revs.filter(r => !c.dead[r]).sort(ord(c)), tails = below(m.mid);
      if (!vs.length) return tails;
      const item = r => ({ mid: m.mid, ver: c.e[r].ver, rev: r });
      return [...tails.map(t => [item(vs[0]), ...t]), ...vs.slice(1).map(r => [item(r), ...tails[0]])];
    };
    return below('');
  }
  function threads(c) {
    const cur = reg(c, 'cur');
    const tids = [...new Set([cur, ...sorted(c.e).filter(r => c.e[r].k === 'm').map(r => c.e[r].tid)])];
    const out = [];
    for (const tid of tids) paths(c, tid).forEach((msgs, i) => {
      if (!msgs.length && !(tid === cur && i === 0)) return;
      out.push({ tid, isCur: tid === cur && i === 0, copy: i > 0, msgs });
    });
    return out.sort((a, b) => (b.isCur - a.isCur) || (stable(a) < stable(b) ? -1 : 1));
  }
  function put(s, ctx, dev, c, entry) {
    const r = flags.devCounter ? dev.replace(/\d/, '') + '-' + (s.n = (s.n || 0) + 1) : ctx.uid();
    c.e[r] = { ...entry, rank: dev === 'hub' ? nextRank(s) : null };
    c.t = ctx.clock(dev);
    return r;
  }
  const nextRank = s => (s.rank = (s.rank || 0) + 1);
  const rankAll = (s, c) => { // hub only: number entries in the order it first sees them
    for (const x of Object.values(c.e)) if (x.rank != null) s.rank = Math.max(s.rank || 0, x.rank);
    for (const r of sorted(c.e)) if (c.e[r].rank == null) c.e[r].rank = nextRank(s);
  };
  function join(a, b) {
    if (!a) return clone(b);
    if (flags.lww) return clone((b.t || 0) > (a.t || 0) ? b : a);
    const o = clone(a);
    for (const r in b.e) {
      if (!o.e[r]) o.e[r] = clone(b.e[r]);
      else if (b.e[r].rank != null) o.e[r].rank = Math.min(o.e[r].rank ?? 1e12, b.e[r].rank);
    }
    Object.assign(o.dead, b.dead); Object.assign(o.gone, b.gone);
    o.t = Math.max(a.t || 0, b.t || 0);
    return o;
  }
  const wire = c => { const o = clone(c); if (flags.noTomb) { o.dead = {}; o.gone = {}; } return o; };
  const hash = c => stable([c.e, c.dead, c.gone]);
  const kill = (c, l) => l.forEach(r => (c.dead[r] = 1));
  const setReg = (s, ctx, d, c, k, val) => { const old = live(c, k); kill(c, old); put(s, ctx, d, c, { k, val }); };

  return {
    init: () => ({ chats: {}, cache: {} }),
    view(s) {
      const v = {};
      for (const id of sorted(s.chats)) {
        const c = s.chats[id]; if (hidden(c)) continue;
        v[id] = { title: reg(c, 'title'), settings: reg(c, 'set'), threads: threads(c) };
      }
      return v;
    },
    create(s, ctx, d, id, title) {
      const c = s.chats[id] = { e: {}, dead: {}, gone: {} };
      setReg(s, ctx, d, c, 'title', title); setReg(s, ctx, d, c, 'set', 'default'); setReg(s, ctx, d, c, 'cur', id + '/0');
    },
    add(s, ctx, d, id, th, mid, ver) {
      const c = s.chats[id];
      put(s, ctx, d, c, { k: 'm', tid: th.tid, mid, prev: th.msgs.at(-1)?.mid || null, ver });
    },
    edit(s, ctx, d, id, th, i, ver) {
      const c = s.chats[id], old = th.msgs[i], x = c.e[old.rev];
      c.dead[old.rev] = 1;
      put(s, ctx, d, c, { k: 'm', tid: x.tid, mid: x.mid, prev: x.prev, ver });
    },
    del(s, ctx, d, id, th, i) { const c = s.chats[id]; c.dead[th.msgs[i].rev] = 1; put(s, ctx, d, c, { k: 'touch' }); },
    regen(s, ctx, d, id, th, mid, ver) {
      const c = s.chats[id], last = th.msgs.at(-1);
      c.dead[last.rev] = 1;
      put(s, ctx, d, c, { k: 'm', tid: th.tid, mid, prev: th.msgs.at(-2)?.mid || null, ver });
    },
    newThread(s, ctx, d, id, tid) { setReg(s, ctx, d, s.chats[id], 'cur', tid); },
    rename(s, ctx, d, id, v) { setReg(s, ctx, d, s.chats[id], 'title', v); },
    settings(s, ctx, d, id, v) { setReg(s, ctx, d, s.chats[id], 'set', v); },
    delChat(s, ctx, d, id) { const c = s.chats[id]; for (const r in c.e) c.gone[r] = 1; c.t = ctx.clock(d); },

    // ---- protocol. Each returns a list of durable writes (atomic each); a kill runs only a prefix.
    request(s) {
      const chats = {};
      for (const id in s.chats) if (!flags.cacheFirst || s.cache[id] !== hash(s.chats[id])) chats[id] = wire(s.chats[id]);
      return { chats, cache: clone(s.cache) };
    },
    hubHandle(h, req, ctx) {
      const writes = [], resp = { chats: {} };
      for (const id of sorted(req.chats)) writes.push(Object.assign(() => {
        const m = join(h.chats[id], req.chats[id]);
        rankAll(h, m);
        if (flags.noIdem) for (const t of threads(m).filter(t => t.copy && !t.tid.startsWith('copy'))) {
          const tid = 'copy' + ctx.uid(); let prev = null;
          for (const x of t.msgs) { put(h, ctx, 'hub', m, { k: 'm', tid, mid: ctx.uid(), prev, ver: x.ver }); prev = m.e[sorted(m.e).find(r => m.e[r].tid === tid && !Object.values(m.e).some(y => y.tid === tid && y.prev === m.e[r].mid))].mid; }
        }
        h.chats[id] = m;
      }, { chat: id }));
      return { writes, response: () => {
        for (const id in h.chats) if (!flags.cacheFirst || req.cache[id] !== hash(h.chats[id])) resp.chats[id] = wire(h.chats[id]);
        return resp;
      } };
    },
    phoneApply(p, resp) {
      const writes = [];
      for (const id of sorted(resp.chats)) {
        if (flags.cacheFirst) writes.push(() => (p.cache[id] = hash(resp.chats[id])));
        writes.push(Object.assign(() => (p.chats[id] = flags.overwrite ? clone(resp.chats[id]) : join(p.chats[id], resp.chats[id])), { chat: id }));
      }
      return writes;
    },
    log: () => [],
  };
}

// ---------------------------------------------------------------- proposed design: per-chat base hashes, taken literally
// chat = {title, settings, cur:[{mid,ver}], th:[{id,msgs}]}
function proposed(flags = {}) {
  const H = x => stable(x ?? null);
  const summary = c => ({ all: H(c), title: c.title, settings: c.settings, cur: H(c.cur), th: Object.fromEntries(c.th.map(t => [t.id, H(t.msgs)])) });
  const isPrefix = (a, b) => a.length <= b.length && a.every((x, i) => H(x) === H(b[i]));
  function list(b, h, p) { // -> [winner, loser|null]
    if (H(h) === H(p)) return [h, null];
    if (b === H(p)) return [h, null];
    if (b === H(h)) return [p, null];
    if (isPrefix(h, p)) return [p, null];
    if (isPrefix(p, h)) return [h, null];
    return [h, p];
  }
  function merge(b, h, p, log) {
    if (H(h) === H(p)) return h;
    if (b && b.all === H(p)) return h;
    if (b && b.all === H(h)) return p;
    const o = clone(h);
    for (const f of ['title', 'settings']) if (h[f] !== p[f]) {
      if (b && b[f] === h[f]) o[f] = p[f];
      else if (!b || b[f] !== p[f]) log.push(f + ' lost ' + p[f]);
    }
    // content-derived ids collide once a copy has been edited; suffix to keep ids unique
    const add = (id, msgs) => { if (msgs.length && !o.th.some(t => H(t.msgs) === H(msgs))) { while (o.th.some(t => t.id === id)) id += "'"; o.th.push({ id, msgs }); } };
    const [cur, lost] = list(b?.cur, h.cur, p.cur);
    o.cur = cur; if (lost) add('conf-' + H(lost), lost);
    for (const t of p.th) {
      const mine = o.th.find(x => x.id === t.id);
      if (!mine) { add(t.id, t.msgs); continue; }
      const [w, l] = list(b?.th[t.id], mine.msgs, t.msgs);
      mine.msgs = w; if (l) add('conf-' + H(l), l);
    }
    return o;
  }
  const threads = c => [{ tid: 'cur', isCur: true, copy: false, msgs: c.cur }, ...c.th.map(t => ({ tid: t.id, isCur: false, copy: t.id.startsWith('conf-'), msgs: t.msgs })).sort((a, b) => (stable(a) < stable(b) ? -1 : 1))];
  const at = (c, th) => th.tid === 'cur' ? c.cur : c.th.find(t => t.id === th.tid).msgs;
  return {
    init: () => ({ chats: {}, tombs: {}, base: {}, log: [] }),
    view(s) {
      const v = {};
      for (const id of sorted(s.chats)) { const c = s.chats[id]; v[id] = { title: c.title, settings: c.settings, threads: clone(threads(c)) }; }
      return v;
    },
    create(s, ctx, d, id, title) { s.chats[id] = { title, settings: 'default', cur: [], th: [] }; },
    add(s, ctx, d, id, th, mid, ver) { at(s.chats[id], th).push({ mid, ver }); },
    edit(s, ctx, d, id, th, i, ver) { at(s.chats[id], th)[i].ver = ver; },
    del(s, ctx, d, id, th, i) { at(s.chats[id], th).splice(i, 1); },
    regen(s, ctx, d, id, th, mid, ver) { const l = at(s.chats[id], th); l[l.length - 1] = { mid, ver }; },
    newThread(s, ctx, d, id, tid) { const c = s.chats[id]; if (c.cur.length) c.th.push({ id: tid, msgs: c.cur }); c.cur = []; },
    rename(s, ctx, d, id, v) { s.chats[id].title = v; },
    settings(s, ctx, d, id, v) { s.chats[id].settings = v; },
    delChat(s, ctx, d, id) { delete s.chats[id]; s.tombs[id] = 1; },
    request: s => clone({ chats: s.chats, tombs: s.tombs, base: s.base }),
    hubHandle(h, req) {
      const writes = [];
      for (const id of sorted({ ...req.chats, ...req.tombs, ...h.chats, ...h.tombs })) writes.push(Object.assign(() => {
        const a = h.chats[id], p = req.chats[id], b = req.base[id];
        let r;
        if (a && p) r = merge(b, a, p, h.log);
        else if (a) r = (req.tombs[id] || b) && b && b.all === H(a) ? null : a;
        else if (p) r = h.tombs[id] && (!b || b.all === H(p)) ? null : p;
        else r = null;
        if (r) { h.chats[id] = clone(r); delete h.tombs[id]; } else { delete h.chats[id]; h.tombs[id] = 1; }
      }, { chat: id }));
      return { writes, response: () => clone({ chats: h.chats, tombs: h.tombs }) };
    },
    phoneApply(p, resp) {
      const writes = [];
      for (const id of sorted({ ...resp.chats, ...resp.tombs })) {
        writes.push(Object.assign(() => { if (resp.chats[id]) { p.chats[id] = clone(resp.chats[id]); delete p.tombs[id]; } else { delete p.chats[id]; p.tombs[id] = 1; } }, { chat: id }));
        writes.push(() => { if (resp.chats[id]) p.base[id] = summary(resp.chats[id]); else delete p.base[id]; });
        if (flags.baseFirst) writes.push(...writes.splice(-2).reverse());
      }
      return writes;
    },
  };
}
module.exports = { causal, proposed, stable, clone };
