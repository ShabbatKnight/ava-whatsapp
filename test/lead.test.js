// 0.8.2: «человек сам написал» → POST ${SPOT_URL}/api/spot/lead (Spot ставит метку Wix «Ads: Lead»). SPOT_LEAD_REPORT=off|on.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, fakeProvider } = require('./helpers');
const { parseInbound } = require('../server/manychat');
const { createApp } = require('../server/app');
const { createTelnyx } = require('../server/providers/telnyx');

const ID = '987654321';
const PHONE = '+972541112233';
const m = (o = {}) => parseInbound({ id: ID, first_name: 'Dana', ig_username: 'dana.l', ...o });
const tick = () => new Promise((r) => setImmediate(r));

function spotLead() {
  const L = { calls: [], replies: [] };
  L.fetch = async (url, o) => {
    L.calls.push({ url, headers: o.headers, body: JSON.parse(o.body) });
    const r = L.replies.length ? L.replies.shift() : { status: 200, json: { ok: true, matched: true } };
    if (r.hang) return new Promise(() => {});
    if (r.throw) throw new Error(r.throw);
    return new Response(JSON.stringify(r.json || {}), { status: r.status });
  };
  return L;
}
function mk(env = {}, start = '2026-12-06T09:00:00Z') {
  const L = spotLead();
  const s = setup({ MC_SECRET: 'mc-sec', MC_API_TOKEN: 'mc-tok', MC_AI: 'draft', WA_INTERNAL_TOKEN: 'int-tok', SPOT_URL: 'https://spot.test', SPOT_LEAD_REPORT: 'on', ...env }, start, { leadFetch: L.fetch });
  return { ...s, L };
}
async function mcSay(s, text, o = {}) { const r = s.service.handleMcInbound(m({ text, ...o })); if (r && r.lead && r.lead.done) await r.lead.done; await tick(); return r; }
async function waSay(s, text, o = {}) {
  const id = `w${Math.random()}`;
  await s.service.handleEvents([{ id, type: 'inbound', phone: PHONE, text, at: new Date(s.now()).toISOString(), ...o }]);
  for (let i = 0; i < 5; i++) await tick();
}
const rows = (s) => s.store.db.prepare('SELECT * FROM lead_reports ORDER BY id').all();

test('lead: по умолчанию off — ничего не пишется и не отправляется; /health leadReport.mode=off', async () => {
  const s = mk({ SPOT_LEAD_REPORT: '' });
  await mcSay(s, 'שלום, כמה עולה צילום?');
  await waSay(s, 'שלום');
  assert.equal(s.L.calls.length, 0); assert.equal(rows(s).length, 0);
  assert.equal(s.service.leadCounts().mode, 'off');
  assert.equal(mk({ SPOT_LEAD_REPORT: 'yes' }).cfg.MC.spot.lead, 'off', 'неизвестное значение — off');
});

test('lead: директ — POST /api/spot/lead с Bearer и { mc, channel: ig, at }; email, если знаем; раз в сутки; назавтра — снова', async () => {
  const s = mk();
  await mcSay(s, 'привет, сколько стоит?');
  assert.equal(s.L.calls.length, 1);
  const c = s.L.calls[0];
  assert.equal(c.url, 'https://spot.test/api/spot/lead'); assert.equal(c.headers.Authorization, 'Bearer int-tok');
  assert.deepEqual(c.body, { channel: 'ig', source: 'ig', mc: ID, at: '2026-12-06T09:00:00.000Z' });
  assert.equal(rows(s)[0].status, 'matched'); assert.equal(rows(s)[0].key, `lead:ig:${ID}:2026-12-06`);
  s.now.set('2026-12-06T15:00:00Z'); await mcSay(s, 'и ещё вопрос');
  s.now.set('2026-12-06T21:30:00Z'); await mcSay(s, 'спасибо'); // 23:30 по Израилю — ещё тот же день
  assert.equal(s.L.calls.length, 1, 'один вызов в сутки');
  s.now.set('2026-12-06T22:30:00Z'); // 00:30 следующего дня по Израилю
  s.store.q.kvSet.run(`mcemail:mc:${ID}`, 'Dana@Example.com');
  await mcSay(s, 'доброе утро');
  assert.equal(s.L.calls.length, 2);
  assert.deepEqual(s.L.calls[1].body, { channel: 'ig', source: 'ig', mc: ID, at: '2026-12-06T22:30:00.000Z', email: 'dana@example.com' });
});

