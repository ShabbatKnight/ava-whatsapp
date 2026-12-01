// Ядро: дубли, режимы, allowlist, стоп-лист, no-show, отмена брони, перенос, ошибки номера, сверка.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');

const B1 = '11111111-1111-4111-8111-111111111111';
const START = '2026-12-04T12:30:00.000Z'; // пт 14:30 Израиль; сейчас чт 12:00 (10:00Z)
const tick = () => new Promise((r) => setImmediate(r));

test('напоминание: ставится на start−24 ч и уходит один раз; повтор от Wix — дубль', async () => {
  const s = setup();
  s.W.booking({ id: B1, startDate: START, locale: 'he' });
  const r1 = await s.service.handleWixReminder(B1);
  assert.equal(r1.status, 'scheduled');
  assert.equal(r1.sendAt, '2026-12-03T12:30:00.000Z');
  assert.equal(await s.service.processDue(), 0); // ещё рано
  const r2 = await s.service.handleWixReminder(B1);
  assert.equal(r2.status, 'duplicate');
  s.now.set('2026-12-03T12:31:00Z');
  assert.equal(await s.service.processDue(), 1);
  assert.equal(await s.service.processDue(), 0);
  assert.equal(s.P.sent.length, 1);
  assert.deepEqual(s.P.sent[0], { to: '+972541112233', name: 'ava_session_reminder', lang: 'he', params: ['Dana', 'יום ו׳, 4.12', '14:30'], button: null });
  assert.equal((await s.service.handleWixReminder(B1)).status, 'duplicate'); // и после отправки
});

test('ключ дублей пишется до отправки: параллельные вызовы шлют одно сообщение', async () => {
  const s = setup({}, '2026-12-03T12:40:00Z');
  s.W.booking({ id: B1, startDate: START });
  await Promise.all([s.service.handleWixReminder(B1), s.service.handleWixReminder(B1), s.service.reconcile()]);
  await Promise.all([s.service.processDue(), s.service.processDue()]);
  await tick(); await s.service.processDue();
  assert.equal(s.P.sent.length, 1);
});

test('язык: локаль контакта → язык брони → письменность имени → иврит', async () => {
  const s = setup({}, '2026-12-03T12:40:00Z');
  s.W.booking({ id: 'a1111111-1111-4111-8111-111111111111', startDate: START, locale: 'ru', language: 'en' });
  s.W.booking({ id: 'a2222222-1111-4111-8111-111111111111', startDate: START, language: 'en', phone: '0541112234' });
  s.W.booking({ id: 'a3333333-1111-4111-8111-111111111111', startDate: START, firstName: 'Мария', phone: '0541112235' });
  s.W.booking({ id: 'a4444444-1111-4111-8111-111111111111', startDate: START, firstName: 'Dana', phone: '0541112236' });
  for (const id of s.W.bookings.keys()) await s.service.handleWixReminder(id);
  await s.service.processDue();
  assert.deepEqual(s.P.sent.map((x) => x.lang), ['ru', 'en', 'ru', 'he']);
});

test('поздняя бронь: 22:30 на завтра 09:30 — напоминание ушло бы в день сессии с «завтра» → не шлём', async () => {
  const s = setup({}, '2026-12-03T20:30:00Z'); // чт 22:30
  const id = 'b1111111-1111-4111-8111-111111111111';
  s.W.booking({ id, startDate: '2026-12-04T07:30:00.000Z' }); // пт 09:30; 08:30 — уже пятница
  assert.equal((await s.service.handleWixReminder(id)).reason, 'not tomorrow');
  // а бронь в чт 09:00 на пт 08:50+… (до сессии < 24 ч, отправка в чт) — напоминание уходит сразу, «завтра» верно
  s.now.set('2026-12-03T08:00:00Z'); // чт 10:00
  const id2 = 'b2222222-1111-4111-8111-111111111111';
  s.W.booking({ id: id2, startDate: '2026-12-04T07:00:00.000Z', phone: '0541112290' }); // пт 09:00
  const r = await s.service.handleWixReminder(id2);
  assert.equal(r.status, 'scheduled');
  assert.equal(r.sendAt, '2026-12-03T08:00:00.000Z');
});

