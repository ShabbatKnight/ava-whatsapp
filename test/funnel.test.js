// 0.10.0: аналитика воронок ManyChat — версии скриптов (welcome / story / lang), клики /go/<token>, ответы, регистрации IG25,
// коины, оплаты (моки Wix), отчёт /admin/funnel, еженедельная сводка в Telegram. Тексты клиентам при FUNNEL_REDIRECT=off — как в 0.9.1.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { createService } = require('../server/service');
const { createApp } = require('../server/app');
const { createWix } = require('../server/wix');
const { createManychat, parseInbound } = require('../server/manychat');
const { WELCOME, WELCOME_OTHER_LINE } = require('../server/mcCoins');
const { pickByWeights, renderFunnel } = require('../server/funnel');
const { fakeWix, fakeProvider, clock } = require('./helpers');

const FOLLOW = (l) => `https://www.anivea.com${l === 'en' ? '' : `/${l}`}/account/my-account?promo=IG25&utm_source=instagram&utm_medium=instagram&utm_campaign=follow-b1`;

function setup(env = {}, startIso = '2026-12-06T08:00:00Z', decisions = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-funnel-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_AI: 'off', WA_ADMIN_KEY: 'adm', MC_SECRET: 'mc-sec', MC_API_TOKEN: 'mc-tok', ...env });
  const store = openDb(dir);
  const now = clock(startIso);
  const M = { calls: [] };
  const manychat = createManychat({ apiToken: cfg.MC.apiToken, base: 'https://mc.test' }, async (url, o) => { M.calls.push({ url, body: JSON.parse(o.body) }); return new Response(JSON.stringify({ status: 'success' }), { status: 200 }); });
  const A = { calls: [], queue: [...decisions] };
  const ai = { configured: () => true, async decide(i) { A.calls.push(i); return A.queue.shift() || { action: 'none', reply: '' }; } };
  const N = { drafts: [], handoffs: [], sent: [] };
  const notifier = { async draft(p) { N.drafts.push(p); }, async handoff(p) { N.handoffs.push(p); }, async send(h) { N.sent.push(h); return { ok: true }; }, configured: () => true };
  const W = fakeWix();
  W.reds = []; W.orders = {}; W.redsFail = null; W.orderCalls = [];
  W.api.promoRedemptions = async ({ code, sinceIso }) => { if (W.redsFail) throw new Error(W.redsFail); return W.reds.filter((r) => r.code === code && r.createdDate >= sinceIso); };
  W.api.paidOrders = async ({ email, contactId }) => { W.orderCalls.push(email || contactId); return W.orders[email || contactId] || []; };
  const service = createService({ cfg, store, provider: fakeProvider().api, wix: W.api, now, ai, notifier, manychat });
  return { cfg, store, now, M, A, N, W, service };
}
const who = (id, first, extra = {}) => ({ subscriber_id: id, channel: 'instagram', first_name: first, ig_username: `u${id}`, ...extra });
const follow = (s, id, first) => s.service.handleMcFollow(parseInbound(who(id, first)));
const say = (s, id, first, text) => s.service.handleMcInbound(parseInbound({ ...who(id, first), text, last_input_text: text }));
const sends = (s) => s.store.db.prepare('SELECT * FROM funnel_sends ORDER BY id').all();

