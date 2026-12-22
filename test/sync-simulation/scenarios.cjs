'use strict';
// Hand-built cases for design V that random runs rarely or never reach.
const { vhist } = require('./versions.cjs');
const show = v => Object.entries(v).map(([id, c]) => id + ' [' + c.threads[0].msgs.map(m => m.ver) + ']').join('; ');
for (const [n, flags] of [['fixed', {}], ['without the import/parent-history fix', { keepClaim: true }]]) {
  const D = vhist({ ffCopy: true, sameCopy: true, ...flags }); let u = 0;
  const ctx = { uid: () => 'r' + (++u), yield() {} }, hub = D.init(), p = D.init();
  const th = s => D.view(s).c.threads[0];
  const hubSide = () => { const h = D.hubHandle(hub, D.request(p, ctx), ctx); h.writes.forEach(f => f()); return h.response(); };
  const sync = () => D.phoneApply(p, hubSide(), ctx).forEach(f => f());
  D.create(hub, ctx, 'hub', 'c', 'T'); sync();
  D.add(p, ctx, 'p1', 'c', th(p), 'm1', 'phone'); D.add(hub, ctx, 'hub', 'c', th(hub), 'm2', 'pc');
  hubSide(); // clash: copy made on the hub, response lost
  const copy = Object.keys(hub.chats).find(k => k.includes('~'));
  D.importChat(hub, copy, { title: 'T', settings: 'default', cur: [{ mid: 'm0', ver: 'old' }], th: [] });
  sync(); sync();
  console.log('import on the PC over a conflict copy, ' + n + ':', show(D.view(p)), Object.values(D.view(p)).some(c => c.threads[0].msgs.some(m => m.ver === 'phone')) ? '-> phone version kept' : '-> PHONE VERSION GONE');
}
