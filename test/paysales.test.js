// 0.10.1: оплаты терминала pay.anivea.com в отчёте воронок — клиент эндпоинта, объединение с Wix без двойного счёта,
// строки по скриптам, когорта IG25, HTML и сводка. Терминал и Wix — моки.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { createService } = require('../server/service');
const { createManychat, parseInbound } = require('../server/manychat');
const { createPaySales, mergeSales } = require('../server/paySales');
const { renderFunnel } = require('../server/funnel');
const { fakeWix, fakeProvider, clock } = require('./helpers');

const at = (base, min) => new Date(Date.parse(base) + min * 60e3).toISOString();

// ---------- mergeSales ----------
test('mergeSales: разные покупки не склеиваются', () => {
  const b = '2026-12-06T10:00:00.000Z';
  const r = mergeSales(
    [{ id: 'w1', date: b, total: 410, kind: 'booking' }],
    [{ id: 't1', date: at(b, 3 * 24 * 60), total: 300, kind: 'gift', type: 'gift_card' },
      { id: 't2', date: at(b, 30), total: 50, kind: 'other', type: 'addon' }]);
  assert.deepEqual(r.map((x) => [x.id, x.source, Boolean(x.dup)]), [['w1', 'wix', false], ['t2', 'terminal', false], ['t1', 'terminal', false]]);
});

test('mergeSales A: та же сумма (±₪1) в пределах 10 минут — одна покупка, считается как терминал', () => {
  const b = '2026-12-06T10:00:00.000Z';
  const r = mergeSales([{ id: 'w1', date: b, total: 360, kind: 'gift' }], [{ id: 't1', date: at(b, 9), total: 360.5, kind: 'gift', type: 'gift_card' }]);
  assert.equal(r.length, 1);
  assert.deepEqual({ id: r[0].id, source: r[0].source, dup: r[0].dup, wixId: r[0].wixId, total: r[0].total }, { id: 't1', source: 'terminal', dup: true, wixId: 'w1', total: 360.5 });
  // 11 минут или другая сумма — две покупки
  assert.equal(mergeSales([{ id: 'w1', date: b, total: 360, kind: 'gift' }], [{ id: 't1', date: at(b, 11), total: 360, type: 'gift_card' }]).length, 2);
  assert.equal(mergeSales([{ id: 'w1', date: b, total: 360, kind: 'gift' }], [{ id: 't1', date: at(b, 2), total: 250, type: 'gift_card' }]).length, 2);
});

test('mergeSales B: запись Wix, оплаченная в терминале как сессия ≤ 14 дней (можно с допами) — одна покупка', () => {
  const b = '2026-12-06T10:00:00.000Z';
  const r = mergeSales([{ id: 'w1', date: b, total: 410, kind: 'booking' }], [{ id: 't1', date: at(b, 3 * 24 * 60), total: 460, kind: 'booking', type: 'session' }]);
  assert.equal(r.length, 1); assert.equal(r[0].total, 460); assert.equal(r[0].dup, true); assert.equal(r[0].kind, 'booking');
  // доплата (addon) за онлайн-запись — это новые деньги, не дубль
  assert.equal(mergeSales([{ id: 'w1', date: b, total: 410, kind: 'booking' }], [{ id: 't1', date: at(b, 60), total: 50, type: 'addon' }]).length, 2);
  // сессия дешевле записи или через 15 дней — не пара
  assert.equal(mergeSales([{ id: 'w1', date: b, total: 410, kind: 'booking' }], [{ id: 't1', date: at(b, 60), total: 250, type: 'session' }]).length, 2);
  assert.equal(mergeSales([{ id: 'w1', date: b, total: 410, kind: 'booking' }], [{ id: 't1', date: at(b, 15 * 24 * 60), total: 410, type: 'session' }]).length, 2);
  // каждая запись — максимум в одной паре
  const two = mergeSales([{ id: 'w1', date: b, total: 410, kind: 'booking' }],
    [{ id: 't1', date: at(b, 60), total: 410, type: 'session' }, { id: 't2', date: at(b, 120), total: 410, type: 'session' }]);
  assert.equal(two.length, 2); assert.equal(two.filter((x) => x.dup).length, 1);
});