async function boot(s) {
  const app = createApp({ cfg: s.cfg, service: s.service, store: s.store, provider: fakeProvider().api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

// ---------- версии ----------
test('pickByWeights: по умолчанию v1; неизвестные версии и нулевые веса игнорируются; выбор стабилен для контакта', () => {
  assert.equal(pickByWeights(undefined, ['v1'], 'welcome:mc:1'), 'v1');
  assert.equal(pickByWeights({ v9: 100 }, ['v1'], 'x'), 'v1', 'версии v9 нет в коде → v1');
  assert.equal(pickByWeights({ v1: 0, v2: 100 }, ['v1', 'v2'], 'x'), 'v2');
  const a = pickByWeights({ v1: 50, v2: 50 }, ['v1', 'v2'], 'welcome:mc:42');
  for (let i = 0; i < 5; i++) assert.equal(pickByWeights({ v1: 50, v2: 50 }, ['v1', 'v2'], 'welcome:mc:42'), a);
  const n = { v1: 0, v2: 0 };
  for (let i = 0; i < 2000; i++) n[pickByWeights({ v1: 50, v2: 50 }, ['v1', 'v2'], `welcome:mc:${i}`)]++;
  assert.ok(n.v1 > 850 && n.v2 > 850, `примерно 50/50: ${JSON.stringify(n)}`);
});

test('FUNNEL_VARIANTS с неизвестной версией / битым JSON → текущий текст v1', () => {
  const s = setup({ FUNNEL_VARIANTS: '{"welcome":{"v2":100}}' });
  const w = follow(s, '501', 'Аня');
  assert.equal(w.welcome, WELCOME.ru(FOLLOW('ru')));
  assert.equal(sends(s)[0].version, 'v1');
  const s2 = setup({ FUNNEL_VARIANTS: 'not json' });
  assert.equal(follow(s2, '502', 'דנה').welcome, WELCOME.he(FOLLOW('he')));
});

// ---------- приветствие B1 ----------
test('редирект выключен (по умолчанию): приветствие дословно как в 0.9.1, отправка учтена как welcome.v1', () => {
  const s = setup();
  assert.equal(s.cfg.FUNNEL.redirect, false);
  assert.equal(follow(s, '101', 'Аня').welcome, WELCOME.ru(FOLLOW('ru')));
  assert.equal(follow(s, '102', 'דנה').welcome, WELCOME.he(FOLLOW('he')));
  assert.equal(follow(s, '103', 'John').welcome, `${WELCOME.he(FOLLOW('he'))}\n\n${WELCOME_OTHER_LINE}`, 'язык не определён — иврит + строка EN');
  const r = sends(s);
  assert.equal(r.length, 3);
  assert.deepEqual(r.map((x) => [x.script, x.version, x.status, x.redirect]), [['welcome', 'v1', 'sent', 0], ['welcome', 'v1', 'sent', 0], ['welcome', 'v1', 'sent', 0]]);
  assert.equal(r[0].target, FOLLOW('ru'));
  // повторная подписка — skip, новой записи нет
  assert.equal(follow(s, '101', 'Аня').skip, true);
  assert.equal(sends(s).length, 3);
});

test('редирект включён: ссылка /go/<token> → 302 на прежнюю ссылку регистрации; клики первый/повторный, превью не считаются', async () => {
  const s = setup({ FUNNEL_REDIRECT: 'on', WA_PUBLIC_URL: 'https://wa.test' });
  const w = follow(s, '201', 'Аня');
  const m = w.welcome.match(/https:\/\/wa\.test\/go\/([A-Za-z0-9_-]+)$/);
  assert.ok(m, w.welcome);
  assert.equal(w.welcome, WELCOME.ru(`https://wa.test/go/${m[1]}`), 'текст тот же, меняется только ссылка');
  const a = await boot(s);
  try {
    const ua = 'Mozilla/5.0 (iPhone) Instagram 300.0';
    let r = await fetch(`${a.base}/go/${m[1]}`, { redirect: 'manual', headers: { 'user-agent': 'facebookexternalhit/1.1' } });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), FOLLOW('ru'));
    r = await fetch(`${a.base}/go/${m[1]}`, { redirect: 'manual', headers: { 'user-agent': ua } });
    assert.equal(r.headers.get('location'), FOLLOW('ru'));
    await fetch(`${a.base}/go/${m[1]}`, { redirect: 'manual', headers: { 'user-agent': ua } });
    r = await fetch(`${a.base}/go/${m[1]}`, { method: 'HEAD', redirect: 'manual', headers: { 'user-agent': ua } });
    assert.equal(r.status, 302);
    const clicks = s.store.db.prepare('SELECT bot FROM funnel_clicks ORDER BY id').all().map((c) => c.bot);
    assert.deepEqual(clicks, [1, 0, 0, 1], 'превью и HEAD — bot');
    // неизвестный токен — не ошибка, а обычная регистрация с IG25
    r = await fetch(`${a.base}/go/nope123`, { redirect: 'manual', headers: { 'user-agent': ua } });
    assert.equal(r.status, 302);
    assert.match(r.headers.get('location'), /\/he\/account\/my-account\?promo=IG25&utm_source=instagram&utm_medium=instagram&utm_campaign=follow-b1$/);
    const rep = await s.service.funnelReport({ days: 7 });
    const row = rep.rows.find((x) => x.script === 'welcome');
    assert.equal(row.clicked, 1); assert.equal(row.clicksTotal, 2); assert.equal(row.redirect, 1);
  } finally { a.close(); }
});

// ---------- смена языка ----------
test('смена языка, MC_AI=draft: ответ как в 0.9.1; в воронке lang.v1 pending → sent только после «Send» Влада', async () => {
  const s = setup({ MC_AI: 'draft' }, '2026-12-05T18:37:00Z');
  follow(s, '874950788', 'Alyona');
  s.now.add(3 * 60e3);
  await say(s, '874950788', 'Alyona', 'Русский язык пожалуйста');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.N.drafts.length, 1);
  assert.equal(s.N.drafts[0].reply, `Конечно! ${WELCOME.ru(FOLLOW('ru')).replace(/^Привет! /, '')}`);
  let lang = sends(s).find((x) => x.script === 'lang');
  assert.equal(lang.status, 'pending'); assert.ok(lang.draft_id);
  assert.equal(JSON.parse(lang.meta).welcome, 'v1');
  let rep = await s.service.funnelReport({ days: 7 });
  assert.equal(rep.rows.find((x) => x.script === 'lang'), undefined, 'черновик ещё не отправка');
  const r = await s.service.approveDraft(lang.draft_id, s.N.drafts[0].reply);
  assert.equal(r.ok, true);
  lang = sends(s).find((x) => x.script === 'lang');
  assert.equal(lang.status, 'sent'); assert.ok(lang.sent_at);
  rep = await s.service.funnelReport({ days: 7 });
  assert.equal(rep.rows.find((x) => x.script === 'lang').sent, 1);
});

