// Новые виды 1.12.2026: gallery_ready, gallery_expiring, review_request, payment_receipt.
const test = require('node:test');
const assert = require('node:assert/strict');
const { KINDS, TEXTS, FOOTERS, BUTTONS, render, GOOGLE_REVIEW_URL } = require('../server/templates');
const { setup } = require('./helpers');

const TZ = 'Asia/Jerusalem';
const TOKEN = 'Ab3dEfGh1jKlMn0pQrStUv'; // 22 знака, как токен галереи
const RCPT = 'r_0123456789abcdefABCD';
const ALL = 'gallery_ready,gallery_expiring,payment_receipt,review_request';
const GV = { name: 'Dana Levi', shootDate: '2026-12-03', until: '2026-12-10T10:00:00.000Z', token: TOKEN };

test('шаблоны: у каждого три языка, подвал, кнопка; переменные не в начале и не в конце; лимиты Meta', () => {
  for (const [tpl, langs] of Object.entries(TEXTS)) {
    for (const lang of ['he', 'en', 'ru']) {
      const t = langs[lang];
      assert.ok(t, `${tpl}/${lang}`);
      assert.ok(t.length <= 1024, `${tpl}/${lang} длиннее 1024`);
      assert.doesNotMatch(t.trim(), /^\{\{\d+\}\}|\{\{\d+\}\}$/, `${tpl}/${lang}: переменная в начале или в конце`);
      assert.ok(FOOTERS[tpl] && FOOTERS[tpl][lang] && FOOTERS[tpl][lang].length <= 60, `${tpl}/${lang} подвал`);
      assert.ok(BUTTONS[tpl] && BUTTONS[tpl][lang] && BUTTONS[tpl][lang].length <= 25, `${tpl}/${lang} кнопка`);
      assert.doesNotMatch(t, /ולאד|ולד|Влад|Vlad/, 'имя Влада в шаблоне не нужно');
    }
  }
  // у каждого вида есть свой шаблон
  for (const k of Object.values(KINDS)) assert.ok(TEXTS[k.template], k.template);
});

