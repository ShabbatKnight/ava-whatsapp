// Подтверждение брони (вид confirm): два варианта шаблона, тихие часы, перепроверка, кнопка переноса /b/<код>.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');
const { KINDS, TEXTS, render } = require('../server/templates');

const ID = '33333333-3333-4333-8333-333333333333';
const NOW = '2026-12-03T10:00:00Z';            // чт 12:00 по Израилю
const SUN = '2026-12-06T10:00:00.000Z';        // вс 12:00 — до сессии 72 ч
const TZ = 'Asia/Jerusalem';
const sendKey = (s, id = ID) => s.store.q.getSendByKey.get(`confirm:${id}`);

test('confirm: ≥ 25 ч — шаблон с переносом, кнопка = код ссылки, уходит сразу; повтор — дубль', async () => {
  const s = setup({ WA_KINDS: 'reminder,gift,confirm' }, NOW);
  s.W.booking({ id: ID, startDate: SUN, locale: 'he' });
  const r = await s.service.handleWixConfirm(ID);
  assert.equal(r.status, 'scheduled');
  assert.equal(r.key, `confirm:${ID}`);
  assert.equal(r.sendAt, '2026-12-03T10:00:00.000Z');
  await new Promise((x) => setImmediate(x));
  await s.service.processDue();
  assert.equal(s.P.sent.length, 1);
  const m = s.P.sent[0];
  assert.equal(m.name, 'ava_booking_confirmed');
  assert.deepEqual(m.params, ['Dana', 'יום א׳, 6.12', '12:00']);
  assert.match(m.button, /^[A-Za-z0-9_-]{22}$/);
  const link = s.store.q.linkGet.get(m.button);
  assert.equal(link.booking_id, ID);
  assert.equal(link.lang, 'he');
  assert.equal((await s.service.handleWixConfirm(ID)).status, 'duplicate');
  assert.equal(s.P.sent.length, 1);
});

test('confirm: ночная бронь (23:10) — в 08:30; до сессии всё ещё ≥ 25 ч — вариант с переносом', async () => {
  const s = setup({ WA_KINDS: 'confirm' }, '2026-12-03T21:10:00Z'); // чт 23:10
  s.W.booking({ id: ID, startDate: SUN });
  const r = await s.service.handleWixConfirm(ID);
  assert.equal(r.sendAt, '2026-12-04T06:30:00.000Z'); // пт 08:30
  assert.equal(await s.service.processDue(), 0);
  s.now.set('2026-12-04T06:30:00Z');
  assert.equal(await s.service.processDue(), 1);
  assert.equal(s.P.sent[0].name, 'ava_booking_confirmed');
});

test('confirm: < 25 ч — вариант без строки о переносе, кнопка статическая (без параметра)', async () => {
  const s = setup({ WA_KINDS: 'confirm' }, NOW);
  s.W.booking({ id: ID, startDate: '2026-12-04T10:30:00.000Z', locale: 'en' }); // пт 12:30, через 24,5 ч
  const r = await s.service.handleWixConfirm(ID);
  assert.equal(r.status, 'scheduled');
  await s.service.processDue();
  assert.deepEqual(s.P.sent[0], { to: '+972541112233', name: 'ava_booking_confirmed_soon', lang: 'en', params: ['Dana', 'Fri, 4 Dec', '12:30'], button: null });
  assert.equal(JSON.parse(sendKey(s).meta).variant, 'soon');
});

test('confirm: граница 25 ч — ровно 25 ч → с переносом, 24 ч 59 мин → без', async () => {
  const s = setup({ WA_KINDS: 'confirm' }, NOW);
  s.W.booking({ id: ID, startDate: '2026-12-04T11:00:00.000Z' }); // +25 ч
  const id2 = '44444444-3333-4333-8333-333333333333';
  s.W.booking({ id: id2, startDate: '2026-12-04T10:59:00.000Z', phone: '0541112299' }); // +24:59
  await s.service.handleWixConfirm(ID);
  await s.service.handleWixConfirm(id2);
  assert.equal(sendKey(s).template, 'ava_booking_confirmed');
  assert.equal(sendKey(s, id2).template, 'ava_booking_confirmed_soon');
});