test('смена языка: «отвечу сам» → skipped; MC_AI=auto → сразу sent; с редиректом ссылка /go/', async () => {
  const s = setup({ MC_AI: 'draft' }, '2026-12-05T18:37:00Z');
  follow(s, '301', 'Alyona');
  await say(s, '301', 'Alyona', 'English please');
  s.now.add(60e3); await s.service.processAiDue();
  const d = sends(s).find((x) => x.script === 'lang');
  s.service.skipDraft(d.draft_id);
  assert.equal(sends(s).find((x) => x.script === 'lang').status, 'skipped');

  const s2 = setup({ MC_AI: 'auto', FUNNEL_REDIRECT: 'on', WA_PUBLIC_URL: 'https://wa.test' }, '2026-12-05T18:37:00Z');
  follow(s2, '302', 'Alyona');
  await say(s2, '302', 'Alyona', 'Русский язык пожалуйста');
  s2.now.add(60e3); await s2.service.processAiDue();
  // 0.13.0: ссылка уходит кнопкой, в тексте — «по кнопке ниже» и ни одного адреса
  const msg = s2.M.calls.at(-1).body.data.content.messages[0];
  assert.match(msg.text, /^Конечно! Спасибо, что подписались на AVA .*по кнопке ниже.*👇$/s);
  assert.doesNotMatch(msg.text, /https?:/);
  assert.equal(msg.buttons.length, 1); assert.equal(msg.buttons[0].caption, 'Получить 25 коинов');
  assert.match(msg.buttons[0].url, /^https:\/\/wa\.test\/go\/[A-Za-z0-9_-]+$/);
  const l2 = sends(s2).find((x) => x.script === 'lang');
  assert.equal(l2.status, 'sent'); assert.equal(l2.redirect, 1); assert.equal(l2.target, FOLLOW('ru'));
});

// ---------- сторис ----------
test('отметка в сторис: ответ как раньше, в воронке story.v1; коины за сторис считаются в колонке coins', async () => {
  const s = setup();
  await s.service.handleMcStory(parseInbound(who('401', 'Аня')));
  assert.equal(s.M.calls.at(-1).body.data.content.messages[0].text, 'Спасибо, что отметили AVA в сторис! 🤍\nAVA');
  const r = sends(s);
  assert.deepEqual([r[0].script, r[0].version, r[0].status, r[0].target], ['story', 'v1', 'sent', null]);
  s.store.q.coinsAdd.run(new Date(s.now() + 60e3).toISOString(), 'mc:401', 'a@b.co', 'story', 5, 'ok', 'x');
  s.now.add(3600e3);
  const rep = await s.service.funnelReport({ days: 7 });
  const row = rep.rows.find((x) => x.script === 'story');
  assert.equal(row.sent, 1); assert.equal(row.coins, 1); assert.equal(row.registered, 0);
});

