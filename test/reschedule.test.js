// 0.9.0 — перенос по просьбе клиента: реальные слоты Wix, ≥ 24 ч — ссылка самопереноса, < 24 ч — запрос Владу с кнопкой,
// «перенесли» — только после ответа Wix; нет слотов / ошибка — Владу; флаг RESCHEDULE_SLOTS=off|dry|on.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setup, fakeWix, fakeProvider, clock } = require('./helpers');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { createService } = require('../server/service');
const { createApp } = require('../server/app');
const { createManychat, parseInbound } = require('../server/manychat');
const { isRescheduleRequest, parseChoice, pickOffers, langOf, extractContacts } = require('../server/reschedule');

const PHONE = '+972541112233';
const NOW = '2026-12-03T10:00:00Z'; // чт 12:00 по Израилю
// «перенесли» в любом виде — клиенту нельзя, пока Wix не подтвердил
const MOVED = /перенесли|we've moved|we have moved|rescheduled your|העברנו את הסשן/i;

function fakeAi() {
  const A = { calls: [] };
  A.api = { configured: () => true, async decide(input) { A.calls.push(input); return { action: 'handoff', reply: 'Передали администратору.', lang: 'ru', urgency: 'normal', reason: 'ai' }; } };
  return A;
}
function fakeNotifier() {
  const N = { drafts: [], handoffs: [], reschedules: [], alerts: [] };
  N.api = {
    configured: () => true,
    async draft(p) { N.drafts.push(p); }, async handoff(p) { N.handoffs.push(p); },
    async reschedule(p) { N.reschedules.push(p); }, async alert(t) { N.alerts.push(t); },
  };
  return N;
}
const slot = (local, min = 30) => {
  const [d, t] = local.split('T'); const [h, m] = t.split(':').map(Number);
  const e = h * 60 + m + min;
  return { localStart: `${d}T${t}:00`, localEnd: `${d}T${String(Math.floor(e / 60)).padStart(2, '0')}:${String(e % 60).padStart(2, '0')}:00`, serviceId: 'svc-full', scheduleId: 'sch-1', location: { id: 'loc-1', locationType: 'BUSINESS' } };
};

function boot(env = {}) {
  const A = fakeAi(); const N = fakeNotifier();
  const s = setup({ WA_AI: 'on', RESCHEDULE_SLOTS: 'on', RESCHEDULE_LEAD_MIN: '60', WA_ADMIN_KEY: 'adm', ...env }, NOW, { ai: A.api, notifier: N.api });
  return { ...s, A, N };
}
async function say(s, id, text, addMs = 1000) {
  s.now.add(addMs);
  await s.service.handleEvents([{ id, type: 'inbound', phone: PHONE, text, at: new Date(s.now()).toISOString() }]);
  return s.service.handleAiBatch(PHONE);
}
const clientTexts = (s) => s.P.texts.filter((t) => t.to === PHONE).map((t) => t.text);

// ---------- чистые функции ----------
test('распознавание просьбы о переносе: RU / EN / HE и ложные срабатывания', () => {
  for (const t of ['Можно перенести съёмку на другой день?', 'хотим перенос', 'Can I reschedule my session?', 'could we move my booking to another day', 'אפשר להעביר את הסשן למחר?', 'אפשר לשנות את המועד?', 'מועד אחר בבקשה']) assert.ok(isRescheduleRequest(t), t);
  for (const t of ['Сколько стоит съёмка?', 'Как перевести деньги?', 'רוצה להעביר שובר לחברה', 'What time do you open?', 'כמה זה עולה?']) assert.equal(isRescheduleRequest(t), false, t);
});

