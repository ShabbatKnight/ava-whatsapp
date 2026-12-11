// 0.12.0: приветствие m1 — бонусные минуты новому подписчику (решение Влада 7.12.2026), A/B с v1 (IG25).
// Личная ссылка /s/<код> создаётся в терминале в момент подписки (POST /api/integrations/ig-follow/link),
// оплата видна в отчёте по статусу ссылки (POST /api/integrations/ig-follow/status).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { createService } = require('../server/service');
const { createApp } = require('../server/app');
const { createManychat, parseInbound } = require('../server/manychat');
const { createPayLinks } = require('../server/paySales');
const { WELCOME, WELCOME_MINUTES, WELCOME_OTHER_LINE } = require('../server/mcCoins');
const { fakeWix, fakeProvider, clock } = require('./helpers');

const FOLLOW = (l) => `https://www.anivea.com${l === 'en' ? '' : `/${l}`}/account/my-account?promo=IG25&utm_source=instagram&utm_medium=instagram&utm_campaign=follow-b1`;
const M1 = '{"welcome":{"m1":100}}';

function setup(env = {}, term = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-min-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_AI: 'off', WA_ADMIN_KEY: 'adm', MC_SECRET: 'mc-sec', MC_API_TOKEN: 'mc-tok',
    PAY_LINKS_SECRET: 'link-sec', PAY_LINKS_URL: 'https://pay.test', FUNNEL_VARIANTS: M1, ...env });
  const store = openDb(dir);
  const now = clock('2026-12-07T10:00:00Z');
  const manychat = createManychat({ apiToken: cfg.MC.apiToken, base: 'https://mc.test' }, async () => new Response(JSON.stringify({ status: 'success' }), { status: 200 }));
  const A = { calls: [] };
  const ai = { configured: () => true, async decide(i) { A.calls.push(i); return { action: 'none', reply: '' }; } };
  const N = { drafts: [], sent: [] };
  const notifier = { async draft(p) { N.drafts.push(p); }, async handoff() {}, async send(h) { N.sent.push(h); return { ok: true }; }, configured: () => true };
  // терминал: ссылки и статусы
  const T = { calls: [], n: 0, status: {}, fail: term.fail || null };
  const payLinks = createPayLinks(cfg.PAY_LINKS, async (url, o) => {
    const body = JSON.parse(o.body);
    T.calls.push({ url, body, secret: o.headers['x-ava-secret'] });
    if (T.fail) { if (T.fail === 'timeout') throw Object.assign(new Error('aborted'), { name: 'AbortError' }); return new Response('{}', { status: 500 }); }
    if (url.endsWith('/link')) { T.n++; return new Response(JSON.stringify({ code: `C${T.n}`, url: `https://pay.test/s/C${T.n}`, expiresAt: 1 }), { status: 200 }); }
    const links = {}; for (const c of body.codes) links[c] = T.status[c] || { opened: false, claimed: false, amount: 0 };
    return new Response(JSON.stringify({ links }), { status: 200 });
  });
  const W = fakeWix();
  W.api.promoRedemptions = async () => [];
  W.api.paidOrders = async () => [];
  const service = createService({ cfg, store, provider: fakeProvider().api, wix: W.api, now, ai, notifier, manychat, payLinks });
  return { cfg, store, now, A, N, T, service };
}
const who = (id, first, extra = {}) => ({ subscriber_id: id, channel: 'instagram', first_name: first, ig_username: `u${id}`, ...extra });
const follow = (s, id, first) => s.service.handleMcFollow(parseInbound(who(id, first)));
const say = (s, id, first, text) => s.service.handleMcInbound(parseInbound({ ...who(id, first), text, last_input_text: text }));
const sends = (s) => s.store.db.prepare('SELECT * FROM funnel_sends ORDER BY id').all();