test('lead: директ — STOP, пустой текст (нажатие без текста) и повтор того же текста — не сообщаем', async () => {
  const s = mk();
  await mcSay(s, 'STOP');
  await mcSay(s, 'стоп');
  await mcSay(s, '');
  assert.equal(s.L.calls.length, 0);
  await mcSay(s, 'вопрос');
  assert.equal(s.L.calls.length, 1);
  s.store.db.prepare('DELETE FROM lead_reports').run(); s.L.calls.length = 0; // снять дневной лимит, чтобы проверить именно дубль
  await mcSay(s, 'вопрос');
  assert.equal(s.L.calls.length, 0, 'повтор того же текста за MC_DUP_SEC — не новое сообщение');
});

test('lead: WhatsApp — { phone E.164, channel: wa }; кнопка шаблона, STOP, правка — не сообщаем', async () => {
  const s = mk();
  await waSay(s, 'אפשר לשנות שעה?', { button: true });
  await waSay(s, 'STOP');
  await waSay(s, 'x', { subtype: 'edit' });
  assert.equal(s.L.calls.length, 0);
  s.store.q.stopDel.run(PHONE);
  await waSay(s, 'שלום, יש לי שאלה');
  assert.equal(s.L.calls.length, 1);
  assert.deepEqual(s.L.calls[0].body, { channel: 'wa', phone: PHONE, at: '2026-12-06T09:00:00.000Z' });
  await waSay(s, 'עוד שאלה');
  assert.equal(s.L.calls.length, 1, 'раз в сутки');
  // разные каналы одного человека — разные ключи
  await mcSay(s, 'hi');
  assert.equal(s.L.calls.length, 2);
  // Telnyx: ответ кнопкой (body.type button / interactive) → button: true
  const tx = createTelnyx({ apiKey: 'k', from: '+972500000000', publicKey: '' });
  const ev = tx.parseWebhook({ data: { id: 'e1', event_type: 'message.received', payload: { from: { phone_number: PHONE }, body: { type: 'button', text: { body: 'כן' } } } } })[0];
  assert.equal(ev.button, true);
  const ev2 = tx.parseWebhook({ data: { id: 'e2', event_type: 'message.received', payload: { from: { phone_number: PHONE }, body: { type: 'text', text: { body: 'שלום' } } } } })[0];
  assert.equal(ev2.button, false);
});

test('lead: сеть / 5xx — повтор раз в 5 мин через планировщик; не дольше 2 ч', async () => {
  const s = mk();
  s.L.replies.push({ throw: 'ECONNRESET' }, { status: 502 });
  await mcSay(s, 'вопрос');
  assert.equal(rows(s)[0].status, 'pending'); assert.equal(rows(s)[0].next_at, '2026-12-06T09:05:00.000Z');
  s.now.set('2026-12-06T09:03:00Z'); await s.service.processLeadDue();
  assert.equal(s.L.calls.length, 1, 'рано');
  s.now.set('2026-12-06T09:05:00Z'); await s.service.processLeadDue();
  assert.equal(s.L.calls.length, 2); assert.equal(rows(s)[0].status, 'pending'); assert.match(rows(s)[0].error, /HTTP 502/);
  s.now.set('2026-12-06T09:10:00Z'); await s.service.processLeadDue();
  assert.equal(s.L.calls.length, 3); assert.equal(rows(s)[0].status, 'matched'); assert.equal(rows(s)[0].tries, 3);
  assert.deepEqual(s.L.calls[2].body, s.L.calls[0].body, 'то же тело (at — время сообщения)');
  // повторы кончились
  const t = mk();
  for (let i = 0; i < 40; i++) t.L.replies.push({ status: 503 });
  await mcSay(t, 'вопрос');
  for (let k = 5; k <= 130; k += 5) { t.now.set(new Date(Date.parse('2026-12-06T09:00:00Z') + k * 60e3).toISOString()); await t.service.processLeadDue(); }
  assert.equal(rows(t)[0].status, 'failed'); assert.match(rows(t)[0].error, /retries exhausted/);
  const n = t.L.calls.length; assert.ok(n >= 24 && n <= 25, String(n));
  t.now.set('2026-12-06T12:00:00Z'); await t.service.processLeadDue(); assert.equal(t.L.calls.length, n);
});