// ---------- клиент эндпоинта ----------
test('createPaySales: без URL/токена выключен; запрос с Bearer; только paid; ошибка HTTP — исключение', async () => {
  assert.equal(createPaySales({}).configured(), false);
  assert.deepEqual(await createPaySales({}).salesFor('a@b.c'), []);
  const calls = [];
  const fetchImpl = async (url, o) => {
    calls.push({ url, auth: o.headers.Authorization });
    if (url.includes('bad%40x.co')) return new Response('{}', { status: 401 });
    return new Response(JSON.stringify({ ok: true, sales: { 'ann@mail.com': [
      { id: 'AVA-ADD-1', paidAt: '2026-12-06T10:00:00.000Z', amount: 410, coins: 0, currency: 'ILS', type: 'session', status: 'paid', src: null, promoCode: null },
      { id: 'AVA-GIFT-2', paidAt: '2026-12-07T10:00:00.000Z', amount: 370, coins: 40, currency: 'ILS', type: 'gift_card', status: 'paid', src: 'hnk', promoCode: 'X' },
      { id: 'AVA-ADD-3', paidAt: null, amount: 1, type: 'other', status: 'pending' },
    ] } }), { status: 200 });
  };
  const p = createPaySales({ url: 'https://pay.test/api/internal/sales', token: 'tok' }, fetchImpl);
  assert.equal(p.configured(), true);
  const r = await p.salesFor('Ann@Mail.com');
  assert.equal(calls[0].url, 'https://pay.test/api/internal/sales?email=ann%40mail.com');
  assert.equal(calls[0].auth, 'Bearer tok');
  assert.deepEqual(r.map((x) => [x.id, x.kind, x.total, x.source]), [['AVA-ADD-1', 'booking', 410, 'terminal'], ['AVA-GIFT-2', 'gift', 370, 'terminal']]);
  await assert.rejects(() => p.salesFor('bad@x.co'), /terminal 401/);
});

test('config: PAY_SALES_URL / PAY_SALES_TOKEN', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-pay-'));
  assert.deepEqual(loadConfig({ DATA_DIR: dir }).PAY_SALES, { url: '', token: '' });
  assert.deepEqual(loadConfig({ DATA_DIR: dir, PAY_SALES_URL: ' https://pay.anivea.com/api/internal/sales ', PAY_SALES_TOKEN: 't' }).PAY_SALES,
    { url: 'https://pay.anivea.com/api/internal/sales', token: 't' });
});

// ---------- отчёт ----------
function setup(paySales) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-pay-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_AI: 'off', WA_ADMIN_KEY: 'adm', MC_SECRET: 'mc-sec', MC_API_TOKEN: 'mc-tok' });
  const store = openDb(dir);
  const now = clock('2026-12-06T08:00:00Z');
  const manychat = createManychat({ apiToken: cfg.MC.apiToken, base: 'https://mc.test' }, async () => new Response(JSON.stringify({ status: 'success' }), { status: 200 }));
  const ai = { configured: () => true, async decide() { return { action: 'none', reply: '' }; } };
  const N = { sent: [] };
  const notifier = { async draft() {}, async handoff() {}, async send(h) { N.sent.push(h); return { ok: true }; }, configured: () => true };
  const W = fakeWix();
  W.reds = []; W.orders = {};
  W.api.promoRedemptions = async ({ code, sinceIso }) => W.reds.filter((r) => r.code === code && r.createdDate >= sinceIso);
  W.api.paidOrders = async ({ email, contactId }) => W.orders[email || contactId] || [];
  const service = createService({ cfg, store, provider: fakeProvider().api, wix: W.api, now, ai, notifier, manychat, paySales });
  return { cfg, store, now, W, N, service };
}
const who = (id, first) => ({ subscriber_id: id, channel: 'instagram', first_name: first, ig_username: `u${id}` });

function fakePay(map, { fail = false } = {}) {
  const P = { calls: [] };
  P.configured = () => true;
  P.salesFor = async (email) => { P.calls.push(email); if (fail) throw new Error('terminal 503'); return map[email] || []; };
  return P;
}