test('слишком поздно: сессия через 20 минут — не шлём', async () => {
  const s = setup({}, '2026-12-04T12:10:00Z');
  s.W.booking({ id: B1, startDate: START });
  assert.equal((await s.service.handleWixReminder(B1)).reason, 'too late');
});

test('no-show: метка в контакте или отметка Wix — не шлём', async () => {
  const s = setup({}, '2026-12-03T12:40:00Z');
  s.W.booking({ id: B1, startDate: START, labels: ['custom.ava-no-show-avto-8K8eq'] });
  assert.equal((await s.service.handleWixReminder(B1)).reason, 'no-show label');
  const id2 = 'c2222222-1111-4111-8111-111111111111';
  s.W.booking({ id: id2, startDate: START, attendance: 'NOT_ATTENDED', phone: '0541112299' });
  assert.equal((await s.service.handleWixReminder(id2)).reason, 'no-show');
  await s.service.processDue();
  assert.equal(s.P.sent.length, 0);
});

test('no-show появился после постановки — отмена перед отправкой', async () => {
  const s = setup();
  s.W.booking({ id: B1, startDate: START });
  await s.service.handleWixReminder(B1);
  s.W.contacts.get(`c-${B1}`).labels.push('custom.ava-no-show-avto-8K8eq');
  s.now.set('2026-12-03T12:31:00Z');
  await s.service.processDue();
  assert.equal(s.P.sent.length, 0);
  assert.equal(s.store.q.getSendByKey.get(`reminder:${B1}:${START}`).status, 'cancelled');
});

test('бронь отменена: сразу — пропуск; отменена после постановки — не уходит', async () => {
  const s = setup();
  const id = 'd1111111-1111-4111-8111-111111111111';
  s.W.booking({ id, startDate: START, status: 'CANCELED' });
  assert.equal((await s.service.handleWixReminder(id)).reason, 'booking CANCELED');
  s.W.booking({ id: B1, startDate: START });
  await s.service.handleWixReminder(B1);
  s.W.bookings.get(B1).status = 'CANCELED';
  s.now.set('2026-12-03T12:31:00Z');
  await s.service.processDue();
  assert.equal(s.P.sent.length, 0);
  assert.match(s.store.q.getSendByKey.get(`reminder:${B1}:${START}`).error, /CANCELED/);
});

test('перенос: старое напоминание stale, новое — по новому времени', async () => {
  const s = setup();
  s.W.booking({ id: B1, startDate: START });
  await s.service.handleWixReminder(B1);
  const NEW = '2026-12-05T10:00:00.000Z';
  s.W.bookings.get(B1).startDate = NEW;
  const r = await s.service.handleWixReminder(B1);
  assert.equal(r.status, 'scheduled');
  s.now.set('2026-12-03T12:31:00Z');
  await s.service.processDue();
  assert.equal(s.P.sent.length, 0);
  assert.equal(s.store.q.getSendByKey.get(`reminder:${B1}:${START}`).status, 'stale');
  s.now.set('2026-12-04T10:00:00Z');
  await s.service.processDue();
  assert.equal(s.P.sent.length, 1);
});

test('режим test: шлём только номерам из allowlist', async () => {
  const s = setup({ WA_MODE: 'test', WA_TEST_ALLOWLIST: '050-477-1652' }, '2026-12-03T12:40:00Z');
  s.W.booking({ id: B1, startDate: START }); // чужой номер
  const r = await s.service.handleWixReminder(B1);
  assert.equal(r.status, 'skipped');
  assert.match(r.reason, /blocked by test mode/);
  const id2 = 'e2222222-1111-4111-8111-111111111111';
  s.W.booking({ id: id2, startDate: START, phone: '+972 50 477 1652' });
  assert.equal((await s.service.handleWixReminder(id2)).status, 'scheduled');
  await s.service.processDue();
  assert.deepEqual(s.P.sent.map((x) => x.to), ['+972504771652']);
});