test('lead: 404 (эндпоинт ещё не выкачен) и другие 4xx — в лог, без повторов; 200 matched=false — unmatched', async () => {
  const s = mk();
  s.L.replies.push({ status: 404, json: { error: 'not found' } });
  await mcSay(s, 'вопрос');
  assert.equal(rows(s)[0].status, 'rejected'); assert.match(rows(s)[0].error, /HTTP 404/);
  s.now.set('2026-12-06T10:00:00Z'); await s.service.processLeadDue(); await mcSay(s, 'ещё');
  assert.equal(s.L.calls.length, 1);
  const t = mk();
  t.L.replies.push({ status: 200, json: { ok: true, matched: false } });
  await waSay(t, 'שלום');
  assert.equal(rows(t)[0].status, 'unmatched');
});

test('lead: не блокирует ответ — Spot висит, вход отвечает сразу и сообщение уходит в ИИ-очередь; таймаут → повтор', async () => {
  const s = mk();
  s.L.replies.push({ hang: true });
  const r = s.service.handleMcInbound(m({ text: 'вопрос' }));
  assert.equal(r.status, 'stored'); assert.ok(r.lead.queued);
  assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM inbox WHERE phone=?").get(`mc:${ID}`).n, 1);
  // вход ManyChat по HTTP отвечает 200 сразу, даже если Spot не отвечает
  const app = createApp({ cfg: s.cfg, service: s.service, store: s.store, provider: fakeProvider().api });
  const srv = await new Promise((x) => { const y = app.listen(0, '127.0.0.1', () => x(y)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  s.L.replies.push({ hang: true });
  const res = await fetch(`${base}/mc/inbound`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AVA-Key': 'mc-sec' }, body: JSON.stringify({ id: '111', text: 'hello' }) });
  assert.equal(res.status, 200);
  const h = await (await fetch(`${base}/health`)).json();
  srv.close();
  assert.equal(h.version, require('../package.json').version); assert.equal(h.leadReport.mode, 'on'); assert.equal(h.leadReport.configured, true);
  assert.equal(h.leadReport.last30d.ig.sending, 2);
  // зависшая отправка (рестарт) через 10 мин возвращается в очередь
  s.now.set('2026-12-06T09:11:00Z'); s.L.replies.length = 0;
  await s.service.processLeadDue();
  assert.equal(rows(s).filter((x) => x.status === 'matched').length, 2);
});

test('lead: SPOT_URL или WA_INTERNAL_TOKEN не задан — не сообщаем', async () => {
  const s = mk({ SPOT_URL: '' });
  await mcSay(s, 'вопрос'); await waSay(s, 'שלום');
  assert.equal(s.L.calls.length, 0); assert.equal(rows(s).length, 0);
  assert.equal(s.service.leadCounts().configured, false);
});

test('0.8.3 lead: Messenger / TikTok — channel для Spot остаётся ig, реальный канал в source; /health leadReport.bySource', async () => {
  const s = mk();
  await mcSay(s, 'hello from messenger', { channel: 'facebook' });
  assert.deepEqual(s.L.calls[0].body, { channel: 'ig', source: 'fb', mc: ID, at: '2026-12-06T09:00:00.000Z' });
  const t = mk();
  await mcSay(t, 'hi from tiktok', { channel: 'tt' });
  assert.equal(t.L.calls[0].body.channel, 'ig'); assert.equal(t.L.calls[0].body.source, 'tt');
  assert.equal(rows(t)[0].source, 'tt'); assert.equal(rows(t)[0].key, `lead:ig:${ID}:2026-12-06`, 'ключ — по человеку, не по каналу');
  await waSay(t, 'שלום מוואטסאפ');
  const c = t.service.leadCounts();
  assert.deepEqual(c.bySource, { tt: { matched: 1 }, wa: { matched: 1 } });
  assert.deepEqual(c.last30d, { ig: { matched: 1 }, wa: { matched: 1 } }, 'прежняя разбивка по channel не изменилась');
});