test('отчёт: терминал добавлен к Wix, дубль считается один раз, разбивка wix/terminal в строке и в когорте IG25', async () => {
  const t = (min) => at('2026-12-06T08:00:00Z', min);
  const pay = fakePay({
    'anya@mail.com': [
      { id: 'AVA-ADD-1', date: t(60 + 5), total: 360, kind: 'booking', type: 'session', source: 'terminal' },  // та же покупка, что Wix o1 (A)
      { id: 'AVA-GIFT-2', date: t(200), total: 300, kind: 'gift', type: 'gift_card', source: 'terminal' },
    ],
    'other@x.co': [{ id: 'AVA-ADD-9', date: t(500), total: 50, kind: 'other', type: 'addon', source: 'terminal' }],
  });
  const s = setup(pay);
  s.service.handleMcFollow(parseInbound(who('601', 'Аня')));
  s.now.add(5 * 60e3);
  await s.service.handleMcInbound(parseInbound({ ...who('601', 'Аня'), text: 'моя почта anya@mail.com', last_input_text: 'моя почта anya@mail.com' }));
  s.W.reds = [
    { id: 'r1', code: 'IG25', status: 'awarded', email: 'anya@mail.com', contactId: 'c1', createdDate: t(20), awardedDate: t(20) },
    { id: 'r3', code: 'IG25', status: 'pending_signup', email: 'other@x.co', contactId: 'c3', createdDate: t(300) },
  ];
  s.W.orders['anya@mail.com'] = [{ id: 'o1', date: t(60), total: 360, currency: 'ILS', kind: 'booking' }];
  s.now.set(t(24 * 60));
  const rep = await s.service.funnelReport({ days: 7 });
  assert.equal(rep.terminal, true);
  const w = rep.rows.find((x) => x.script === 'welcome');
  assert.deepEqual({ paid: w.paid, revenue: w.revenue, paidWix: w.paidWix, paidTerminal: w.paidTerminal, revenueWix: w.revenueWix, revenueTerminal: w.revenueTerminal, dups: w.dups, bookings: w.bookings, gifts: w.gifts },
    { paid: 1, revenue: 660, paidWix: 0, paidTerminal: 1, revenueWix: 0, revenueTerminal: 660, dups: 1, bookings: 1, gifts: 1 });
  assert.deepEqual({ paid: rep.cohort.paid, revenue: rep.cohort.revenue, paidTerminal: rep.cohort.paidTerminal, revenueTerminal: rep.cohort.revenueTerminal, revenueWix: rep.cohort.revenueWix },
    { paid: 2, revenue: 710, paidTerminal: 2, revenueTerminal: 710, revenueWix: 0 });
  assert.equal(pay.calls.filter((e) => e === 'anya@mail.com').length, 1, 'кэш: один запрос к терминалу на человека');
  const html = renderFunnel(rep, { key: 'adm', days: 7 });
  assert.match(html, /wix ₪0 · terminal ₪660 · 1 in both/);
  assert.match(html, /wix 0 · terminal 1/);
  assert.match(html, /terminal pay\.anivea\.com sales/);
  assert.doesNotMatch(html, /anya@mail\.com|AVA-ADD-1/);
  const txt = s.service.funnel.weeklyText(rep, null);
  assert.match(txt, /paid 1 · ₪660 \(wix ₪0 · terminal ₪660\)/);
  assert.match(txt, /paid 2 · ₪710 \(wix ₪0 · terminal ₪710\)/);
});

test('отчёт: терминал недоступен — Wix считается, предупреждение; без терминала — как в 0.10.0', async () => {
  const t = (min) => at('2026-12-06T08:00:00Z', min);
  const s = setup(fakePay({}, { fail: true }));
  s.service.handleMcFollow(parseInbound(who('601', 'Аня')));
  await s.service.handleMcInbound(parseInbound({ ...who('601', 'Аня'), text: 'anya@mail.com', last_input_text: 'anya@mail.com' }));
  s.W.reds = [{ id: 'r1', code: 'IG25', status: 'awarded', email: 'anya@mail.com', createdDate: t(20) }];
  s.W.orders['anya@mail.com'] = [{ id: 'o1', date: t(60), total: 360, kind: 'booking' }];
  s.now.set(t(24 * 60));
  const rep = await s.service.funnelReport({ days: 7 });
  const w = rep.rows[0];
  assert.equal(w.paid, 1); assert.equal(w.revenueWix, 360); assert.equal(w.revenueTerminal, 0);
  assert.ok(rep.notes.some((n) => /Terminal \(pay\.anivea\.com\) data unavailable/.test(n)));
  assert.match(renderFunnel(rep, { key: 'k' }), /Terminal \(pay\.anivea\.com\) data unavailable/);

  const off = setup(null); // PAY_SALES_* не заданы
  off.service.handleMcFollow(parseInbound(who('601', 'Аня')));
  await off.service.handleMcInbound(parseInbound({ ...who('601', 'Аня'), text: 'anya@mail.com', last_input_text: 'anya@mail.com' }));
  off.W.reds = s.W.reds; off.W.orders = s.W.orders;
  off.now.set(t(24 * 60));
  const r2 = await off.service.funnelReport({ days: 7 });
  assert.equal(r2.terminal, false);
  assert.equal(r2.rows[0].revenue, 360);
  const html = renderFunnel(r2, { key: 'k' });
  assert.doesNotMatch(html, /terminal ₪/);
  assert.match(html, /terminal pay\.anivea\.com is <b>off<\/b>/);
});