test('язык, контакты, выбор варианта, подбор слотов', () => {
  assert.equal(langOf(['Hi', 'можно перенести?']), 'ru');
  assert.equal(langOf(['אפשר להעביר?']), 'he');
  assert.equal(langOf(['can I reschedule?']), 'en');
  const c = extractContacts(['мой номер 054-111-2233, почта Dana@Mail.com']);
  assert.deepEqual(c.phones, [PHONE]); assert.deepEqual(c.emails, ['dana@mail.com']);

  const tz = 'Asia/Jerusalem';
  const offers = pickOffers([slot('2026-12-03T13:00'), slot('2026-12-03T14:00'), slot('2026-12-03T14:30'), slot('2026-12-03T16:00'), slot('2026-12-05T11:00'), slot('2026-12-05T12:00')],
    { nowMs: Date.parse(NOW), currentStartMs: 0, leadMin: 120, gapMin: 60, n: 3, tz });
  assert.deepEqual(offers.map((o) => o.localStart), ['2026-12-03T14:00:00', '2026-12-03T16:00:00', '2026-12-05T11:00:00'], 'не раньше +2 ч, шаг ≥ 60 мин, 3 варианта');
  assert.equal(offers[0].startIso, '2026-12-03T12:00:00.000Z');

  assert.equal(parseChoice('2', offers, tz), 1);
  assert.equal(parseChoice('второй', offers, tz), 1);
  assert.equal(parseChoice('Давайте вариант 3!', offers, tz), 2);
  assert.equal(parseChoice('השני', offers, tz), 1);
  assert.equal(parseChoice('16:00 подходит', offers, tz), 1);
  assert.equal(parseChoice('у нас будет 2 человека и собака, это ок?', offers, tz), null, 'число внутри фразы — не выбор');
  assert.equal(parseChoice('14:00 или 16:00', offers, tz), null, 'два варианта — неоднозначно');
});

// ---------- ≥ 24 ч: ссылка самопереноса ----------
test('≥ 24 ч до сессии → 2–3 реальных слота той же услуги + ссылка /b/, Wix не меняется, ИИ не вызывается', async () => {
  const s = boot();
  s.W.booking({ id: 'b-far', startDate: '2026-12-06T10:00:00.000Z', addOnIds: ['addon-30'] });
  s.W.slots = [slot('2026-12-04T11:00'), slot('2026-12-04T15:00'), slot('2026-12-05T10:00')];
  const r = await say(s, 'e1', 'Здравствуйте! Можно перенести съёмку на другой день?');
  assert.equal(r, 'answered');
  const [t] = clientTexts(s);
  assert.match(t, /Перенести можно бесплатно/);
  assert.match(t, /пт, 4\.12 в 11:00, пт, 4\.12 в 15:00, сб, 5\.12 в 10:00/);
  assert.match(t, /\/b\/[A-Za-z0-9_-]{22}/);
  assert.doesNotMatch(t, MOVED);
  assert.equal(s.A.calls.length, 0, 'модель не вызывалась');
  assert.equal(s.W.rescheduled.length, 0, 'Wix не менялся');
  assert.equal(s.W.slotQueries[0].serviceId, 'svc-full');
  assert.deepEqual(s.W.slotQueries[0].addOnIds, ['addon-30'], 'слоты той же длительности (допуслуга)');
  assert.equal(s.W.slotQueries[0].timeZone, 'Asia/Jerusalem');
  const code = t.match(/\/b\/([A-Za-z0-9_-]{22})/)[1];
  assert.equal(s.store.q.linkGet.get(code).booking_id, 'b-far', 'ссылка ведёт на страницу переноса этой брони');
  assert.equal(s.store.q.rsLast.get(PHONE).status, 'link');
});