// ---------- отчёт: регистрации, коины, оплаты ----------
test('отчёт: ответ в директ, регистрация IG25 по email (exact) и по времени после клика (probable), коины, оплаты ₪; когорта', async () => {
  const s = setup({ FUNNEL_REDIRECT: 'on', MC_AI: 'off' }, '2026-12-06T08:00:00Z');
  const t = (min) => new Date(Date.parse('2026-12-06T08:00:00Z') + min * 60e3).toISOString();
  follow(s, '601', 'Аня');   // A: пишет email в директ, регистрируется, платит
  follow(s, '602', 'דנה');   // B: кликает, через 10 мин регистрация без email в директе → probable
  follow(s, '603', 'Ira');   // C: только отвечает
  s.now.add(5 * 60e3);
  await say(s, '601', 'Аня', 'спасибо! моя почта anya@mail.com');
  await say(s, '603', 'Ira', 'מה המחיר?');
  const tokB = sends(s).find((x) => x.mc_key === 'mc:602').token;
  s.service.funnelClick(tokB, { ua: 'Mozilla/5.0 Instagram', ip: '1.2.3.4' });
  s.W.reds = [
    { id: 'r1', code: 'IG25', status: 'awarded', email: 'anya@mail.com', contactId: 'c1', createdDate: t(20), awardedDate: t(20) },
    { id: 'r2', code: 'IG25', status: 'awarded', email: 'dana@x.co', contactId: 'c2', createdDate: t(15) },
    { id: 'r3', code: 'IG25', status: 'pending_signup', email: 'other@x.co', contactId: 'c3', createdDate: t(300) }, // не связана — только когорта
    { id: 'r0', code: 'IG25', status: 'awarded', email: 'old@x.co', createdDate: '2026-11-01T10:00:00Z' },           // вне периода
  ];
  s.W.orders['anya@mail.com'] = [
    { id: 'o1', date: t(60), total: 360, currency: 'ILS', kind: 'booking' },
    { id: 'o2', date: t(120), total: 200, currency: 'ILS', kind: 'gift' },
    { id: 'o0', date: '2026-10-01T10:00:00Z', total: 999, kind: 'booking' }, // до регистрации — не считается
  ];
  s.W.orders['other@x.co'] = [{ id: 'o3', date: t(400), total: 440, kind: 'booking' }];
  s.now.set(t(24 * 60));
  const rep = await s.service.funnelReport({ days: 7 });
  assert.equal(rep.wixError, null);
  const w = rep.rows.find((x) => x.script === 'welcome' && x.version === 'v1');
  assert.deepEqual({ sent: w.sent, clicked: w.clicked, replied: w.replied, registered: w.registered, probable: w.registeredProbable, coins: w.coins, paid: w.paid, revenue: w.revenue, bookings: w.bookings, gifts: w.gifts },
    { sent: 3, clicked: 1, replied: 2, registered: 1, probable: 1, coins: 2, paid: 1, revenue: 560, bookings: 1, gifts: 1 });
  assert.deepEqual(rep.cohort, { total: 3, awarded: 2, matched: 2, paid: 2, revenue: 1000, paidWix: 2, paidTerminal: 0, revenueWix: 1000, revenueTerminal: 0, dups: 0, bookings: 2, gifts: 1 });
  assert.equal(rep.terminal, false);
  // HTML
  const html = renderFunnel(rep, { key: 'adm', days: 7 });
  assert.match(html, /<td>welcome<\/td><td>v1<\/td><td>3<\/td>/);
  assert.match(html, /\+1 probable/);
  assert.match(html, /₪560/);
  assert.match(html, /cohort/);
  assert.doesNotMatch(html, /anya@mail\.com/, 'в отчёте нет email');
});