test('режим dry: ничего не уходит, в журнале — что ушло бы; ключ dry не мешает живой отправке', async () => {
  const s = setup({ WA_MODE: 'dry' }, '2026-12-03T12:40:00Z');
  s.W.booking({ id: B1, startDate: START });
  const r = await s.service.handleWixReminder(B1);
  assert.equal(r.status, 'dry');
  assert.equal(r.key, `dry|reminder:${B1}:${START}`);
  await s.service.processDue();
  assert.equal(s.P.sent.length, 0);
  const ev = s.store.q.events.all(5).find((e) => e.msg.startsWith('DRY'));
  assert.match(ev.data, /היי Dana/);
});

test('выключатель вида: WA_KINDS без reminder — пропуск', async () => {
  const s = setup({ WA_KINDS: 'gift' }, '2026-12-03T12:40:00Z');
  s.W.booking({ id: B1, startDate: START });
  assert.match((await s.service.handleWixReminder(B1)).reason, /выключен/);
});

test('стоп-лист: после STOP больше не пишем', async () => {
  const s = setup({}, '2026-12-03T12:40:00Z');
  await s.service.handleEvents([{ id: 'ev1', type: 'inbound', phone: '+972541112233', text: 'STOP', at: new Date(s.now()).toISOString() }]);
  assert.ok(s.store.q.stopGet.get('+972541112233'));
  assert.equal(s.P.texts.length, 1); // подтверждение отписки внутри 24-ч окна
  s.W.booking({ id: B1, startDate: START });
  assert.equal((await s.service.handleWixReminder(B1)).reason, 'стоп-лист');
  const g = s.service.enqueue({ kind: 'gift', ref: 'o1', phone: '0541112233', lang: 'he', vars: { name: 'Dana', what: '₪360', cardPath: 'abc' } });
  assert.equal(g.reason, 'стоп-лист');
  for (const w of ['הסר', 'стоп', 'Stop!', ' stop ']) assert.ok(s.service.isStop(w), w);
  for (const w of ['stop by tomorrow?', 'אני לא אסיר', 'остановка']) assert.ok(!s.service.isStop(w), w);
  // снять вручную из админки
  s.service.unstop('054-111-2233');
  assert.equal(s.store.q.stopGet.get('+972541112233'), undefined);
});

test('номер не в WhatsApp: ошибка отправки → пометка, без повторов', async () => {
  const s = setup({}, '2026-12-03T12:40:00Z');
  const { ProviderError } = require('../server/providers');
  s.P.failNext = new ProviderError('Telnyx 400', { code: '40008', detail: 'Meta 131026 message undeliverable', permanent: true });
  s.W.booking({ id: B1, startDate: START });
  await s.service.handleWixReminder(B1);
  await s.service.processDue();
  assert.ok(s.store.q.badGet.get('+972541112233'));
  assert.equal(s.store.q.getSendByKey.get(`reminder:${B1}:${START}`).status, 'failed');
  const g = s.service.enqueue({ kind: 'gift', ref: 'o2', phone: '0541112233', lang: 'en', vars: { name: 'D', what: 'x', cardPath: 'abc' } });
  assert.match(g.reason, /не в WhatsApp/);
});

test('статус finalized delivery_failed с 131026 → пометка номера', async () => {
  const s = setup({}, '2026-12-03T12:40:00Z');
  s.service.enqueue({ kind: 'gift', ref: 'o3', phone: '0541110000', lang: 'he', vars: { name: 'Dana', what: '₪360', cardPath: 'abc' } });
  await s.service.processDue();
  await s.service.handleEvents([{ id: 'st1', type: 'status', messageId: 'msg-1', status: 'delivery_failed', errors: [{ code: '40008', title: 'Undeliverable', detail: 'Meta error 131026' }] }]);
  assert.ok(s.store.q.badGet.get('+972541110000'));
  assert.equal(s.store.q.getSendByKey.get('gift:o3').delivery, 'delivery_failed');
});

