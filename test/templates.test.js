const test = require('node:test');
const assert = require('node:assert/strict');
const { KINDS, render, pickLang } = require('../server/templates');

const TZ = 'Asia/Jerusalem';
const start = '2026-12-04T12:30:00.000Z'; // пт 4.12, 14:30 по Израилю

test('напоминание: параметры и текст на иврите', () => {
  const { params, button } = KINDS.reminder.build({ name: 'דנה לוי', start }, 'he', TZ);
  assert.deepEqual(params, ['דנה', 'יום ו׳, 4.12', '14:30']);
  assert.equal(button, null);
  const t = render('ava_session_reminder', 'he', params);
  assert.match(t, /^היי דנה, מחכים לכם מחר, יום ו׳, 4\.12 בשעה 14:30, בסטודיו AVA/);
  assert.doesNotMatch(t, /\{\{/);
});

test('напоминание: английский и русский', () => {
  const en = KINDS.reminder.build({ name: 'Dana Levi', start }, 'en', TZ).params;
  assert.deepEqual(en, ['Dana', 'Fri, 4 Dec', '14:30']);
  assert.match(render('ava_session_reminder', 'en', en), /^Hi Dana, we're looking forward to seeing you tomorrow, Fri, 4 Dec at 14:30/);
  const ru = KINDS.reminder.build({ name: 'Дана', start }, 'ru', TZ).params;
  assert.deepEqual(ru, ['Дана', 'пт, 4.12', '14:30']);
  assert.match(render('ava_session_reminder', 'ru', ru), /^Здравствуйте, Дана! Ждём вас завтра, пт, 4\.12 в 14:30/);
});

test('летнее время: 14:30 по Израилю в июле', () => {
  const p = KINDS.reminder.build({ name: 'Dana', start: '2027-07-02T11:30:00Z' }, 'en', TZ).params;
  assert.equal(p[2], '14:30');
});

test('напоминание без имени — ошибка', () => {
  assert.throws(() => KINDS.reminder.build({ name: '  ', start }, 'he', TZ), /нет имени/);
});

test('сертификат: параметры, кнопка, проверка пути', () => {
  const r = KINDS.gift.build({ name: 'Dana Levi', what: '45 דקות\n+ עריכה', cardPath: 'order/0123456789abcdef01234567' }, 'he');
  assert.deepEqual(r.params, ['Dana', '45 דקות + עריכה']); // перевод строки в параметре Meta запрещён
  assert.equal(r.button, 'order/0123456789abcdef01234567');
  for (const lang of ['he', 'en', 'ru']) assert.doesNotMatch(render('ava_gift_card', lang, r.params), /\{\{/);
  assert.throws(() => KINDS.gift.build({ name: 'D', what: 'x', cardPath: '../admin' }), /cardPath/);
  assert.throws(() => KINDS.gift.build({ name: 'D', cardPath: 'abc' }), /vars.what/);
});

test('выбор языка', () => {
  assert.equal(pickLang('iw-IL'), 'he');
  assert.equal(pickLang(null, 'ru'), 'ru');
  assert.equal(pickLang('fr', 'de'), null);
});