test('m1: личная ссылка из терминала в приветствии; язык по имени; в воронке welcome.m1 с кодом ссылки', async () => {
  const s = setup();
  const ru = await follow(s, '1', 'Аня');
  assert.deepEqual(ru, { welcome: WELCOME_MINUTES.ru('https://pay.test/s/C1'), lang: 'ru', skip: false,
    body: 'Привет! Спасибо, что подписались на AVA 🤍 Подарок новым подписчикам: платите за сессию как обычно, а снимаете на треть дольше — 20 минут вместо 15, 40 вместо 30, 60 вместо 45.\n\nПредложение действует 24 часа: оплатите сейчас, а дату выберете, когда удобно, — в течение 3 месяцев 👇',
    btn1: 'Выбрать сессию', url1: 'https://pay.test/s/C1', btn2: '', url2: '' });
  assert.doesNotMatch(ru.body, /https?:/, 'в тексте для кнопок ссылок нет');
  assert.match(ru.welcome, /20 минут вместо 15, 40 вместо 30, 60 вместо 45\.\n\nПредложение действует 24 часа: оплатите сейчас, а дату выберете, когда удобно, — в течение 3 месяцев 👇\n/);
  const he = await follow(s, '2', 'דנה');
  assert.equal(he.welcome, WELCOME_MINUTES.he('https://pay.test/s/C2'));
  const other = await follow(s, '3', 'John');
  assert.equal(other.welcome, `${WELCOME_MINUTES.he('https://pay.test/s/C3')}\n\n${WELCOME_OTHER_LINE}`, 'язык не определён — иврит + строка EN');
  assert.deepEqual(s.T.calls.map((c) => [c.url, c.body.mcKey, c.body.lang, c.body.ig, c.body.hours, c.secret]), [
    ['https://pay.test/api/integrations/ig-follow/link', 'mc:1', 'ru', 'u1', 24, 'link-sec'],
    ['https://pay.test/api/integrations/ig-follow/link', 'mc:2', 'he', 'u2', 24, 'link-sec'],
    ['https://pay.test/api/integrations/ig-follow/link', 'mc:3', 'he', 'u3', 24, 'link-sec'],
  ]);
  const r = sends(s);
  assert.deepEqual(r.map((x) => [x.script, x.version, x.target, JSON.parse(x.meta).linkCode]), [
    ['welcome', 'm1', 'https://pay.test/s/C1', 'C1'], ['welcome', 'm1', 'https://pay.test/s/C2', 'C2'], ['welcome', 'm1', 'https://pay.test/s/C3', 'C3']]);
  // повторная подписка — без нового приветствия и без новой ссылки
  assert.deepEqual(await follow(s, '1', 'Аня'), { welcome: '', skip: true });
  assert.equal(s.T.calls.length, 3);
});

test('m1: терминал упал / не ответил → приветствие v1 (IG25), в воронке v1, Владу в Telegram', async () => {
  for (const fail of ['500', 'timeout']) {
    const s = setup({}, { fail });
    const w = await follow(s, '10', 'Аня');
    assert.equal(w.welcome, WELCOME.ru(FOLLOW('ru')), fail);
    assert.equal(sends(s)[0].version, 'v1');
    assert.equal(s.N.sent.length, 1); assert.match(s.N.sent[0], /bonus-minutes link failed/);
  }
});

test('m1 без PAY_LINKS_SECRET → v1 даже при весе m1 100; по умолчанию (без FUNNEL_VARIANTS) — v1 синхронно, терминал не вызывается', () => {
  const s = setup({ PAY_LINKS_SECRET: '' });
  const w = follow(s, '20', 'Аня');
  assert.ok(!(w instanceof Promise));
  assert.equal(w.welcome, WELCOME.ru(FOLLOW('ru')));
  assert.equal(sends(s)[0].version, 'v1');
  const s2 = setup({ FUNNEL_VARIANTS: '' });
  assert.equal(follow(s2, '21', 'דנה').welcome, WELCOME.he(FOLLOW('he')));
  assert.equal(s2.T.calls.length, 0);
});

test('A/B 50/50: каждый контакт стабильно в своей версии, примерно поровну', async () => {
  const s = setup({ FUNNEL_VARIANTS: '{"welcome":{"v1":50,"m1":50}}' });
  const n = { v1: 0, m1: 0 };
  for (let i = 0; i < 200; i++) await follow(s, String(1000 + i), 'Аня');
  for (const r of sends(s)) n[r.version]++;
  assert.ok(n.v1 > 70 && n.m1 > 70, JSON.stringify(n));
  assert.equal(s.T.calls.length, n.m1, 'ссылка создаётся только для m1');
});

test('отчёт: m1 — открытия и оплаты по статусу ссылки (тест ₪1 не считается); A/B сравнивается по оплатам', async () => {
  const s = setup({ FUNNEL_VARIANTS: '{"welcome":{"v1":50,"m1":50}}' });
  for (let i = 0; i < 60; i++) await follow(s, String(2000 + i), 'Аня');
  const m = sends(s).filter((x) => x.version === 'm1').map((x) => JSON.parse(x.meta).linkCode);
  s.T.status[m[0]] = { opened: true, claimed: true, amount: 360, offerId: 'comfortable-40', test: false };
  s.T.status[m[1]] = { opened: true, claimed: false, amount: 0 };
  s.T.status[m[2]] = { opened: true, claimed: true, amount: 1, test: true };
  const rep = await s.service.funnelReport({ days: 7 });
  const m1 = rep.rows.find((r) => r.version === 'm1');
  assert.equal(m1.minutes, true); assert.equal(m1.opened, 3); assert.equal(m1.paid, 1); assert.equal(m1.revenue, 360); assert.equal(m1.tests, 1);
  assert.equal(m1.registered, 0);
  const st = s.T.calls.filter((c) => c.url.endsWith('/status'));
  assert.equal(st.length, 1); assert.deepEqual(st[0].body.codes.sort(), [...m].sort());
});

