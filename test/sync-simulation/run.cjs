'use strict';
// usage: node run.cjs [spec|fixed|broken|refine|copies] [maxSeeds]
const { causal } = require('./designs.cjs');
const { vhist } = require('./versions.cjs');
const { generate, run, shrink, stats, rng } = require('./harness.cjs');
const what = process.argv[2] || 'fixed', N = +(process.argv[3] || 40000);
const base = { during: true }, PROFILES = {
  clean: { ...base }, faults: { ...base, faults: true },
  restore: { ...base, faults: true, restore: true }, import: { ...base, faults: true, restore: true, imports: true } };
const FIXES = { ffCopy: true, sameCopy: true };

function campaign(label, make, prof, { seeds = N, budget = 12000, trace = true, stop = false } = {}) {
  for (const k in stats) delete stats[k];
  const t0 = Date.now(), tally = {}, first = {}; let done = 0;
  for (let seed = 1; seed <= seeds && Date.now() - t0 < budget; seed++) {
    const ev = generate(seed, prof, 40 + (seed % 5) * 25);
    let r; try { r = run(make, ev); } catch (e) { r = { inv: 'CRASH', msg: e.stack }; }
    done++;
    if (r) { tally[r.inv] = (tally[r.inv] || 0) + 1; if (!first[r.inv] || ev.length < first[r.inv].ev.length) first[r.inv] = { seed, ev, r }; if (stop) break; }
  }
  console.log(`${label}: seeds=1..${done} failures=${JSON.stringify(tally)} ${stats['user ops'] || 0} user ops, ${stats.copies || 0} copies at end, ${stats.restore || 0} restores, ${stats.clone || 0} clones, ${stats['chat imported'] || 0} chats imported, packets cut/drop/dup ${stats['packet cut'] || 0}/${stats['packet drop'] || 0}/${stats['packet dup'] || 0}`);
  if (trace) for (const [inv, { seed, ev, r }] of Object.entries(first)) {
    if (inv === 'CRASH') { console.log(' seed', seed, r.msg); continue; }
    const small = shrink(make, ev, inv), log = [], x = run(make, small, log);
    console.log(`  --- ${inv} seed ${seed} (${small.length} events): ${x.msg}`);
    console.log(log.slice(0, log.findIndex(l => l.startsWith('-- q'))).map(l => '    ' + l).join('\n'));
  }
  return tally;
}

// One person, moving between devices. Phones sync on app open and after replies; the PC never calls out.
function normal(seed, offline, pLost, pTyping) {
  const R = rng(seed * 7 + 3), ev = [], pick = a => a[Math.floor(R() * a.length)];
  const OPS = ['add', 'add', 'add', 'add', 'add', 'add', 'add', 'add', 'add', 'add', 'add', 'add', 'add', 'add', 'regen', 'regen', 'edit', 'del', 'newThread', 'rename', 'settings', 'delChat', 'create', 'create'];
  const op = (d, o) => ({ t: 'op', d, op: o || pick(OPS), a: R(), b: R() * 0.7, c: R() });
  const sync = (d, typing) => {
    const lost = R() < pLost, s = { t: 'send', d }, a = { t: 'net', f: 'ok', a: 0 }, b = { t: 'net', f: lost ? 'drop' : 'ok', a: 0 };
    if (typing && R() < pTyping) (R() < 0.5 ? a : b).during = op(d, 'add');
    ev.push(s, a, b);
  };
  ev.push(op('hub', 'create'), op('hub', 'add')); sync('p1'); sync('p2');
  for (let visit = 0; visit < 30; visit++) {
    const d = pick(['hub', 'hub', 'p1', 'p1', 'p2']), away = d !== 'hub' && R() < offline;
    if (d !== 'hub' && !away) sync(d, true);
    for (let i = 1 + Math.floor(R() * 4); i > 0; i--) { ev.push(op(d)); if (d !== 'hub' && !away) sync(d, true); }
  }
  return ev;
}
function copies() {
  console.log('copies per 1000 normal user ops (600 one-person histories, about 30 visits each)');
  for (const [offline, pLost, pTyping] of [[0, 0, 0], [0, 0.02, 0.05], [0.1, 0.02, 0.05], [0.3, 0.02, 0.05]]) for (const [n, make] of [['version history (spec)', () => vhist({ spec: true })], ['version history (fixed)', () => vhist(FIXES)], ['op-set', () => causal()]]) {
    for (const k in stats) delete stats[k];
    let bad = 0, threads = 0, seeds = 0; const t0 = Date.now();
    for (let seed = 1; seed <= 600 && Date.now() - t0 < 4800; seed++) { const r = run(make, normal(seed, offline, pLost, pTyping), null, { noCopyOps: true }); seeds++; if (r) bad++; }
    const c = n === 'op-set' ? stats['conflict copies at end'] || 0 : stats.copies || 0, o = stats['user ops'];
    console.log(`  phone away ${offline * 100}% of visits, response lost ${pLost * 100}%, typing mid-sync ${pTyping * 100}% | ${n}: ${(1000 * c / o).toFixed(1)} (${c} copies / ${o} ops, ${seeds} histories, ${bad} invariant failures)`);
  }
}
if (what === 'spec') for (const [n, p] of Object.entries(PROFILES)) campaign(`V-SPEC/${n}`, () => vhist({ spec: true }), p, { budget: 6000 });
if (what === 'fixed') for (const [n, p] of Object.entries(PROFILES)) campaign(`V-FIXED/${n}`, () => vhist(FIXES), p, { budget: 13000 });
if (what === 'refine') campaign('V-FIXED+appendRefine/clean', () => vhist({ ...FIXES, appendRefine: true }), PROFILES.clean, { budget: 15000 });
if (what === 'broken') for (const f of ['nonAtomicTake', 'randomCopy', 'splitCommit', 'noUnite', 'noImportReset', 'noRecheck', 'keepClaim'])
  campaign(`BROKEN/${f}`, () => vhist({ ...FIXES, [f]: true }), PROFILES.import, { budget: 6000, trace: false });
if (what === 'copies') copies();