test('сертификат через enqueue: тихие часы → 08:30, кнопка с путём карты', async () => {
  const s = setup({}, '2026-12-03T20:00:00Z'); // 22:00
  const r = s.service.enqueue({ kind: 'gift', ref: 'ord-9', phone: '0541112233', lang: 'ru', vars: { name: 'Анна Ким', what: '45 минут', cardPath: 'order/0123456789abcdef01234567' } });
  assert.equal(r.sendAt, '2026-12-04T06:30:00.000Z');
  s.now.set('2026-12-04T06:30:00Z');
  await s.service.processDue();
  assert.deepEqual(s.P.sent[0], { to: '+972541112233', name: 'ava_gift_card', lang: 'ru', params: ['Анна', '45 минут'], button: 'order/0123456789abcdef01234567' });
});

test('ночная сверка: брони на завтра без напоминания ставятся, отменённые — нет', async () => {
  const s = setup({}, '2026-12-03T02:50:00Z'); // чт 04:50
  s.W.booking({ id: B1, startDate: START });
  s.W.booking({ id: 'f2222222-1111-4111-8111-111111111111', startDate: '2026-12-04T09:00:00.000Z', status: 'CANCELED', phone: '0541112200' });
  s.W.booking({ id: 'f3333333-1111-4111-8111-111111111111', startDate: '2026-12-06T09:00:00.000Z', phone: '0541112201' }); // не завтра
  assert.ok(s.service.reconcileDue());
  const r = await s.service.reconcile();
  assert.deepEqual(r, { total: 2, queued: 1, duplicate: 0, skipped: 1, error: 0 });
  assert.ok(!s.service.reconcileDue());
  assert.equal((await s.service.handleWixReminder(B1)).status, 'duplicate'); // Wix позже — дубль
});

test('ИИ: echo за 12 ч — бот молчит; без ключа модели — ai_off; WA_AI=off — входящее сразу human', async () => {
  const s = setup({ WA_AI: 'draft' }, '2026-12-03T12:40:00Z');
  const at = new Date(s.now()).toISOString();
  await s.service.handleEvents([{ id: 'e1', type: 'echo', phone: '+972541112233', text: 'Привет!', at }]);
  assert.ok(s.service.humanActive('+972541112233'));
  await s.service.handleEvents([{ id: 'i1', type: 'inbound', phone: '+972541112233', text: 'Сколько стоит 30 минут?', at }]);
  assert.equal(s.store.q.inboxRecent.all(1)[0].status, 'new'); // ждёт тишины (debounce)
  s.now.add(60e3);
  await s.service.processAiDue();
  assert.equal(s.store.q.inboxRecent.all(1)[0].status, 'human');
  s.now.add(13 * 3600e3);
  assert.ok(!s.service.humanActive('+972541112233'));
  await s.service.handleEvents([{ id: 'i2', type: 'inbound', phone: '+972541112233', text: 'Алло?', at: new Date(s.now()).toISOString() }]);
  s.now.add(60e3);
  await s.service.processAiDue();
  assert.equal(s.store.q.inboxRecent.all(1)[0].status, 'ai_off'); // ключа модели нет
  assert.equal(s.P.texts.length, 0);

  const off = setup({}, '2026-12-03T12:40:00Z');
  await off.service.handleEvents([{ id: 'i3', type: 'inbound', phone: '+972541112233', text: 'Hi', at: '2026-12-03T12:40:00Z' }]);
  assert.equal(off.store.q.inboxRecent.all(1)[0].status, 'human');
});

test('повтор события вебхука (тот же id) обрабатывается один раз', async () => {
  const s = setup({}, '2026-12-03T12:40:00Z');
  const ev = { id: 'same', type: 'inbound', phone: '+972541112233', text: 'Hi', at: '2026-12-03T12:40:00Z' };
  assert.deepEqual(await s.service.handleEvents([ev, ev]), ['inbound', 'dup']);
});

test('свободный текст вне 24-ч окна — запрещён', async () => {
  const s = setup({}, '2026-12-03T12:40:00Z');
  await assert.rejects(s.service.sendText('+972541112233', 'hi', 'test'), /окно закрыто/);
});