test('confirm: ночная бронь, к 08:30 до сессии < 25 ч → вариант без переноса', async () => {
  const s = setup({ WA_KINDS: 'confirm' }, '2026-12-03T21:00:00Z'); // чт 23:00
  s.W.booking({ id: ID, startDate: '2026-12-05T07:00:00.000Z' }); // сб 09:00 — от пт 08:30 это 24,5 ч
  const r = await s.service.handleWixConfirm(ID);
  assert.equal(r.sendAt, '2026-12-04T06:30:00.000Z');
  assert.equal(sendKey(s).template, 'ava_booking_confirmed_soon');
});

test('confirm: ждали долго (Wix недоступен) и стало < 25 ч — при отправке шаблон меняется на вариант без переноса', async () => {
  const s = setup({ WA_KINDS: 'confirm' }, NOW);
  s.W.booking({ id: ID, startDate: '2026-12-04T12:00:00.000Z' }); // +26 ч
  await s.service.handleWixConfirm(ID);
  assert.equal(sendKey(s).template, 'ava_booking_confirmed');
  s.now.set('2026-12-03T11:30:00Z'); // +1,5 ч → до сессии 24,5 ч
  await s.service.processDue();
  assert.equal(s.P.sent[0].name, 'ava_booking_confirmed_soon');
  assert.equal(s.P.sent[0].button, null);
  assert.equal(sendKey(s).template, 'ava_booking_confirmed_soon');
});

test('confirm: отменена или перенесена до отправки — не уходит; не CONFIRMED / в прошлом / < 30 мин — пропуск', async () => {
  const s = setup({ WA_KINDS: 'confirm' }, '2026-12-03T20:00:00Z'); // чт 22:00 → отправка в 08:30
  s.W.booking({ id: ID, startDate: SUN });
  const id2 = '55555555-3333-4333-8333-333333333333';
  s.W.booking({ id: id2, startDate: SUN, phone: '0541112298' });
  await s.service.handleWixConfirm(ID);
  await s.service.handleWixConfirm(id2);
  s.W.bookings.get(ID).status = 'CANCELED';
  s.W.bookings.get(id2).startDate = '2026-12-07T10:00:00.000Z';
  s.now.set('2026-12-04T06:30:00Z');
  await s.service.processDue();
  assert.equal(s.P.sent.length, 0);
  assert.equal(sendKey(s).status, 'cancelled');
  assert.equal(sendKey(s, id2).status, 'stale');

  const t = setup({ WA_KINDS: 'confirm' }, NOW);
  t.W.booking({ id: ID, startDate: SUN, status: 'PENDING' });
  assert.equal((await t.service.handleWixConfirm(ID)).reason, 'booking PENDING');
  t.W.booking({ id: id2, startDate: '2026-12-03T09:00:00.000Z' });
  assert.equal((await t.service.handleWixConfirm(id2)).reason, 'past');
  const id3 = '66666666-3333-4333-8333-333333333333';
  t.W.booking({ id: id3, startDate: '2026-12-03T10:20:00.000Z' });
  assert.equal((await t.service.handleWixConfirm(id3)).reason, 'too late');
  assert.equal((await t.service.handleWixConfirm('77777777-3333-4333-8333-333333333333')).reason, 'booking not found');
});