test('«вероятная» связь не ставится, если в окне кликнули двое', async () => {
  const s = setup({ FUNNEL_REDIRECT: 'on' });
  follow(s, '701', 'Аня'); follow(s, '702', 'Оля');
  s.now.add(60e3);
  for (const x of sends(s)) s.service.funnelClick(x.token, { ua: 'Mozilla/5.0 Instagram' });
  s.W.reds = [{ id: 'r1', code: 'IG25', status: 'awarded', email: 'z@x.co', createdDate: new Date(s.now() + 5 * 60e3).toISOString() }];
  s.now.add(3600e3);
  const rep = await s.service.funnelReport({ days: 7 });
  const w = rep.rows[0];
  assert.equal(w.clicked, 2); assert.equal(w.registered + w.registeredProbable, 0);
  assert.equal(rep.cohort.total, 1); assert.equal(rep.cohort.matched, 0);
});

test('Wix недоступен: отчёт строится (sent/replied), ошибка показана', async () => {
  const s = setup();
  follow(s, '801', 'Аня');
  s.W.redsFail = 'Wix 403: no permission';
  s.now.add(60e3);
  const rep = await s.service.funnelReport({ days: 7 });
  assert.equal(rep.rows[0].sent, 1);
  assert.match(rep.wixError, /403/);
  assert.equal(rep.cohort, null);
  assert.match(renderFunnel(rep, { key: 'k' }), /Wix data unavailable/);
});

// ---------- /admin/funnel ----------
test('/admin/funnel и /admin/funnel.json — только с ADMIN_KEY', async () => {
  const s = setup();
  follow(s, '901', 'Аня');
  const a = await boot(s);
  try {
    assert.equal((await fetch(`${a.base}/admin/funnel`)).status, 401);
    assert.equal((await fetch(`${a.base}/admin/funnel.json?k=bad`)).status, 401);
    const r = await fetch(`${a.base}/admin/funnel?k=adm&days=30`);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /last 30 days/); assert.match(html, /<td>welcome<\/td>/);
    const j = await (await fetch(`${a.base}/admin/funnel.json?k=adm`)).json();
    assert.equal(j.days, 7); assert.equal(j.rows[0].sent, 1);
    const h = await (await fetch(`${a.base}/health`)).json();
    assert.deepEqual(h.funnel, { redirect: 'off', weekly: 'off', terminal: 'off' });
  } finally { a.close(); }
});

// ---------- еженедельная сводка ----------
test('сводка: только при FUNNEL_WEEKLY=on, вс после 10:00 по Израилю, раз в неделю; 1–2 строки вывода', async () => {
  const off = setup({}, '2026-12-06T08:30:00Z'); // вс 10:30 Израиль
  assert.equal(await off.service.processFunnelWeekly(), null);
  assert.equal(off.N.sent.length, 0);

  const s = setup({ FUNNEL_WEEKLY: 'on' }, '2026-12-06T07:30:00Z'); // вс 09:30 — ещё рано
  for (let i = 0; i < 12; i++) follow(s, String(1000 + i), 'Аня');
  assert.equal(await s.service.processFunnelWeekly(), null);
  s.now.set('2026-12-06T08:05:00Z'); // 10:05
  const r = await s.service.processFunnelWeekly();
  assert.ok(r);
  assert.equal(s.N.sent.length, 1);
  assert.match(s.N.sent[0], /ManyChat funnels · last 7 days/);
  assert.match(s.N.sent[0], /welcome\.v1<\/b>: sent 12/);
  assert.match(s.N.sent[0], /→ welcome: 0\/12 registered/);
  assert.doesNotMatch(s.N.sent[0], /mc:1000|u1000/, 'без личных данных');
  s.now.add(3600e3);
  assert.equal(await s.service.processFunnelWeekly(), null, 'второй раз в то же воскресенье — нет');
  s.now.set('2026-12-07T08:05:00Z'); // пн
  assert.equal(await s.service.processFunnelWeekly(), null);
});

test('insights: две версии с выборкой ≥ 20 — сравнение версий', () => {
  const s = setup();
  const row = (version, sent, registered) => ({ script: 'welcome', version, sent, clicked: 0, clicksTotal: 0, replied: 0, registered, registeredProbable: 0, coins: 0, paid: 0, revenue: 0, redirect: 0 });
  const cur = { rows: [row('v1', 40, 2), row('v2', 40, 6)] };
  const out = s.service.funnel.insights(cur, { rows: [] });
  assert.match(out[0], /welcome: v2 beats v1 — 15\.0% vs 5\.0% registered \(n=40\/40\)/);
  assert.ok(out.length <= 2);
});