// ---------- < 24 ч: запрос Владу, «перенесли» только после Wix ----------
test('< 24 ч → варианты → выбор → запрос Владу с кнопкой; клиенту «передали», НЕ «перенесли»; после кнопки и ответа Wix — «перенесли»', async () => {
  const s = boot();
  s.W.booking({ id: 'b-soon', startDate: '2026-12-04T08:00:00.000Z', revision: '7' }); // пт 10:00, через 22 ч
  s.W.slots = [slot('2026-12-03T13:00'), slot('2026-12-03T14:00'), slot('2026-12-03T14:30'), slot('2026-12-03T16:00'), slot('2026-12-04T10:00'), slot('2026-12-05T11:00')];

  assert.equal(await say(s, 'e1', 'Can I reschedule my session? Something came up'), 'answered');
  const offer = clientTexts(s)[0];
  assert.match(offer, /less than 24 hours away/);
  assert.match(offer, /1\) Thu, 3 Dec at 14:00\n2\) Thu, 3 Dec at 16:00\n3\) Sat, 5 Dec at 11:00/);
  assert.equal(s.N.reschedules.length, 0, 'Владу пока ничего — клиент ещё не выбрал');

  assert.equal(await say(s, 'e2', '2'), 'answered');
  const ack = clientTexts(s)[1];
  assert.match(ack, /passed your request for Thu, 3 Dec at 16:00/);
  for (const t of clientTexts(s)) assert.doesNotMatch(t, MOVED, 'до подтверждения Wix — ни слова «перенесли»');
  assert.equal(s.W.rescheduled.length, 0, 'Wix не трогали');
  assert.equal(s.N.reschedules.length, 1);
  const req = s.N.reschedules[0];
  assert.equal(req.newWhen, 'Thu, 3 Dec at 16:00');
  assert.equal(req.oldWhen, 'Fri, 4 Dec at 10:00');
  const u = new URL(req.link);
  const id = Number(u.pathname.split('/').pop());
  assert.ok(s.service.checkRescheduleLink(id, u.searchParams.get('e'), u.searchParams.get('s')), 'ссылка-кнопка подписана');
  assert.equal(s.service.checkRescheduleLink(id, u.searchParams.get('e'), 'x'.repeat(32)), false);

  // клиент пишет ещё раз, пока Влад не нажал — обычный ИИ (guard), бот перенос не подтверждает
  await say(s, 'e3', 'Ok thanks, so it is moved?');
  for (const t of clientTexts(s)) assert.doesNotMatch(t, MOVED);

  const r = await s.service.decideReschedule(id, 'confirm');
  assert.equal(r.ok, true); assert.equal(r.status, 'done');
  assert.equal(s.W.rescheduled.length, 1);
  const call = s.W.rescheduled[0];
  assert.equal(call.bookingId, 'b-soon'); assert.equal(call.revision, '7');
  assert.deepEqual(call.slot, { serviceId: 'svc-full', scheduleId: 'sch-1', startDate: '2026-12-03T14:00:00.000Z', endDate: '2026-12-03T14:30:00.000Z', timezone: 'Asia/Jerusalem', location: { id: 'loc-1', locationType: 'OWNER_BUSINESS' } });
  const last = clientTexts(s).at(-1);
  assert.match(last, /we've moved your session to Thu, 3 Dec at 16:00/);
  assert.equal(s.store.q.rsGet.get(id).status, 'done');
  // повторное нажатие ничего не делает
  assert.equal((await s.service.decideReschedule(id, 'confirm')).ok, false);
  assert.equal(s.W.rescheduled.length, 1);
});

test('< 24 ч: Wix отказал / не подтвердил новое время / слот заняли → клиенту НЕ пишем «перенесли», Владу — сообщение', async () => {
  for (const kase of ['fail', 'noop', 'taken', 'changed']) {
    const s = boot();
    s.W.booking({ id: 'b-soon', startDate: '2026-12-04T08:00:00.000Z' });
    s.W.slots = [slot('2026-12-03T14:00'), slot('2026-12-03T16:00')];
    await say(s, 'e1', 'Можно перенести на сегодня?');
    await say(s, 'e2', '14:00');
    const id = s.store.q.rsLast.get(PHONE).id;
    assert.equal(s.store.q.rsGet.get(id).status, 'requested');
    if (kase === 'fail') s.W.rescheduleFail = 'Wix 428: reschedule policy';
    if (kase === 'noop') s.W.rescheduleNoop = true;
    if (kase === 'taken') s.W.slots = [slot('2026-12-03T16:00')];
    if (kase === 'changed') s.W.bookings.get('b-soon').startDate = '2026-12-04T09:00:00.000Z';
    const before = s.P.texts.length;
    const r = await s.service.decideReschedule(id, 'confirm');
    assert.equal(r.ok, false, kase);
    assert.equal(s.P.texts.length, before, `${kase}: клиенту ничего`);
    for (const t of clientTexts(s)) assert.doesNotMatch(t, MOVED, kase);
    assert.equal(s.store.q.rsGet.get(id).status, 'failed', kase);
    assert.match(s.N.alerts.at(-1), /NOT done/, kase);
    if (kase === 'taken' || kase === 'changed') assert.equal(s.W.rescheduled.length, 0, `${kase}: Wix не вызывали`);
  }
});

