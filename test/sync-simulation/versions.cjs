'use strict';
// Design V: whole-chat versions, no hooks in user operations.
// state = {chats:{id:content}, meta:{id:{heads:{vid:1}, hash, hist:{vid:1}, merged:{vid:1}}}, recovery:[]}
//   heads = version ids that all stand for the CURRENT content; hist = version ids it supersedes. heads and hist never overlap.
// A missing content with a meta record = deleted chat. User operations touch s.chats only.
// flags.spec = the design exactly as proposed (one head id; a merge mints a new id; equal content picks one id).
const { createHash } = require('crypto');
const { proposed, stable, clone } = require('./designs.cjs');
const H = x => createHash('sha1').update(stable(x ?? null)).digest('base64url').slice(0, 10);
const set_ = l => Object.fromEntries(l.map(x => [x, 1]));
const keys = o => Object.keys(o || {});

function vhist(flags = {}) {
  const P = proposed(); // same plain content shape and same plain user operations
  const put = (s, id, content) => { if (content) s.chats[id] = clone(content); else delete s.chats[id]; };
  const union = (...l) => Object.assign({}, ...l);
  const moved = new Set();

  // commit: ONE atomic write. Returns what was read.
  function commit(s, ctx, id) {
    const content = s.chats[id] && clone(s.chats[id]), m = s.meta[id];
    if (!m && !content) return null;
    if (flags.splitCommit) ctx.yield(); // BROKEN: hash is taken from a later read than the content
    const hash = H(s.chats[id]);
    if (!m?.heads || m.hash !== hash) {
      // the very first version of a chat gets a content-derived id, so clones and old backups taken before any commit agree
      const vid = !m && !flags.spec ? 'f:' + H([id, hash]) : ctx.uid();
      s.meta[id] = { heads: { [vid]: 1 }, hash, hist: union(m?.hist, m?.heads), merged: m?.merged || {} };
    }
    const n = s.meta[id];
    return { content: content || null, heads: clone(n.heads), hash: n.hash, hist: clone(n.hist), merged: clone(n.merged) };
  }
  // ONE atomic write: recovery entry, content, metadata
  function store(s, id, content, heads, hist, merged, why) {
    const old = s.chats[id];
    if (old && H(old) !== H(content)) s.recovery.push({ id, why, content: clone(old) });
    put(s, id, content);
    hist = clone(hist); for (const v of keys(heads)) delete hist[v];
    s.meta[id] = { heads: clone(heads), hash: H(content), hist, merged: union(s.meta[id]?.merged, merged) };
  }
  // -> {r:'none'|'take'|'unite'|'clash', l, th}   l/th = heads of each side that the other has not superseded
  function relation(L, R) {
    if (!L) return { r: 'take', l: {}, th: R.heads };
    const l = set_(keys(L.heads).filter(v => !R.hist[v])), th = set_(keys(R.heads).filter(v => !L.hist[v]));
    const common = keys(L.heads).some(v => R.heads[v]);
    if (keys(l).length && !keys(th).length) return { r: 'none', l, th };
    if (keys(th).length && !keys(l).length) return { r: 'take', l, th };
    if (flags.appendRefine && L.content && R.content) { // optional refinement under test
      const a = L.content, b = R.content, pre = (x, y) => x.length < y.length && x.every((m, i) => stable(m) === stable(y[i]));
      if (a.title === b.title && a.settings === b.settings && stable(a.th) === stable(b.th)) {
        if (pre(a.cur, b.cur)) return { r: 'take', l, th };
        if (pre(b.cur, a.cur)) return { r: 'none', l, th };
      }
    }
    return { r: common || L.hash === R.hash ? 'unite' : 'clash', l, th };
  }
  function settle(s, id, L, R, rel) {
    const { l, th } = rel;
    if (rel.r === 'take') {
      const hist = flags.noUnite ? R.hist : union(R.hist, L?.hist, L?.heads);
      store(s, id, R.content, keys(th).length ? th : R.heads, hist, R.merged, 'replaced by sync');
    } else if (rel.r === 'unite') {
      let heads = union(l, th); if (!keys(heads).length) heads = union(L.heads, R.heads);
      if (flags.spec) heads = set_([keys(heads).sort()[0]]);
      const hist = flags.noUnite ? L.hist : union(L.hist, R.hist, flags.spec ? union(L.heads, R.heads) : {});
      store(s, id, L.content, heads, hist, R.merged, 'unite');
    }
  }
  const family = (s, id) => Object.keys(s.meta).filter(k => k.startsWith(id + '~') && !k.slice(id.length + 1).includes('~'));
  const touches = (R, set) => keys(set).some(v => R.hist[v] || R.heads[v]);

  function hubChat(h, id, R, ctx) {
    let copy = null; // where the losing version lives
    const first = () => { // write 1: the losing version must exist as its own chat before anything is replaced
      const L = commit(h, ctx, id);
      if (relation(L, R).r !== 'clash' || !L.content || !R.content) return false;
      const root = id.split('~')[0];
      const have = !flags.randomCopy && Object.keys(h.meta).find(k => k.startsWith(id + '~') && keys(R.heads).some(v => h.meta[k].heads?.[v]));
      if (have) { copy = have; return false; }
      if (flags.sameCopy && !flags.randomCopy) { copy = Object.keys(h.meta).find(k => k.startsWith(root + '~') && H(h.chats[k]) === R.hash); if (copy) return false; }
      if (flags.ffCopy) // the phone kept typing on a line we already copied, and it has never seen the hub's line
        for (const k of family(h, id)) {
          const c = commit(h, ctx, k);
          if (c.content && keys(c.heads).some(v => R.hist[v]) && !touches(R, c.merged)) {
            copy = k; moved.add(k); store(h, k, R.content, R.heads, union(c.hist, R.hist, c.heads), {}, 'copy moved forward'); return false;
          }
        }
      copy = id + '~' + (flags.randomCopy ? ctx.uid() : H([id, keys(R.heads).sort()]));
      // an existing chat under that id counts only if it still knows this version (an import makes it forget)
      const knows = k => keys(R.heads).some(v => h.meta[k].heads?.[v] || h.meta[k].hist[v]);
      for (let n = 1, base = copy; h.meta[copy] && !flags.keepClaim && !knows(copy); n++) copy = base + '.' + n;
      if (!h.meta[copy]) { put(h, copy, R.content); h.meta[copy] = { heads: clone(R.heads), hash: R.hash, hist: clone(R.hist), merged: {} }; }
      return false; // the chat itself is not updated yet
    };
    const second = () => { // write 2: the chat itself
      // the hub user may have typed since write 1, turning 'take' into 'clash': make the copy now if it is missing
      if (!flags.noRecheck) first();
      const L = commit(h, ctx, id), rel = relation(L, R);
      if (rel.r !== 'clash') return settle(h, id, L, R, rel);
      const keep = L.content ? rel.l : rel.th;                  // hub wins, except that an edit beats a delete
      const heads = flags.spec ? { ['m:' + H([L.heads, R.heads])]: 1 } : keep;
      const hist = union(L.hist, L.heads, flags.noUnite ? {} : union(R.hist, R.heads));
      if (copy && h.meta[copy]) Object.assign(h.meta[copy].merged, L.heads); // whoever knows these has seen the hub's line
      store(h, id, L.content || R.content, heads, hist, {}, 'edit beat delete');
    };
    return [first, second].map(f => Object.assign(f, { chat: id }));
  }
  const ids = s => [...new Set([...Object.keys(s.chats), ...Object.keys(s.meta)])].sort();
  const deepFirst = l => l.sort((a, b) => b.split('~').length - a.split('~').length || (a < b ? -1 : 1));

  return {
    whole: true, moved,
    init: () => ({ chats: {}, meta: {}, recovery: [], tombs: {}, base: {}, log: [] }),
    view: P.view, create: P.create, add: P.add, edit: P.edit, del: P.del, regen: P.regen, newThread: P.newThread,
    rename: P.rename, settings: P.settings, delChat: P.delChat,
    dirty: (s, id) => !s.meta[id] || s.meta[id].hash !== H(s.chats[id]),
    // in-app backup import. ONE atomic write (or metadata first): forget ancestry, then write content.
    importChat(s, id, content) {
      // Importing over a conflict copy: the parent chat must stop claiming that version is preserved elsewhere.
      const cut = id.lastIndexOf('~'), parent = cut > 0 && s.meta[id.slice(0, cut)];
      if (parent && !flags.keepClaim) for (const v of keys(s.meta[id]?.heads)) delete parent.hist[v];
      if (!flags.noImportReset) s.meta[id] = { heads: null, hist: {}, merged: {} }; // next commit: random id, no parent
      put(s, id, content);
    },
    request(s, ctx) {
      const chats = {};
      for (const id of ids(s)) { const r = commit(s, ctx, id); if (r) chats[id] = r; ctx.yield(); }
      return { chats };
    },
    hubHandle(h, req, ctx) {
      const writes = deepFirst(Object.keys(req.chats)).flatMap(id => hubChat(h, id, req.chats[id], ctx));
      return { writes, response: () => { const chats = {}; for (const id of ids(h)) { const r = commit(h, ctx, id); if (r) chats[id] = r; } return { chats }; } };
    },
    phoneApply(p, resp, ctx) {
      // copies first, so a chat is never replaced on this phone before the copy of its losing version has arrived
      return deepFirst(Object.keys(resp.chats)).map(id => Object.assign(() => {
        const R = resp.chats[id];
        const L = commit(p, ctx, id), rel = relation(L, R);  // commit + compare + replace: one atomic write
        if (flags.nonAtomicTake) ctx.yield();                // BROKEN: the user types between the check and the write
        if (rel.r === 'clash') return false;                 // left for the hub; this device has not seen their changes
        settle(p, id, L, R, rel);
      }, { chat: id }));
    },
  };
}
module.exports = { vhist };