test('смена языка после m1: та же личная ссылка, текст минут на нужном языке (новая ссылка не создаётся)', async () => {
  const s = setup({ MC_AI: 'draft' });
  const w = await follow(s, '30', 'Alyona');
  assert.equal(w.lang, 'he');
  s.now.add(3 * 60e3);
  await say(s, '30', 'Alyona', 'Русский язык пожалуйста');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.A.calls.length, 0);
  assert.equal(s.N.drafts[0].reply, `Конечно! ${WELCOME_MINUTES.ru('https://pay.test/s/C1').replace(/^Привет! /, '')}`);
  assert.equal(s.T.calls.filter((c) => c.url.endsWith('/link')).length, 1);
});

test('ИИ видит предложение минут и личную ссылку, а не IG25', async () => {
  const s = setup({ MC_AI: 'draft' });
  await follow(s, '40', 'Аня');
  s.now.add(3 * 60e3);
  await say(s, '40', 'Аня', 'А сколько стоит?');
  s.now.add(60e3); await s.service.processAiDue();
  const ctx = JSON.stringify(s.A.calls[0]);
  assert.match(ctx, /бонусные минуты/); assert.match(ctx, /pay\.test\/s\/C1/); assert.match(ctx, /Коины IG25 этому клиенту не предлагай/);
});

test('HTTP /mc/follow: m1 отвечает текстом со ссылкой (асинхронно)', async () => {
  const s = setup();
  const app = createApp({ cfg: s.cfg, service: s.service, store: s.store, provider: fakeProvider().api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/mc/follow`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ava-key': 'mc-sec' }, body: JSON.stringify(who('50', 'Аня')) });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.welcome, WELCOME_MINUTES.ru('https://pay.test/s/C1')); assert.equal(j.skip, false);
  } finally { srv.close(); }
});

// ---------- 7.12 (раунд 2): m2 — минуты + коины, A/B/C ----------
const { WELCOME_COMBO } = require('../server/mcCoins');
const FOLLOW_M2 = (l) => FOLLOW(l).replace('follow-b1', 'follow-m2');

test('m2: минуты + ниже регистрация с IG25 (utm follow-m2), между абзацами пустая строка', async () => {
  const s = setup({ FUNNEL_VARIANTS: '{"welcome":{"m2":100}}' });
  const ru = await follow(s, '60', 'Аня');
  assert.equal(ru.welcome, WELCOME_COMBO.ru('https://pay.test/s/C1', FOLLOW_M2('ru')));
  assert.match(ru.welcome, /👇\nhttps:\/\/pay\.test\/s\/C1\n\nА если ещё и зарегистрируетесь на сайте — получите 25 AVA Coins/);
  const other = await follow(s, '61', 'John');
  assert.equal(other.welcome, `${WELCOME_COMBO.he('https://pay.test/s/C2', FOLLOW_M2('he'))}\n\n${WELCOME_OTHER_LINE}`);
  assert.deepEqual(sends(s).map((x) => x.version), ['m2', 'm2']);
});

test('m2 в отчёте: регистрация IG25 по email считается, оплата — по ссылке; терминал упал → v1', async () => {
  const s = setup({ FUNNEL_VARIANTS: '{"welcome":{"m2":100}}' });
  await follow(s, '70', 'Аня');
  s.now.add(60e3);
  await say(s, '70', 'Аня', 'моя почта anya@mail.com');
  s.T.status.C1 = { opened: true, claimed: true, amount: 335, offerId: 'comfortable-40', test: false };
  const rep = await s.service.funnelReport({ days: 7 });
  const row = rep.rows.find((r) => r.version === 'm2');
  assert.equal(row.paid, 1); assert.equal(row.revenue, 335); assert.equal(row.opened, 1);
  const f = setup({ FUNNEL_VARIANTS: '{"welcome":{"m2":100}}' }, { fail: '500' });
  assert.equal((await follow(f, '71', 'Аня')).welcome, WELCOME.ru(FOLLOW('ru')));
});

test('A/B/C: v1 / m1 / m2 по трети, контакт стабильно в своей версии', async () => {
  const s = setup({ FUNNEL_VARIANTS: '{"welcome":{"v1":34,"m1":33,"m2":33}}' });
  for (let i = 0; i < 300; i++) await follow(s, String(5000 + i), 'Аня');
  const n = { v1: 0, m1: 0, m2: 0 };
  for (const r of sends(s)) n[r.version]++;
  assert.ok(n.v1 > 70 && n.m1 > 70 && n.m2 > 70, JSON.stringify(n));
  assert.equal(s.T.calls.length, n.m1 + n.m2);
});

test('смена языка после m2: тот же текст с обеими ссылками на нужном языке', async () => {
  const s = setup({ MC_AI: 'draft', FUNNEL_VARIANTS: '{"welcome":{"m2":100}}' });
  await follow(s, '80', 'Alyona');
  s.now.add(3 * 60e3);
  await say(s, '80', 'Alyona', 'English please');
  s.now.add(60e3); await s.service.processAiDue();
  assert.match(s.N.drafts[0].reply, /pay\.test\/s\/C1/);
  assert.match(s.N.drafts[0].reply, /utm_campaign=follow-m2/);
  assert.match(s.N.drafts[0].reply, /25 AVA Coins to pay for part of this session/);
});