test('confirm: выключатель вида, стоп-лист, режим dry', async () => {
  const off = setup({}, NOW); // WA_KINDS=reminder,gift
  off.W.booking({ id: ID, startDate: SUN });
  assert.match((await off.service.handleWixConfirm(ID)).reason, /выключен/);

  const st = setup({ WA_KINDS: 'confirm' }, NOW);
  st.store.q.stopAdd.run('+972541112233', 'STOP', NOW);
  st.W.booking({ id: ID, startDate: SUN });
  assert.equal((await st.service.handleWixConfirm(ID)).reason, 'стоп-лист');

  const dry = setup({ WA_KINDS: 'confirm', WA_MODE: 'dry' }, NOW);
  dry.W.booking({ id: ID, startDate: SUN, locale: 'ru' });
  const r = await dry.service.handleWixConfirm(ID);
  assert.equal(r.key, `dry|confirm:${ID}`);
  await dry.service.processDue();
  assert.equal(dry.P.sent.length, 0);
  const ev = dry.store.q.events.all(5).find((e) => e.msg.startsWith('DRY'));
  assert.match(ev.data, /Здравствуйте, Dana! Ваша запись подтверждена/);
});

test('confirm без переноса закрывает напоминание: напоминание не ставится и снимается перед отправкой', async () => {
  const s = setup({ WA_KINDS: 'reminder,confirm' }, NOW);
  s.W.booking({ id: ID, startDate: '2026-12-04T10:30:00.000Z' }); // +24,5 ч → confirm soon
  await s.service.handleWixConfirm(ID);
  assert.equal((await s.service.handleWixReminder(ID)).reason, 'confirm covers');

  // обратный порядок: напоминание уже в очереди, потом пришло подтверждение без переноса
  const t = setup({ WA_KINDS: 'reminder,confirm' }, NOW);
  t.W.booking({ id: ID, startDate: '2026-12-04T10:30:00.000Z' });
  t.service.enqueue({ kind: 'reminder', ref: `${ID}:2026-12-04T10:30:00.000Z`, phone: '0541112233', lang: 'he',
    vars: { name: 'Dana', start: '2026-12-04T10:30:00.000Z' }, sendAt: '2026-12-03T10:30:00.000Z',
    meta: { bookingId: ID, startDate: '2026-12-04T10:30:00.000Z' } });
  await t.service.handleWixConfirm(ID);
  await t.service.processDue(); // уходит confirm
  t.now.set('2026-12-03T10:31:00Z');
  await t.service.processDue();
  assert.deepEqual(t.P.sent.map((x) => x.name), ['ava_booking_confirmed_soon']);
  assert.match(t.store.q.getSendByKey.get(`reminder:${ID}:2026-12-04T10:30:00.000Z`).error, /подтверждение/);

  // подтверждение с переносом напоминание НЕ отменяет
  const u = setup({ WA_KINDS: 'reminder,confirm' }, NOW);
  u.W.booking({ id: ID, startDate: SUN });
  await u.service.handleWixConfirm(ID);
  assert.equal((await u.service.handleWixReminder(ID)).status, 'scheduled');
});

// ---------- кнопка «выбрать новое время» ----------
async function withLink(env = {}, booking = {}) {
  const s = setup({ WA_KINDS: 'confirm', ...env }, NOW);
  s.W.booking({ id: ID, startDate: SUN, locale: 'en', ...booking });
  await s.service.handleWixConfirm(ID);
  const code = sendKey(s).button;
  return { s, code };
}

test('перенос: ссылка как в письме Wix — managewixbooking + rescheduleUrl на booking-calendar/<слаг>?bookingId=', async () => {
  const { s, code } = await withLink();
  const r = await s.service.resolveReschedule(code);
  const u = new URL(r.url);
  assert.equal(u.origin + u.pathname, `https://www.managewixbooking.com/booking/tok_${ID.slice(0, 8)}_1`);
  assert.equal(u.searchParams.get('locale'), 'en');
  assert.equal(u.searchParams.get('language'), 'en');
  assert.equal(u.searchParams.get('msid'), '61364f71-fe15-440e-8266-eab76ff186f1');
  assert.equal(u.searchParams.get('rescheduleUrl'), `https://www.anivea.com/booking-calendar/full-body?bookingId=${ID}`);
  assert.equal(s.store.q.linkGet.get(code).clicks, 1);
  // каждый клик — свежий токен
  await s.service.resolveReschedule(code);
  assert.match((await s.service.resolveReschedule(code)).url, /tok_33333333_3/);
});