test('Влад отклонил → Wix не трогаем, клиенту ничего', async () => {
  const s = boot();
  s.W.booking({ id: 'b-soon', startDate: '2026-12-04T08:00:00.000Z' });
  s.W.slots = [slot('2026-12-03T14:00'), slot('2026-12-03T16:00')];
  await say(s, 'e1', 'אפשר להעביר את הסשן למועד אחר?');
  assert.match(clientTexts(s)[0], /פחות מ-24 שעות/);
  await say(s, 'e2', 'הראשון');
  assert.match(clientTexts(s)[1], /שלחנו לצוות את הבקשה/);
  const id = s.store.q.rsLast.get(PHONE).id;
  const n = s.P.texts.length;
  assert.deepEqual(await s.service.decideReschedule(id, 'decline'), { ok: true, status: 'declined' });
  assert.equal(s.W.rescheduled.length, 0); assert.equal(s.P.texts.length, n);
});

// ---------- нет слотов / нет записи / ошибка → Владу ----------
test('нет свободных слотов → передача Владу; клиенту «передали», без вариантов и без «перенесли»', async () => {
  const s = boot();
  s.W.booking({ id: 'b-soon', startDate: '2026-12-04T08:00:00.000Z' });
  s.W.slots = [];
  assert.equal(await say(s, 'e1', 'Можно перенести съёмку?'), 'handoff');
  assert.deepEqual(clientTexts(s), ['Передали ваш запрос администратору — скоро ответим здесь.']);
  assert.match(s.N.handoffs[0].reason, /no free slots/);
  assert.equal(s.N.reschedules.length, 0);
  assert.equal(s.A.calls.length, 0);
});

test('ошибка Wix при поиске слотов / нет записи / две записи → Владу', async () => {
  let s = boot();
  s.W.booking({ id: 'b-soon', startDate: '2026-12-04T08:00:00.000Z' });
  s.W.slotsFail = true;
  assert.equal(await say(s, 'e1', 'Можно перенести съёмку?'), 'handoff');
  assert.match(s.N.handoffs[0].reason, /free slots read failed/);

  s = boot();
  assert.equal(await say(s, 'e1', 'Можно перенести съёмку?'), 'handoff');
  assert.match(s.N.handoffs[0].reason, /no upcoming confirmed booking/);

  s = boot();
  s.W.booking({ id: 'b1', startDate: '2026-12-04T08:00:00.000Z' });
  s.W.booking({ id: 'b2', startDate: '2026-12-10T08:00:00.000Z', contactId: 'c-x' });
  assert.equal(await say(s, 'e1', 'Можно перенести съёмку?'), 'handoff');
  assert.match(s.N.handoffs[0].reason, /2 upcoming bookings/);
  for (const t of clientTexts(s)) assert.doesNotMatch(t, MOVED);
});

// ---------- флаг ----------
test('RESCHEDULE_SLOTS=off (по умолчанию) — как раньше: обычный ИИ, Wix-слоты не запрашиваются', async () => {
  const s = boot({ RESCHEDULE_SLOTS: undefined });
  assert.equal(s.cfg.RESCHEDULE.mode, 'off');
  s.W.booking({ id: 'b-soon', startDate: '2026-12-04T08:00:00.000Z' });
  s.W.slots = [slot('2026-12-03T14:00')];
  await say(s, 'e1', 'Можно перенести съёмку?');
  assert.equal(s.A.calls.length, 1); assert.equal(s.W.slotQueries.length, 0);
});

test('RESCHEDULE_SLOTS=dry — слоты ищутся, Владу строка DRY, клиенту ничего нового (обычный ИИ), Wix не меняется', async () => {
  const s = boot({ RESCHEDULE_SLOTS: 'dry' });
  s.W.booking({ id: 'b-soon', startDate: '2026-12-04T08:00:00.000Z' });
  s.W.slots = [slot('2026-12-03T14:00'), slot('2026-12-03T16:00')];
  await say(s, 'e1', 'Можно перенести съёмку?');
  assert.equal(s.W.slotQueries.length, 1);
  assert.match(s.N.alerts[0], /DRY reschedule .*< 24 h .*Thu, 3 Dec at 14:00 \/ Thu, 3 Dec at 16:00/);
  assert.equal(s.A.calls.length, 1, 'ответ — обычным ИИ');
  for (const t of clientTexts(s)) assert.doesNotMatch(t, /1\)|\/b\//);
  assert.equal(s.W.rescheduled.length, 0);
  assert.equal(s.store.q.rsLast.get(PHONE), undefined, 'в dry состояние не создаётся');
});