// ---------- Wix: новые чтения (моки fetch) ----------
test('wix.promoRedemptions: Query Data Items PromoRedemptions, фильтр код + дата, страницы, нормализация', async () => {
  const calls = [];
  const page = (n, off) => Array.from({ length: n }, (_, i) => ({ id: `id${off + i}`, data: { title: 'IG25', status: 'awarded', email: ` A${off + i}@X.CO `, contactId: 'c', _createdDate: { $date: '2026-12-01T10:00:00.000Z' }, bonusCoins: 25 } }));
  const wix = createWix({ apiKey: 'k', siteId: 's', base: 'https://w.test' }, async (url, o) => {
    const b = JSON.parse(o.body); calls.push({ url, b, h: o.headers });
    return new Response(JSON.stringify({ dataItems: b.query.paging.offset === 0 ? page(100, 0) : page(3, 100) }), { status: 200 });
  });
  const r = await wix.promoRedemptions({ code: 'IG25', sinceIso: '2026-11-29T00:00:00.000Z' });
  assert.equal(calls[0].url, 'https://w.test/wix-data/v2/items/query');
  assert.equal(calls[0].b.dataCollectionId, 'PromoRedemptions');
  assert.deepEqual(calls[0].b.query.filter, { $and: [{ title: { $eq: 'IG25' } }, { _createdDate: { $gte: { $date: '2026-11-29T00:00:00.000Z' } } }] });
  assert.equal(calls[0].h.Authorization, 'k');
  assert.equal(calls.length, 2); assert.equal(calls[1].b.query.paging.offset, 100);
  assert.equal(r.length, 103);
  assert.deepEqual(r[0], { id: 'id0', code: 'IG25', status: 'awarded', email: 'a0@x.co', contactId: 'c', createdDate: '2026-12-01T10:00:00.000Z', awardedDate: null, bonusCoins: 25 });
});

test('wix.paidOrders: Search Orders по email, только PAID, сумма, тип (запись / подарочная карта)', async () => {
  const calls = [];
  const wix = createWix({ apiKey: 'k', siteId: 's', base: 'https://w.test' }, async (url, o) => {
    calls.push({ url, b: JSON.parse(o.body) });
    return new Response(JSON.stringify({ orders: [
      { id: 'o1', number: 1001, paymentStatus: 'PAID', purchasedDate: '2026-12-02T10:00:00Z', currency: 'ILS', priceSummary: { total: { amount: '360.00' } }, lineItems: [{ catalogReference: { appId: '13d21c63-b5ec-5912-8397-c3a5ddb27a97' }, productName: { original: 'Full Body 30 min' } }] },
      { id: 'o2', paymentStatus: 'PAID', createdDate: '2026-12-03T10:00:00Z', priceSummary: { total: { amount: '200' } }, lineItems: [{ catalogReference: { appId: 'x' }, productName: { original: 'AVA Gift Card' } }] },
      { id: 'o3', paymentStatus: 'NOT_PAID', createdDate: '2026-12-03T10:00:00Z', priceSummary: { total: { amount: '500' } }, lineItems: [] },
      { id: 'o4', paymentStatus: 'PAID', createdDate: '2026-11-01T10:00:00Z', priceSummary: { total: { amount: '100' } }, lineItems: [] },
    ] }), { status: 200 });
  });
  const r = await wix.paidOrders({ email: 'a@x.co', sinceIso: '2026-12-01T00:00:00Z' });
  assert.equal(calls[0].url, 'https://w.test/ecom/v1/orders/search');
  assert.deepEqual(calls[0].b, { search: { filter: { 'buyerInfo.email': 'a@x.co' }, cursorPaging: { limit: 100 } } });
  assert.deepEqual(r.map((o) => [o.id, o.total, o.kind]), [['o1', 360, 'booking'], ['o2', 200, 'gift']]);
  assert.deepEqual(await wix.paidOrders({}), []);
  await wix.paidOrders({ contactId: 'c9' });
  assert.deepEqual(calls[1].b.search.filter, { 'buyerInfo.contactId': 'c9' });
});
