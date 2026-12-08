// Подтверждение брони (вид confirm): один шаблон с кнопкой, сразу без тихих часов, ожидание оплаты (CREATED), перепроверка, кнопка /b/<код>.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');
const { KINDS, TEXTS, render } = require('../server/templates');

const ID = '33333333-3333-4333-8333-333333333333';
const NOW = '2026-12-03T10:00:00Z';            // чт 12:00 по Израилю
const SUN = '2026-12-06T10:00:00.000Z';        // вс 12:00 — до сессии 72 ч
const TZ = 'Asia/Jerusalem';
const sendKey = (s, id = ID) => s.store.q.getSendByKey.get(`confirm:${id}`);

test('confirm: шаблон с переносом, кнопка = код ссылки, уходит сразу; повтор — дубль', async () => {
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

test('confirm (30.11): ночная бронь (23:10, 02:40) — уходит сразу, без тихих часов', async () => {
  for (const at of ['2026-12-03T21:10:00Z', '2026-12-04T00:40:00Z']) {
    const s = setup({ WA_KINDS: 'confirm' }, at);
    s.W.booking({ id: ID, startDate: SUN });
    const r = await s.service.handleWixConfirm(ID);
    assert.equal(r.sendAt, new Date(at).toISOString(), at);
    assert.equal(await s.service.processDue(), 1, at);
    assert.equal(s.P.sent[0].name, 'ava_booking_confirmed');
  }
});

test('confirm (30.11): тихие часы для напоминаний остаются — напоминание на ночь переносится на 08:30', async () => {
  const s = setup({ WA_KINDS: 'reminder,confirm' }, '2026-12-03T21:10:00Z'); // чт 23:10
  const r = s.service.enqueue({ kind: 'reminder', ref: 'x:1', phone: '0541112233', lang: 'he', vars: { name: 'Dana', start: SUN } });
  assert.equal(r.sendAt, '2026-12-04T06:30:00.000Z');
});

test('confirm (30.11): всегда один шаблон с кнопкой — и за 72 ч, и за 25 ч, и за 3 ч до сессии', async () => {
  const cases = [[ID, SUN], ['44444444-3333-4333-8333-333333333333', '2026-12-04T11:00:00.000Z'], ['45444444-3333-4333-8333-333333333333', '2026-12-03T13:00:00.000Z']];
  const s = setup({ WA_KINDS: 'confirm' }, NOW);
  cases.forEach(([id, start], i) => s.W.booking({ id, startDate: start, phone: `05411122${30 + i}` }));
  for (const [id] of cases) await s.service.handleWixConfirm(id);
  await s.service.processDue();
  assert.equal(s.P.sent.length, 3);
  for (const m of s.P.sent) { assert.equal(m.name, 'ava_booking_confirmed'); assert.match(m.button, /^[A-Za-z0-9_-]{22}$/); }
  // кнопка поздней брони ведёт на страницу «онлайн-перенос недоступен»
  const late = s.store.q.getSendByKey.get(`confirm:${cases[2][0]}`).button;
  assert.equal((await s.service.resolveReschedule(late)).page, 'late');
});

test('confirm (30.11): ждали долго (Wix недоступен) — шаблон не меняется', async () => {
  const s = setup({ WA_KINDS: 'confirm' }, NOW);
  s.W.booking({ id: ID, startDate: '2026-12-04T12:00:00.000Z' }); // +26 ч
  s.W.fail = true;
  await s.service.handleWixConfirm(ID).catch(() => {});
  s.W.fail = false;
  await s.service.handleWixConfirm(ID);
  s.now.set('2026-12-03T11:30:00Z'); // до сессии 24,5 ч
  await s.service.processDue();
  assert.equal(s.P.sent[0].name, 'ava_booking_confirmed');
  assert.match(s.P.sent[0].button, /^[A-Za-z0-9_-]{22}$/);
});

test('confirm (30.11): бронь CREATED (онлайн-оплата идёт) — ждём; стала CONFIRMED — уходит в ближайшую проверку', async () => {
  const s = setup({ WA_KINDS: 'confirm' }, NOW);
  s.W.booking({ id: ID, startDate: SUN, status: 'CREATED' });
  const r = await s.service.handleWixConfirm(ID);
  assert.equal(r.status, 'scheduled');
  assert.equal(r.sendAt, '2026-12-03T10:02:00.000Z');
  assert.equal(await s.service.processDue(), 0);
  s.now.set('2026-12-03T10:02:00Z');
  assert.equal(await s.service.processDue(), 0); // всё ещё CREATED — перепроверка через 2 мин
  assert.equal(sendKey(s).status, 'scheduled');
  assert.equal(sendKey(s).send_at, '2026-12-03T10:04:00.000Z');
  s.W.bookings.get(ID).status = 'CONFIRMED'; // оплата прошла
  s.now.set('2026-12-03T10:04:00Z');
  assert.equal(await s.service.processDue(), 1);
  assert.equal(s.P.sent[0].name, 'ava_booking_confirmed');
  // повторный вызов Wix уже после CONFIRMED — дубль, второй раз не уходит
  assert.equal((await s.service.handleWixConfirm(ID)).status, 'duplicate');
});

test('confirm (30.11): бронь CREATED так и не оплачена за 60 мин — не уходит (брошенный чекаут); отменена — не уходит', async () => {
  const s = setup({ WA_KINDS: 'confirm' }, NOW);
  s.W.booking({ id: ID, startDate: SUN, status: 'CREATED' });
  await s.service.handleWixConfirm(ID);
  for (let m = 2; m <= 62; m += 2) { s.now.set(new Date(Date.parse(NOW) + m * 60e3).toISOString()); await s.service.processDue(); }
  assert.equal(s.P.sent.length, 0);
  assert.equal(sendKey(s).status, 'cancelled');
  assert.match(sendKey(s).error, /не оплачена/);

  const t = setup({ WA_KINDS: 'confirm' }, NOW);
  t.W.booking({ id: ID, startDate: SUN, status: 'CREATED' });
  await t.service.handleWixConfirm(ID);
  t.W.bookings.get(ID).status = 'CANCELED';
  t.now.set('2026-12-03T10:02:00Z');
  await t.service.processDue();
  assert.equal(t.P.sent.length, 0);
  assert.equal(sendKey(t).status, 'cancelled');

  // dry: CREATED не ставим (в dry очередь не перепроверяется) — пропуск с причиной
  const d = setup({ WA_KINDS: 'confirm', WA_MODE: 'dry' }, NOW);
  d.W.booking({ id: ID, startDate: SUN, status: 'CREATED' });
  assert.equal((await d.service.handleWixConfirm(ID)).reason, 'booking CREATED');
});

test('confirm: отменена или перенесена до отправки — не уходит; не CONFIRMED / в прошлом / < 30 мин — пропуск', async () => {
  const s = setup({ WA_KINDS: 'confirm' }, NOW);
  s.W.booking({ id: ID, startDate: SUN });
  const id2 = '55555555-3333-4333-8333-333333333333';
  s.W.booking({ id: id2, startDate: SUN, phone: '0541112298' });
  // ставим в очередь, но отправка ещё не началась (send_at в будущем)
  s.service.enqueue({ kind: 'confirm', ref: ID, phone: '0541112233', lang: 'he', vars: { name: 'Dana', start: SUN, code: 'AbCdEfGhIjKlMnOpQrStUv' }, sendAt: '2026-12-03T10:05:00Z', meta: { bookingId: ID, startDate: SUN } });
  s.service.enqueue({ kind: 'confirm', ref: id2, phone: '0541112298', lang: 'he', vars: { name: 'Dana', start: SUN, code: 'AbCdEfGhIjKlMnOpQrStUw' }, sendAt: '2026-12-03T10:05:00Z', meta: { bookingId: id2, startDate: SUN } });
  s.W.bookings.get(ID).status = 'CANCELED';
  s.W.bookings.get(id2).startDate = '2026-12-07T10:00:00.000Z';
  s.now.set('2026-12-03T10:05:00Z');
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

test('confirm + напоминание (30.11): подтверждение напоминание не закрывает; поздняя бронь (< 24 ч) — напоминания нет', async () => {
  // бронь за 3 дня: подтверждение сейчас + напоминание за 24 ч
  const u = setup({ WA_KINDS: 'reminder,confirm' }, NOW);
  u.W.booking({ id: ID, startDate: SUN });
  u.W.bookings.get(ID).createdDate = NOW;
  await u.service.handleWixConfirm(ID);
  const ur = await u.service.handleWixReminder(ID);
  assert.equal(ur.status, 'scheduled');
  assert.equal(ur.sendAt, '2026-12-05T10:00:00.000Z');

  // бронь в 12:00 на завтра 12:30 (+24,5 ч), Wix-триггер напоминания пришёл позже — напоминание всё равно идёт (создана > 24 ч до)
  const v = setup({ WA_KINDS: 'reminder,confirm' }, NOW);
  v.W.booking({ id: ID, startDate: '2026-12-04T10:30:00.000Z' });
  v.W.bookings.get(ID).createdDate = NOW;
  await v.service.handleWixConfirm(ID);
  v.now.set('2026-12-03T10:30:00Z');
  assert.equal((await v.service.handleWixReminder(ID)).status, 'scheduled');
  await v.service.processDue();
  assert.deepEqual(v.P.sent.map((x) => x.name), ['ava_booking_confirmed', 'ava_session_reminder']);

  // бронь в 15:00 на завтра 12:00 (21 ч) — подтверждение с кнопкой, напоминания нет (ни по Wix, ни по сверке)
  const w = setup({ WA_KINDS: 'reminder,confirm' }, '2026-12-03T13:00:00Z');
  w.W.booking({ id: ID, startDate: '2026-12-04T10:00:00.000Z' });
  w.W.bookings.get(ID).createdDate = '2026-12-03T13:00:00.000Z';
  await w.service.handleWixConfirm(ID);
  assert.equal((await w.service.handleWixReminder(ID)).reason, 'booked late');
  await w.service.processDue();
  assert.deepEqual(w.P.sent.map((x) => x.name), ['ava_booking_confirmed']);
  assert.match(w.P.sent[0].button, /^[A-Za-z0-9_-]{22}$/);

  // нет createdDate у Wix — по нашей записи подтверждения (поставлена позже «начало − 24 ч»)
  const x = setup({ WA_KINDS: 'reminder,confirm' }, '2026-12-03T13:00:00Z');
  x.W.booking({ id: ID, startDate: '2026-12-04T10:00:00.000Z' });
  await x.service.handleWixConfirm(ID);
  assert.equal((await x.service.handleWixReminder(ID)).reason, 'booked late');
  // ... а без подтверждения и без createdDate — прежнее правило: напоминание в тот же день (до сессии завтра)
  const y = setup({ WA_KINDS: 'reminder' }, '2026-12-03T13:00:00Z');
  y.W.booking({ id: ID, startDate: '2026-12-04T10:00:00.000Z' });
  assert.equal((await y.service.handleWixReminder(ID)).status, 'scheduled');

  // фикс 29.11 сохранён: бронь в 22:00 на завтра — 08:30 уже в день сессии, «завтра» неверно → не шлём
  const z = setup({ WA_KINDS: 'reminder' }, '2026-12-03T20:00:00Z');
  z.W.booking({ id: ID, startDate: '2026-12-04T12:00:00.000Z' });
  assert.equal((await z.service.handleWixReminder(ID)).reason, 'not tomorrow');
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
  const full = KINDS.confirm.build({ name: 'Дана Ли', start: SUN, code: 'AbCdEfGhIjKlMnOpQrStUv' }, 'ru', TZ);
  assert.equal(full.template, 'ava_booking_confirmed');
  assert.equal(KINDS.confirm.template, 'ava_booking_confirmed');
  assert.equal(KINDS.confirm.instant, true);
  assert.equal(full.button, 'AbCdEfGhIjKlMnOpQrStUv');
  assert.deepEqual(full.params, ['Дана', 'вс, 6.12', '12:00']);
  assert.match(render('ava_booking_confirmed', 'ru', full.params), /^Здравствуйте, Дана! Ваша запись подтверждена\. Ждём вас вс, 6\.12 в 12:00 в студии/);
  assert.match(render('ava_booking_confirmed', 'ru', full.params), /не позднее чем за 24 часа/);
  for (const lang of ['he', 'en']) assert.doesNotMatch(render('ava_booking_confirmed', lang, full.params), /\{\{/);
  // шаблон «_soon» убран 30.11 — его нет среди шаблонов для подачи в Meta
  assert.ok(!Object.keys(TEXTS).some((k) => /soon/.test(k)));
  assert.throws(() => KINDS.confirm.build({ name: 'Dana', start: SUN }, 'en', TZ), /кода ссылки/);
});

test('аренда TACHANA STUDIO (8.12): бот AVA не шлёт ни подтверждение, ни напоминание', async () => {
  const RENT = '87ed826a-4121-497f-83c7-bf73621ccb5a';
  const s = setup({ WA_KINDS: 'reminder,confirm' }, NOW);
  s.W.booking({ id: ID, startDate: SUN, serviceId: RENT });
  const c = await s.service.handleWixConfirm(ID);
  assert.equal(c.status, 'skipped');
  assert.equal(c.reason, 'excluded service');
  const r = await s.service.planReminder(s.W.bookings.get(ID), 'test');
  assert.equal(r.reason, 'excluded service');
  await s.service.processDue();
  assert.equal(s.P.sent.length, 0);
  // WA_EXCLUDED_SERVICE_IDS=none — исключений нет, бронь обрабатывается как раньше
  const s2 = setup({ WA_KINDS: 'confirm', WA_EXCLUDED_SERVICE_IDS: 'none' }, NOW);
  s2.W.booking({ id: ID, startDate: SUN, serviceId: RENT });
  assert.equal((await s2.service.handleWixConfirm(ID)).status, 'scheduled');
});