test('WA_AI=draft: варианты уходят Владу черновиком, а не клиенту', async () => {
  const s = boot({ WA_AI: 'draft' });
  s.W.booking({ id: 'b-soon', startDate: '2026-12-04T08:00:00.000Z' });
  s.W.slots = [slot('2026-12-03T14:00'), slot('2026-12-03T16:00')];
  assert.equal(await say(s, 'e1', 'Можно перенести съёмку?'), 'drafted');
  assert.equal(clientTexts(s).length, 0);
  assert.match(s.N.drafts[0].reply, /1\) чт, 3\.12 в 14:00/);
  assert.equal(s.N.drafts[0].note, 'reschedule flow (real Wix slots)');
});

// ---------- ManyChat: запись ищется по телефону / email из переписки ----------
test('Instagram: без телефона — спрашиваем; клиент дал email → находим запись и предлагаем слоты; страница /rs для Влада', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-rs-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_ADMIN_KEY: 'adm', MC_AI: 'auto', MC_SECRET: 's', MC_API_TOKEN: 't', RESCHEDULE_SLOTS: 'on', RESCHEDULE_LEAD_MIN: '60' });
  const store = openDb(dir);
  const now = clock(NOW);
  const sent = [];
  const manychat = createManychat({ apiToken: 't', base: 'https://mc.test' }, async (url, o) => { sent.push(JSON.parse(o.body)); return new Response('{"status":"success"}', { status: 200 }); });
  const W = fakeWix(); const N = fakeNotifier(); const A = fakeAi(); const P = fakeProvider();
  W.booking({ id: 'b-ig', startDate: '2026-12-04T08:00:00.000Z', phone: '+972 52-765-4321', email: 'anna@example.com' });
  W.slots = [slot('2026-12-03T14:00'), slot('2026-12-03T16:00'), slot('2026-12-05T11:00')];
  const service = createService({ cfg, store, provider: P.api, wix: W.api, now, ai: A.api, notifier: N.api, manychat });
  const key = 'mc:123456789';
  const textOf = (b) => b.data.content.messages[0].text;
  const mc = async (text) => { now.add(1000); service.handleMcInbound(parseInbound({ subscriber_id: '123456789', channel: 'instagram', text, first_name: 'Anna' })); return service.handleAiBatch(key); };

  assert.equal(await mc('Привет! Можно перенести съёмку?'), 'answered');
  assert.match(textOf(sent[0]), /номер телефона или email/);
  assert.equal(store.q.rsLast.get(key).status, 'need_contact');
  assert.equal(await mc('anna@example.com'), 'answered');
  assert.match(textOf(sent[1]), /1\) чт, 3\.12 в 14:00\n2\) чт, 3\.12 в 16:00\n3\) сб, 5\.12 в 11:00/);
  assert.equal(await mc('третий'), 'answered');
  assert.match(textOf(sent[2]), /Передали администратору запрос на сб, 5\.12 в 11:00/);
  for (const b of sent) assert.doesNotMatch(textOf(b), MOVED);
  assert.equal(A.calls.length, 0);

  // страница Влада: GET ничего не меняет, POST confirm — переносит
  const app = createApp({ cfg, service, store, provider: P.api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  try {
    const link = new URL(N.reschedules[0].link);
    const base = `http://127.0.0.1:${srv.address().port}${link.pathname}${link.search}`;
    const g = await fetch(base);
    assert.equal(g.status, 200);
    const html = await g.text();
    assert.match(html, /Client picked/); assert.match(html, /Sat, 5 Dec at 11:00/);
    assert.equal(W.rescheduled.length, 0, 'GET ничего не меняет');
    assert.equal((await fetch(base.replace(/s=[^&]+/, 's=bad'))).status, 403);
    const p = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=confirm' });
    assert.match(await p.text(), /Moved in Wix\. Client notified\./);
    assert.equal(W.rescheduled.length, 1);
    assert.match(textOf(sent.at(-1)), /Готово — перенесли вашу съёмку на сб, 5\.12 в 11:00/);
  } finally { srv.close(); }
});