test('перенос: иврит/русский — языковой префикс страницы; без токена — прямо на booking-calendar; без слага — чат', async () => {
  const he = await withLink({}, { locale: 'he' });
  const u = new URL((await he.s.service.resolveReschedule(he.code)).url);
  assert.equal(u.searchParams.get('rescheduleUrl'), `https://www.anivea.com/he/booking-calendar/full-body?bookingId=${ID}`);
  assert.equal(u.searchParams.get('locale'), 'he');

  const nt = await withLink({}, { locale: 'ru' });
  nt.s.W.tokenFail = true;
  assert.equal((await nt.s.service.resolveReschedule(nt.code)).url, `https://www.anivea.com/ru/booking-calendar/full-body?bookingId=${ID}`);

  const ns = await withLink({}, { serviceId: 'svc-unknown' });
  assert.deepEqual(await ns.s.service.resolveReschedule(ns.code), { page: 'chat', lang: 'en' });
});

test('перенос: < 24 ч до сессии — страница «уже нельзя»; отменена — «неактивна»; Wix недоступен — чат; чужой код — notfound', async () => {
  const a = await withLink();
  a.s.now.set('2026-12-05T10:30:00Z'); // до сессии 23,5 ч
  assert.deepEqual(await a.s.service.resolveReschedule(a.code), { page: 'late', lang: 'en' });
  const b = await withLink();
  b.s.W.bookings.get(ID).status = 'CANCELED';
  assert.equal((await b.s.service.resolveReschedule(b.code)).page, 'inactive');
  const c = await withLink();
  c.s.W.fail = true;
  assert.equal((await c.s.service.resolveReschedule(c.code)).page, 'chat');
  assert.equal((await c.s.service.resolveReschedule('nope-nope-nope-nope-1')).page, 'notfound');
});

// ---------- тексты шаблонов ----------
test('шаблоны подтверждения: 3 языка, переменные не в начале и не в конце, без {{ после подстановки', () => {
  for (const t of Object.keys(TEXTS)) {
    for (const lang of ['he', 'en', 'ru']) {
      const x = TEXTS[t][lang];
      assert.ok(x, `${t}/${lang}`);
      assert.ok(!/^\s*\{\{/.test(x) && !/\}\}\s*$/.test(x), `${t}/${lang}: переменная в начале или в конце`);
    }
  }
  const full = KINDS.confirm.build({ name: 'Дана Ли', start: SUN, variant: 'full', code: 'AbCdEfGhIjKlMnOpQrStUv' }, 'ru', TZ);
  assert.equal(full.template, 'ava_booking_confirmed');
  assert.deepEqual(full.params, ['Дана', 'вс, 6.12', '12:00']);
  assert.match(render(full.template, 'ru', full.params), /^Здравствуйте, Дана! Ваша запись подтверждена\. Ждём вас вс, 6\.12 в 12:00 в студии/);
  assert.match(render(full.template, 'ru', full.params), /не позднее чем за 24 часа/);
  for (const lang of ['he', 'en']) assert.doesNotMatch(render('ava_booking_confirmed', lang, full.params), /\{\{/);
  const soon = KINDS.confirm.build({ name: 'Dana', start: SUN, variant: 'soon' }, 'en', TZ);
  assert.equal(soon.template, 'ava_booking_confirmed_soon');
  assert.equal(soon.button, null);
  assert.doesNotMatch(render(soon.template, 'en', soon.params), /24 hours/);
  assert.throws(() => KINDS.confirm.build({ name: 'Dana', start: SUN, variant: 'full' }, 'en', TZ), /кода ссылки/);
});