test('gallery_ready: параметры на трёх языках, кнопка = токен, срок в meta', () => {
  const he = KINDS.gallery_ready.build(GV, 'he', TZ);
  assert.deepEqual(he.params, ['Dana', '3.12', 'יום ה׳, 10.12']);
  assert.equal(he.button, TOKEN);
  assert.equal(he.meta.until, GV.until);
  assert.match(render('ava_photos_ready', 'he', he.params), /^היי Dana, התמונות מהצילום שלכם ב-3\.12 בסטודיו AVA מוכנות/);
  const en = KINDS.gallery_ready.build(GV, 'en', TZ).params;
  assert.deepEqual(en, ['Dana', '3 Dec', 'Thu, 10 Dec']);
  assert.match(render('ava_photos_ready', 'en', en), /available until Thu, 10 Dec, so/);
  const ru = KINDS.gallery_ready.build({ ...GV, name: 'Дана' }, 'ru', TZ).params;
  assert.match(render('ava_photos_ready', 'ru', ru), /^Здравствуйте, Дана! Фото с вашей съёмки в AVA 3\.12 готовы/);
  for (const lang of ['he', 'en', 'ru']) assert.doesNotMatch(render('ava_photos_ready', lang, he.params), /\{\{/);
  assert.equal(BUTTONS.ava_photos_ready.url, 'https://gallery.anivea.com/g/{{1}}');
  assert.throws(() => KINDS.gallery_ready.build({ ...GV, token: '../admin' }, 'he', TZ), /токен галереи/);
  assert.throws(() => KINDS.gallery_ready.build({ ...GV, until: 'завтра' }, 'he', TZ), /vars.until/);
  assert.throws(() => KINDS.gallery_ready.build({ ...GV, shootDate: '' }, 'he', TZ), /vars.shootDate/);
  assert.throws(() => KINDS.gallery_ready.build({ ...GV, name: '' }, 'he', TZ), /vars.name/);
});

test('gallery_expiring, review_request, payment_receipt: параметры и проверки', () => {
  const ex = KINDS.gallery_expiring.build({ name: 'Dana', until: GV.until, token: TOKEN }, 'en', TZ);
  assert.deepEqual(ex.params, ['Dana', 'Thu, 10 Dec']);
  assert.equal(ex.button, TOKEN);
  assert.match(render('ava_photos_expiring', 'en', ex.params), /available until Thu, 10 Dec\./);

  const rv = KINDS.review_request.build({ name: 'Dana Levi', start: '2026-12-02T12:00:00Z' }, 'he', TZ);
  assert.deepEqual(rv.params, ['Dana', '2.12']);
  assert.equal(rv.button, null); // статическая кнопка
  assert.equal(KINDS.review_request.category, 'MARKETING');
  assert.equal(KINDS.review_request.api, false);
  assert.equal(BUTTONS.ava_session_feedback.url, GOOGLE_REVIEW_URL);
  assert.match(FOOTERS.ava_session_feedback.he, /הסר/); // отказ в подвале = слово стоп-листа

  const pr = KINDS.payment_receipt.build({ name: 'Анна Ким', amount: 360, what: 'Full Body 30 min\n+ Pet', receiptPath: RCPT }, 'ru');
  assert.deepEqual(pr.params, ['Анна', '₪360', 'Full Body 30 min + Pet']);
  assert.equal(pr.button, RCPT);
  assert.match(render('ava_payment_receipt', 'ru', pr.params), /^Здравствуйте, Анна! Оплата ₪360 получена/);
  assert.equal(KINDS.payment_receipt.build({ name: 'A', amount: '₪ 412.50', what: 'x', receiptPath: RCPT }).params[1], '₪412.5');
  assert.throws(() => KINDS.payment_receipt.build({ name: 'A', amount: 'abc', what: 'x', receiptPath: RCPT }), /vars.amount/);
  assert.throws(() => KINDS.payment_receipt.build({ name: 'A', amount: 0, what: 'x', receiptPath: RCPT }), /vars.amount/);
  assert.throws(() => KINDS.payment_receipt.build({ name: 'A', amount: 10, receiptPath: RCPT }), /vars.what/);
  assert.throws(() => KINDS.payment_receipt.build({ name: 'A', amount: 10, what: 'x', receiptPath: 'short' }), /vars.receiptPath/);
  for (const k of ['gallery_ready', 'gallery_expiring', 'payment_receipt']) {
    assert.equal(KINDS[k].api, true, k);
    assert.equal(KINDS[k].category, 'UTILITY', k);
    assert.ok(!KINDS[k].instant, `${k}: тихие часы действуют`);
  }
});

test('gallery_ready по contactId: телефон и язык из контакта Wix; ночью — в 08:30; повтор — дубль', async () => {
  const s = setup({ WA_KINDS: ALL }, '2026-12-03T20:30:00Z'); // 22:30 по Израилю
  s.W.contacts.set('c-1', { id: 'c-1', locale: 'ru', labels: [], phone: '+972541112233', phoneCountry: 'IL' });
  const r = await s.service.enqueueApi({ kind: 'gallery_ready', ref: 'sess-1', contactId: 'c-1', vars: { ...GV, name: 'Дана' } });
  assert.equal(r.status, 'scheduled');
  assert.equal(r.sendAt, '2026-12-04T06:30:00.000Z'); // 08:30
  const row = s.store.q.getSendByKey.get('gallery_ready:sess-1');
  assert.equal(row.lang, 'ru');
  assert.equal(row.phone, '+972541112233');
  assert.equal(JSON.parse(row.meta).until, GV.until);
  assert.equal((await s.service.enqueueApi({ kind: 'gallery_ready', ref: 'sess-1', contactId: 'c-1', vars: GV })).status, 'duplicate');
  // у контакта нет телефона — пропуск
  s.W.contacts.set('c-2', { id: 'c-2', locale: 'he', labels: [], phone: '' });
  assert.equal((await s.service.enqueueApi({ kind: 'gallery_ready', ref: 'sess-2', contactId: 'c-2', vars: GV })).status, 'skipped');
  s.now.set('2026-12-04T06:31:00Z');
  await s.service.processDue();
  assert.deepEqual(s.P.sent[0], { to: '+972541112233', name: 'ava_photos_ready', lang: 'ru', params: ['Дана', '3.12', 'чт, 10.12'], button: TOKEN });
});

test('gallery_expiring: срок прошёл до отправки — не шлём; срок раньше 08:30 — пропуск сразу', async () => {
  const s = setup({ WA_KINDS: ALL }, '2026-12-03T18:00:00Z'); // 20:00
  const a = s.service.enqueue({ kind: 'gallery_expiring', ref: 'sess-1:2026-12-04', phone: '0541112233', lang: 'he', vars: { name: 'Dana', until: '2026-12-04T07:00:00Z', token: TOKEN } });
  assert.equal(a.status, 'scheduled'); // 20:00 < 21:00 — сразу
  // ещё одно, поставленное в 21:30: до 08:30 срок (07:00Z = 09:00) не пройдёт → в очереди
  s.now.set('2026-12-03T19:30:00Z');
  const b = s.service.enqueue({ kind: 'gallery_expiring', ref: 'sess-2:2026-12-04', phone: '0541112234', lang: 'he', vars: { name: 'Dana', until: '2026-12-04T07:00:00Z', token: TOKEN } });
  assert.equal(b.sendAt, '2026-12-04T06:30:00.000Z');
  // срок 06:00Z (08:00) — раньше ближайшего разрешённого 08:30 → пропуск
  const c = s.service.enqueue({ kind: 'gallery_expiring', ref: 'sess-3:2026-12-04', phone: '0541112235', lang: 'he', vars: { name: 'Dana', until: '2026-12-04T06:00:00Z', token: TOKEN } });
  assert.equal(c.status, 'skipped');
  // сервер «проспал» (рестарт): обработка после срока — отмена, а не отправка
  s.now.set('2026-12-04T07:30:00Z');
  await s.service.processDue();
  const row = s.store.q.getSendByKey.get('gallery_expiring:sess-2:2026-12-04');
  assert.equal(row.status, 'cancelled');
  assert.match(row.error, /галерея уже закрыта/);
});

test('payment_receipt: уходит сразу днём с кнопкой-токеном; выключен в WA_KINDS — пропуск', async () => {
  const s = setup({ WA_KINDS: ALL }, '2026-12-03T10:00:00Z');
  const r = s.service.enqueue({ kind: 'payment_receipt', ref: 'ord-77', phone: '052-000-1111', lang: 'he', vars: { name: 'Dana', amount: 360, what: 'Full Body 30 min', receiptPath: RCPT } });
  assert.equal(r.status, 'scheduled');
  await s.service.processDue();
  assert.deepEqual(s.P.sent[0], { to: '+972520001111', name: 'ava_payment_receipt', lang: 'he', params: ['Dana', '₪360', 'Full Body 30 min'], button: RCPT });
  const off = setup({ WA_KINDS: 'gift' }, '2026-12-03T10:00:00Z');
  assert.equal(off.service.enqueue({ kind: 'payment_receipt', ref: 'ord-1', phone: '0520001111', vars: {} }).status, 'skipped');
});

const D1 = 'd1111111-1111-4111-8111-111111111111';
const D2 = 'd2222222-1111-4111-8111-111111111111';
const D3 = 'd3333333-1111-4111-8111-111111111111';
const D4 = 'd4444444-1111-4111-8111-111111111111';
const D5 = 'd5555555-1111-4111-8111-111111111111';

test('review_request: ночная сверка берёт вчерашние брони; только согласие; через 24 ч после конца; один раз на номер', async () => {
  const s = setup({ WA_KINDS: 'review_request' }, '2026-12-03T02:50:00Z'); // чт 04:50
  const sub = { phoneSub: 'SUBSCRIBED', contactPhone: '+972541112233' };
  s.W.booking({ id: D1, startDate: '2026-12-02T12:00:00.000Z', endDate: '2026-12-02T12:30:00.000Z', ...sub });
  s.W.booking({ id: D2, startDate: '2026-12-02T15:00:00.000Z', endDate: '2026-12-02T15:30:00.000Z', ...sub }); // тот же номер
  s.W.booking({ id: D3, startDate: '2026-12-02T13:00:00.000Z', endDate: '2026-12-02T13:30:00.000Z', phone: '0541110003' }); // нет согласия
  s.W.booking({ id: D4, startDate: '2026-12-02T14:00:00.000Z', endDate: '2026-12-02T14:30:00.000Z', phone: '0541110004', phoneSub: 'SUBSCRIBED', contactPhone: '+972541110004', attendance: 'NOT_ATTENDED' });
  s.W.booking({ id: D5, startDate: '2026-12-02T16:00:00.000Z', status: 'CANCELED', phone: '0541110005', ...sub });
  const r = await s.service.reconcile();
  assert.deepEqual(r.review, { total: 5, queued: 2, duplicate: 0, skipped: 3, error: 0 });
  assert.equal(r.total, 0); // напоминания выключены — Wix за ними не ходили
  assert.equal(s.store.q.getSendByKey.get(`review_request:${D1}`).send_at, '2026-12-03T12:30:00.000Z');
  assert.match(s.store.q.events.all(50).map((e) => e.msg).join('\n'), /нет согласия на рассылку/);

  s.now.set('2026-12-03T12:31:00Z');
  await s.service.processDue();
  assert.equal(s.P.sent.length, 1);
  assert.deepEqual(s.P.sent[0], { to: '+972541112233', name: 'ava_session_feedback', lang: 'he', params: ['Dana', '2.12'], button: null });
  // вторая бронь того же номера — не чаще раза в 90 дней
  s.now.set('2026-12-03T15:31:00Z');
  await s.service.processDue();
  assert.equal(s.P.sent.length, 1);
  const second = s.store.q.getSendByKey.get(`review_request:${D2}`);
  assert.equal(second.status, 'cancelled');
  assert.match(second.error, /уже была/);
});

test('review_request: шаббат — после 20:00 субботы; отмена брони и отзыв согласия до отправки — не шлём', async () => {
  const s = setup({ WA_KINDS: 'review_request' }, '2026-12-05T02:50:00Z'); // сб 04:50
  s.W.booking({ id: D1, startDate: '2026-12-04T09:00:00.000Z', endDate: '2026-12-04T10:00:00.000Z', phoneSub: 'SUBSCRIBED', contactPhone: '+972541112233' });
  s.W.booking({ id: D2, startDate: '2026-12-04T11:00:00.000Z', endDate: '2026-12-04T12:00:00.000Z', phone: '0541110002', phoneSub: 'SUBSCRIBED', contactPhone: '+972541110002' });
  const r = await s.service.reconcile();
  assert.equal(r.review.queued, 2);
  assert.equal(s.store.q.getSendByKey.get(`review_request:${D1}`).send_at, '2026-12-05T18:00:00.000Z'); // сб 20:00
  s.W.bookings.get(D1).status = 'CANCELED';
  s.W.contacts.get(`c-${D2}`).phoneSubscription = 'UNSUBSCRIBED';
  s.now.set('2026-12-05T18:05:00Z');
  await s.service.processDue();
  assert.equal(s.P.sent.length, 0);
  assert.match(s.store.q.getSendByKey.get(`review_request:${D1}`).error, /CANCELED/);
  assert.match(s.store.q.getSendByKey.get(`review_request:${D2}`).error, /нет согласия/);
});

test('review_request: старые брони не догоняем; согласие на другой номер — пропуск; WA_REVIEW_REQUIRE_OPTIN=off', async () => {
  const s = setup({ WA_KINDS: 'review_request' }, '2026-12-03T02:50:00Z');
  const old = s.W.booking({ id: D1, startDate: '2026-11-30T09:00:00.000Z', endDate: '2026-11-30T10:00:00.000Z', phoneSub: 'SUBSCRIBED', contactPhone: '+972541112233' });
  assert.equal((await s.service.planReview(old, 'test')).reason, 'too old');
  const other = s.W.booking({ id: D2, startDate: '2026-12-02T09:00:00.000Z', endDate: '2026-12-02T10:00:00.000Z', phoneSub: 'SUBSCRIBED', contactPhone: '+972549999999' });
  assert.match((await s.service.planReview(other, 'test')).reason, /другой номер/);
  const noOpt = setup({ WA_KINDS: 'review_request', WA_REVIEW_REQUIRE_OPTIN: 'off' }, '2026-12-03T02:50:00Z');
  const b = noOpt.W.booking({ id: D3, startDate: '2026-12-02T09:00:00.000Z', endDate: '2026-12-02T10:00:00.000Z' });
  assert.equal((await noOpt.service.planReview(b, 'test')).status, 'scheduled');
});