// ---------- wix.js: формы запросов (по docs Wix и живому ответу 4.12.2026) ----------
test('wix.listFreeSlots / rescheduleBooking: адреса и тела запросов', async () => {
  const { createWix } = require('../server/wix');
  const calls = [];
  const wix = createWix({ apiKey: 'k', siteId: 'site', base: 'https://w.test' }, async (url, o) => {
    calls.push({ url, method: o.method, body: o.body ? JSON.parse(o.body) : null });
    if (url.endsWith('/time-slots')) return new Response(JSON.stringify({ timeSlots: [
      { serviceId: 'svc', localStartDate: '2026-12-06T10:00:00', localEndDate: '2026-12-06T10:45:00', bookable: true, location: { id: 'loc', locationType: 'BUSINESS' }, scheduleId: 'sch' },
      { serviceId: 'svc', localStartDate: '2026-12-06T11:00:00', localEndDate: '2026-12-06T11:45:00', bookable: false, scheduleId: 'sch' },
    ] }), { status: 200 });
    return new Response(JSON.stringify({ booking: { id: 'b1', status: 'CONFIRMED', startDate: '2026-12-06T08:00:00Z', endDate: '2026-12-06T08:45:00Z', revision: '8', bookedEntity: { slot: { serviceId: 'svc' } }, contactDetails: {} } }), { status: 200 });
  });
  const sl = await wix.listFreeSlots({ serviceId: 'svc', fromLocal: '2026-12-06T00:00:00', toLocal: '2026-12-08T23:59:00', timeZone: 'Asia/Jerusalem', addOnIds: ['a30'] });
  assert.equal(calls[0].url, 'https://w.test/_api/service-availability/v2/time-slots');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { serviceId: 'svc', fromLocalDate: '2026-12-06T00:00:00', toLocalDate: '2026-12-08T23:59:00', timeZone: 'Asia/Jerusalem', bookable: true, cursorPaging: { limit: 200 }, customerChoices: { addOnIds: ['a30'] } });
  assert.equal(sl.length, 1, 'только bookable');
  assert.deepEqual(sl[0], { localStart: '2026-12-06T10:00:00', localEnd: '2026-12-06T10:45:00', serviceId: 'svc', scheduleId: 'sch', location: { id: 'loc', locationType: 'BUSINESS' } });
  const nb = await wix.rescheduleBooking({ bookingId: 'b1', revision: 7, slot: { startDate: 'x' }, totalParticipants: 1 });
  assert.equal(calls[1].url, 'https://w.test/_api/bookings-service/v2/bookings/b1/reschedule');
  assert.deepEqual(calls[1].body, { bookingId: 'b1', revision: '7', slot: { startDate: 'x' }, participantNotification: { notifyParticipants: true }, flowControlSettings: { ignoreReschedulePolicy: true }, totalParticipants: 1 });
  assert.equal(nb.startDate, '2026-12-06T08:00:00Z'); assert.equal(nb.revision, '8');
});

// ---------- HQ review-occasion-hint: подсказка «с кем пришли и по какому поводу» в просьбе об отзыве (база 02, 3.12) ----------
test('просьба об отзыве Google в базе бота — с подсказкой про повод на RU / EN / HE, без готового текста отзыва', () => {
  const { loadKb, REPLIES_PATH } = require('../server/ai');
  const rep = loadKb(REPLIES_PATH);
  const block = rep.slice(rep.indexOf('## Ответ на тёплый отзыв'), rep.indexOf('# Подарки и сертификаты'));
  assert.ok(block.includes('Если будете писать отзыв — расскажите, с кем вы пришли и по какому поводу. Это помогает другим понять, подойдёт ли AVA им.'));
  assert.ok(block.includes('If you write a review, tell people who you came with and what the occasion was – it helps others see if AVA is right for them.'));
  assert.ok(block.includes('אם תכתבו ביקורת – ספרו עם מי באתם ולאיזה אירוע. זה עוזר לאחרים להבין אם AVA מתאים גם להם.'));
  assert.ok(loadKb().includes('Только тема — текст отзыва не предлагай'));
});
