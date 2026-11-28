const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../server/time');
const { toE164, mask } = require('../server/phone');
const { YOM_KIPPUR_DEFAULT } = require('../server/config');

const opts = { tz: 'Asia/Jerusalem', quietStart: '08:30', quietEnd: '21:00', blockDates: YOM_KIPPUR_DEFAULT };
const local = (d) => { const p = T.parts(d, 'Asia/Jerusalem'); return `${p.ymd} ${String(p.hh).padStart(2, '0')}:${String(p.mm).padStart(2, '0')}`; };

test('тихие часы: днём — сразу', () => {
  const t = new Date('2026-12-03T10:00:00Z'); // 12:00
  assert.equal(T.nextAllowed(t, opts).getTime(), t.getTime());
});
test('тихие часы: 22:00 → завтра 08:30', () => {
  assert.equal(local(T.nextAllowed(new Date('2026-12-03T20:00:00Z'), opts)), '2026-12-04 08:30');
});
test('тихие часы: 21:00 ровно — уже нельзя', () => {
  assert.equal(local(T.nextAllowed(new Date('2026-12-03T19:00:00Z'), opts)), '2026-12-04 08:30');
});
test('тихие часы: 06:10 → сегодня 08:30', () => {
  assert.equal(local(T.nextAllowed(new Date('2026-12-03T04:10:00Z'), opts)), '2026-12-03 08:30');
});
test('тихие часы летом (UTC+3)', () => {
  assert.equal(local(T.nextAllowed(new Date('2027-07-01T19:30:00Z'), opts)), '2027-07-02 08:30'); // 22:30
});
test('Йом Кипур: накануне после 16:00 и весь день — ничего', () => {
  // 2027-10-10 17:00 местного (UTC+3) → 2027-10-12 08:30
  assert.equal(local(T.nextAllowed(new Date('2027-10-10T14:00:00Z'), opts)), '2027-10-12 08:30');
  assert.equal(local(T.nextAllowed(new Date('2027-10-11T09:00:00Z'), opts)), '2027-10-12 08:30');
  // накануне до 16:00 — можно
  const ok = new Date('2027-10-10T09:00:00Z');
  assert.equal(T.nextAllowed(ok, opts).getTime(), ok.getTime());
});
test('шаббат — только для маркетинга', () => {
  const fri17 = new Date('2026-12-04T15:00:00Z'); // пт 17:00
  assert.equal(T.nextAllowed(fri17, opts).getTime(), fri17.getTime());
  assert.equal(local(T.nextAllowed(fri17, { ...opts, marketing: true })), '2026-12-05 20:00');
});

test('телефон → E.164', () => {
  assert.equal(toE164('054-992-8837'), '+972549928837');
  assert.equal(toE164('0549928837'), '+972549928837');
  assert.equal(toE164('+972 54 992 8837'), '+972549928837');
  assert.equal(toE164('+972 054-992-8837'), '+972549928837');
  assert.equal(toE164('972549928837'), '+972549928837');
  assert.equal(toE164('00972549928837'), '+972549928837');
  assert.equal(toE164('549928837'), '+972549928837');
  assert.equal(toE164('03-1234567'), '+97231234567');
  assert.equal(toE164('+7 916 123-45-67'), '+79161234567');
  assert.equal(toE164('12345'), null);
  assert.equal(toE164(''), null);
  assert.equal(toE164('9161234567'), null); // без «+», не израильский — не гадаем
  assert.equal(mask('+972549928837'), '+97254***8837');
});
