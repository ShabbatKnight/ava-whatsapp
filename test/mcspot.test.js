// Воронка A «гость Spot через Instagram» (A1i, A3, A4, REC), подавление /mc/follow, B3, правила времени slotFor (раунд 7).
// ManyChat, Wix и ava-spot-server — моки. Израиль в декабре = UTC+2. 2026-12-06 — воскресенье.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { createService } = require('../server/service');
const { createApp } = require('../server/app');
const { createManychat, parseInbound, cap20 } = require('../server/manychat');
const { createLoyalty } = require('../server/loyalty');
const { slotFor, createSpotApi, closeDate, firstName, rtlLines, e1DayFor, e1AtFor, eventDayOf, spotChainTimes, chainBounds } = require('../server/mcSpot');
const { fakeWix, fakeProvider, clock } = require('./helpers');

const Z = (s) => Date.parse(s);
const INTRO = 'https://www.instagram.com/reel/AVAintro/';
const H = 3600e3; const M = 60e3;
const TZ = { tz: 'Asia/Jerusalem' };

// ---------- slotFor ----------
test('slotFor: тихие часы 10–20 (A3/A4) и 09–22 без шаббата (A1n/A2n)', () => {
  const d = Z('2026-12-06T19:30:00Z'); // вс 21:30
  assert.deepEqual(slotFor(d, { ...TZ }), { at: Z('2026-12-07T08:00:00Z'), how: 'later' }, '→ пн 10:00');
  assert.deepEqual(slotFor(d, { ...TZ, hours: '09:00-22:00', shabbat: false }), { at: d, how: 'desired' });
  assert.deepEqual(slotFor(Z('2026-12-07T05:30:00Z'), { ...TZ }), { at: Z('2026-12-07T08:00:00Z'), how: 'later' }, 'пн 07:30 → 10:00');
});

test('slotFor: шаббат пт 14:00 – сб 20:00 для A3/A4; A1n/A2n можно', () => {
  const fri = Z('2026-12-04T13:00:00Z'); // пт 15:00
  assert.equal(slotFor(fri, { ...TZ }).at, Z('2026-12-06T08:00:00Z'), 'сб 20:00 уже вне часов → вс 10:00');
  assert.equal(slotFor(Z('2026-12-04T11:30:00Z'), { ...TZ }).at, Z('2026-12-04T11:30:00Z'), 'пт 13:30 — можно');
  assert.equal(slotFor(fri, { ...TZ, hours: '09:00-22:00', shabbat: false }).at, fri);
  assert.equal(slotFor(fri, { ...TZ, hours: '09:00-22:00', shabbat: true }).at, Z('2026-12-05T18:00:00Z'), 'с часами до 22 — сб 20:00');
  // назад через шаббат: окно кончается в сб 12:00 → последнее разрешённое — пт 13:59
  const r = slotFor(fri, { ...TZ, windowEndMs: Z('2026-12-05T10:00:00Z') });
  assert.deepEqual(r, { at: Z('2026-12-04T11:59:00Z'), how: 'earlier' });
});

test('slotFor: окно — позже windowEnd → последнее разрешённое раньше; раньше floor → пропуск', () => {
  const d = Z('2026-12-06T19:30:00Z'); // вс 21:30
  const winEnd = Z('2026-12-07T07:00:00Z'); // пн 09:00
  assert.deepEqual(slotFor(d, { ...TZ, windowEndMs: winEnd }), { at: Z('2026-12-06T17:59:00Z'), how: 'earlier' }, 'вс 19:59');
  const r = slotFor(d, { ...TZ, windowEndMs: winEnd, floorMs: Z('2026-12-06T18:30:00Z') });
  assert.ok(r.skip && /no allowed time/.test(r.skip));
  assert.ok(slotFor(d, { ...TZ, windowEndMs: Z('2026-12-06T10:00:00Z'), floorMs: Z('2026-12-06T11:00:00Z') }).skip, 'окно уже закрыто');
});

test('slotFor: A4 ≥ A3 + 3 ч (floor) и день e1 ≥ 14:00; A3 в день e1 ≥ 12:00', () => {
  const e1 = { ymd: '2026-12-07', notBefore: '14:00' };
  // A4 желаемо пн 10:01, день e1 → 14:00
  assert.deepEqual(slotFor(Z('2026-12-07T08:01:00Z'), { ...TZ, e1 }), { at: Z('2026-12-07T12:00:00Z'), how: 'later' });
  // A3 отправлен в пн 12:00 → A4 не раньше 15:00, желаемо 14:30 → 15:00
  assert.equal(slotFor(Z('2026-12-07T12:30:00Z'), { ...TZ, e1, floorMs: Z('2026-12-07T13:00:00Z') }).at, Z('2026-12-07T13:00:00Z'));
  // окно кончается раньше A3 + 3 ч → пропуск
  assert.ok(slotFor(Z('2026-12-07T08:01:00Z'), { ...TZ, e1, floorMs: Z('2026-12-06T18:05:00Z'), windowEndMs: Z('2026-12-07T10:31:00Z') }).skip);
  // A3: желаемо вс 23:00 → пн 10:00, но день e1 → 12:00
  assert.deepEqual(slotFor(Z('2026-12-06T21:00:00Z'), { ...TZ, e1: { ymd: '2026-12-07', notBefore: '12:00' } }), { at: Z('2026-12-07T10:00:00Z'), how: 'later' });
});

test('slotFor: Йом Кипур (blockDates) — вперёд и назад', () => {
  const o = { ...TZ, blockDates: ['2027-10-11'] }; // пн
  assert.equal(slotFor(Z('2027-10-10T14:00:00Z'), o).at, Z('2027-10-12T07:00:00Z'), 'канун 17:00 (летнее UTC+3) → вт 10:00');
  assert.deepEqual(slotFor(Z('2027-10-10T14:00:00Z'), { ...o, windowEndMs: Z('2027-10-11T09:00:00Z') }), { at: Z('2027-10-10T12:59:00Z'), how: 'earlier' }, '→ канун 15:59');
});

test('helpers: дата закрытия, имя, подпись кнопки ≤ 20', () => {
  assert.equal(closeDate('2026-12-13T22:00:00Z', 'he', 'Asia/Jerusalem'), '13.12', 'закрытие в 00:00 14.12 → «до 13.12»');
  assert.equal(closeDate('2026-12-05T10:00:00Z', 'en', 'Asia/Jerusalem'), 'Dec 5');
  assert.equal(closeDate('2026-12-05T10:00:00Z', 'ru', 'Asia/Jerusalem'), '5 декабря');
  assert.equal(firstName('Dana Levi'), 'Dana'); assert.equal(firstName('dana@x.com'), ''); assert.equal(firstName(''), '');
  assert.equal(cap20('לצפייה · Watch'), 'לצפייה · Watch');
  assert.equal([...new Intl.Segmenter().segment(cap20('A very long button caption here'))].length, 20);
});

// ---------- сервис ----------
function mcApi() {
  const M2 = { calls: [], fail: null };
  M2.fetch = async (url, o) => {
    const body = JSON.parse(o.body);
    M2.calls.push({ url, body });
    if (M2.fail) return new Response(JSON.stringify({ status: 'error', code: M2.fail, message: 'x' }), { status: 400 });
    return new Response(JSON.stringify({ status: 'success' }), { status: 200 });
  };
  M2.sends = () => M2.calls.filter((c) => c.url.endsWith('/fb/sending/sendContent')).map((c) => c.body);
  M2.texts = () => M2.sends().map((b) => b.data.content.messages[0].text);
  return M2;
}
function wixApi() {
  const W = { calls: [], members: [], memberFail: false };
  W.fetch = async (url, o) => {
    const u = new URL(url); const body = o.body ? JSON.parse(o.body) : null;
    W.calls.push({ path: u.pathname, body });
    const json = (j, st = 200) => new Response(JSON.stringify(j), { status: st });
    if (u.pathname === '/contacts/v4/contacts/query') return json({ contacts: [] });
    if (u.pathname === '/contacts/v4/contacts') return json({ contact: { id: '11111111-2222-4333-8444-555555555555' } });
    if (u.pathname === '/loyalty-accounts/v1/accounts/fetch-by') return json({}, 404);
    if (u.pathname === '/loyalty-accounts/v1/accounts') return json({ account: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } });
    if (u.pathname.endsWith('/earn-points')) return json({});
    if (u.pathname === '/contacts/v4/labels') return W.labelFail ? json({ message: 'no perm' }, 403) : json({ label: { key: 'custom.source-instagram-follow' } });
    if (/\/contacts\/v4\/contacts\/[^/]+\/labels$/.test(u.pathname)) return json({ contact: {} });
    if (u.pathname === '/members/v1/members/query') {
      if (W.memberFail) return json({ message: 'forbidden' }, 403);
      const e = body.query.filter.loginEmail;
      return json({ members: W.members.includes(e) ? [{ id: 'm', loginEmail: e }] : [] });
    }
    return json({ message: 'unexpected' }, 404);
  };
  return W;
}
function spotFake() {
  const S = { calls: [], fail: false, st: {} };
  S.story = { ok: true, awarded: true, amount: 5, lang: 'he', name: 'Dana' }; S.storyCalls = [];
  S.api = {
    configured: () => true,
    async story(mc) { S.storyCalls.push(mc); if (S.storyFail) throw new Error('mc-story 502'); return S.story; },
    async status(mc) { S.calls.push(mc); if (S.fail) throw new Error('mc-status 502'); const row = S.store && S.store.q.spotGet.get(mc);
      return { registered: Boolean(row && row.reg_at), claimed: false, unsub: false, closesAt: '2026-12-13T22:00:00Z', ...(S.st[mc] || {}) }; },
  };
  return S;
}

function setup(env = {}, start = '2026-12-06T11:00:00Z', extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-spot-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_AI: 'off', MC_AI: 'draft', MC_SECRET: 'mc-sec', MC_API_TOKEN: 'mc-tok', WIX_API_KEY: 'wix-key',
    WA_INTERNAL_TOKEN: 'int-tok', MC_SPOT: 'on', MC_SPOT_INTRO_URL: INTRO, ...env });
  const store = openDb(dir);
  const now = clock(start);
  const MC = mcApi(); const W = wixApi(); const S = spotFake(); S.store = store;
  const manychat = createManychat({ apiToken: cfg.MC.apiToken, base: 'https://mc.test' }, MC.fetch);
  const loyalty = createLoyalty({ ...cfg.WIX, base: 'https://wix.test', appId: cfg.MC.coins.appId }, W.fetch);
  const N = { tg: [], handoffs: [], drafts: [] };
  const notifier = { async send(html) { N.tg.push(html); }, async draft(p) { N.drafts.push(p); }, async handoff(p) { N.handoffs.push(p); }, configured: () => true };
  const service = createService({ cfg, store, provider: fakeProvider().api, wix: fakeWix().api, now, notifier, manychat, loyalty, spotApi: S.api, ...extra });
  return { cfg, store, now, MC, W, S, N, service };
}
const ID = '987654321';
const m = (o = {}) => parseInbound({ id: ID, first_name: 'Dana', ig_username: 'dana.l', ...o });
const reg = (o = {}) => ({ mc: ID, eventId: 'ev-0612', name: 'Dana Levi', lang: 'he', galleryUrl: 'https://spot.anivea.com/spot/g/ev-0612?t=tok1', giftUrl: 'https://spot.anivea.com/spot/go/ev-0612/gift?t=tok1&c=d0',
  closesAt: '2026-12-13T22:00:00Z', regAt: '2026-12-06T11:05:00Z', emailOptOut: false, ...o });
// последняя запись шага (ключи: spot:<mc>:<день визита>:A1i|REC, spot:<mc>:<eventId>:A3|A4, follow:<mc>:B3)
const job = (s, step) => s.store.db.prepare('SELECT * FROM mc_jobs WHERE mc=? AND step=? ORDER BY id DESC LIMIT 1').get(ID, step);
async function at(s, isoT) { s.now.set(isoT); await s.service.processSpotDue(); }
async function say(s, text) { const r = s.service.handleMcInbound(m({ text })); if (r && r.done) await r.done; await new Promise((x) => setImmediate(x)); return r; }


// ---------- slotFor (чистая функция; шаббат — опция) ----------
test('slotFor: тихие часы 10–20 и 09–22', () => {
  const d = Z('2026-12-06T19:30:00Z'); // вс 21:30
  assert.deepEqual(slotFor(d, { ...TZ, shabbat: false }), { at: Z('2026-12-07T08:00:00Z'), how: 'later' }, '→ пн 10:00');
  assert.deepEqual(slotFor(d, { ...TZ, hours: '09:00-22:00', shabbat: false }), { at: d, how: 'desired' });
});

test('slotFor: шаббат учитывается только с shabbat:true (для DM снят, раунд 7)', () => {
  const fri = Z('2026-12-04T13:00:00Z'); // пт 15:00
  assert.equal(slotFor(fri, { ...TZ, shabbat: false }).at, fri, 'DM: пт 15:00 можно');
  assert.equal(slotFor(fri, { ...TZ, shabbat: true }).at, Z('2026-12-06T08:00:00Z'), 'с шаббатом → вс 10:00');
  assert.deepEqual(slotFor(fri, { ...TZ, shabbat: true, windowEndMs: Z('2026-12-05T10:00:00Z') }), { at: Z('2026-12-04T11:59:00Z'), how: 'earlier' });
});

test('slotFor: окно, нижняя граница, направления, несколько дней с поздним началом', () => {
  const d = Z('2026-12-06T19:30:00Z');
  const o = { ...TZ, shabbat: false };
  assert.deepEqual(slotFor(d, { ...o, windowEndMs: Z('2026-12-07T07:00:00Z') }), { at: Z('2026-12-06T17:59:00Z'), how: 'earlier' });
  assert.ok(/no allowed time/.test(slotFor(d, { ...o, windowEndMs: Z('2026-12-07T07:00:00Z'), floorMs: Z('2026-12-06T18:30:00Z') }).skip));
  assert.ok(slotFor(d, { ...o, dir: 'forward', windowEndMs: Z('2026-12-07T07:00:00Z') }).skip, 'только вперёд — не помещается');
  assert.equal(slotFor(Z('2026-12-07T08:30:00Z'), { ...o, dir: 'back', e1: [{ ymd: '2026-12-07', notBefore: '10:45' }] }).at, Z('2026-12-06T17:59:00Z'));
  assert.equal(slotFor(Z('2026-12-07T08:00:00Z'), { ...o, e1: [{ ymd: '2026-12-07', notBefore: '12:00' }, { ymd: '2026-12-08', notBefore: '11:00' }] }).at, Z('2026-12-07T10:00:00Z'));
});

test('slotFor: Йом Кипур (blockDates) — вперёд и назад', () => {
  const o = { ...TZ, shabbat: false, blockDates: ['2027-10-11'] };
  assert.equal(slotFor(Z('2027-10-10T14:00:00Z'), o).at, Z('2027-10-12T07:00:00Z'));
  assert.deepEqual(slotFor(Z('2027-10-10T14:00:00Z'), { ...o, windowEndMs: Z('2027-10-11T09:00:00Z') }), { at: Z('2027-10-10T12:59:00Z'), how: 'earlier' });
});

test('helpers: дата закрытия, имя (заглавная, кроме иврита), RLM, подпись ≤ 20, id ≤ 20 цифр', () => {
  assert.equal(closeDate('2026-12-13T22:00:00Z', 'he', 'Asia/Jerusalem'), '13.12');
  assert.equal(closeDate('2026-12-05T10:00:00Z', 'en', 'Asia/Jerusalem'), 'Dec 5');
  assert.equal(closeDate('2026-12-05T10:00:00Z', 'ru', 'Asia/Jerusalem'), '5 декабря');
  assert.equal(firstName('dana levi'), 'Dana'); assert.equal(firstName('аня'), 'Аня'); assert.equal(firstName('éva'), 'Éva'); assert.equal(firstName('דנה'), 'דנה');
  assert.equal(firstName('dana@x.com'), ''); assert.equal(firstName(''), '');
  assert.equal(rtlLines('Dana, שלום\nשורה'), '‏Dana, שלום\nשורה'); assert.equal(rtlLines('שלום Dana'), 'שלום Dana');
  assert.equal(cap20('לצפייה · Watch'), 'לצפייה · Watch');
  assert.equal([...new Intl.Segmenter().segment(cap20('A very long button caption here'))].length, 20);
  assert.equal(parseInbound({ id: '1'.repeat(20) }).id, '1'.repeat(20)); assert.equal(parseInbound({ id: '1'.repeat(21) }), null);
});

// ---------- письма цепочки Spot и день e1 ----------
test('цепочка: e1/e2/e3 как spotChain due(); шаббат писем по умолчанию не учитывается; e2 только при marketing && !optOut', () => {
  const base = { regMs: Z('2026-12-06T10:00:00Z'), eventDay: '2026-12-06', closesAt: '2026-12-13T22:00:00Z' };
  const t = spotChainTimes(base);
  assert.equal(t.e1, Z('2026-12-07T08:00:00Z'), 'e1 пн 10:00');
  assert.equal(t.e2, Z('2026-12-09T08:00:00Z'), 'e2 ср 10:00');
  assert.equal(t.e3, Z('2026-12-12T08:00:00Z'), 'e3 сб 12.12 10:00 (без шаббата)');
  assert.equal(spotChainTimes({ ...base, shabbat: true }).e3, Z('2026-12-13T08:00:00Z'), 'с шаббатом — вс 13.12');
  assert.equal(spotChainTimes({ ...base, optOut: true }).e2, null);
  assert.equal(spotChainTimes({ ...base, marketing: false }).e2, null);
  assert.deepEqual(chainBounds(t), [{ ymd: '2026-12-07', notBefore: '10:45' }, { ymd: '2026-12-09', notBefore: '10:45' }, { ymd: '2026-12-12', notBefore: '10:45' }]);
  assert.deepEqual(chainBounds(t, { extra: [{ ymd: '2026-12-07', notBefore: '12:00' }] })[0], { ymd: '2026-12-07', notBefore: '12:00' });
});

test('день e1: из eventId, иначе день регистрации; рег + 12 ч; шаббат — только с MC_SPOT_CHAIN_SHABBAT=on', () => {
  assert.equal(eventDayOf('2026-12-06-cafe-amira'), '2026-12-06'); assert.equal(eventDayOf('ev-0612'), null);
  assert.equal(e1DayFor(Z('2026-12-06T22:30:00Z'), { eventDay: '2026-12-06' }), '2026-12-07', 'пн 00:30 на событие вс → пн 12:30');
  assert.equal(e1DayFor(Z('2026-12-06T22:30:00Z')), '2026-12-08', 'по дню регистрации (пн) → вт 10:00');
  assert.equal(e1AtFor(Z('2026-12-06T21:50:00Z')), Z('2026-12-07T09:50:00Z'), 'вс 23:50 → пн 11:50');
  assert.equal(e1DayFor(Z('2026-12-04T09:00:00Z')), '2026-12-05', 'пт → сб (шаббат писем снят)');
  assert.equal(e1DayFor(Z('2026-12-04T09:00:00Z'), { shabbat: true }), '2026-12-06');
  assert.equal(loadConfig({}).MC.spot.chainShabbat, false); assert.equal(loadConfig({ MC_SPOT_CHAIN_SHABBAT: 'on' }).MC.spot.chainShabbat, true);
});

test('config: MC_SPOT off; A1i 60 мин, ссылка по умолчанию — рилс студии; подарок 24 ч; A4 дедлайн − 75 / − 30', () => {
  const c = loadConfig({}).MC.spot;
  assert.equal(c.mode, 'off');
  assert.deepEqual([c.introMin, c.introUrl, c.giftHours, c.a3Hours, c.a3MinHours, c.a3FriMin, c.a4BeforeDeadlineMin, c.a4DeadlineMarginMin, c.a4EndMarginMin, c.gapHours, c.msgGapHours, c.hours, c.visitHours, c.recoverMin],
    [60, 'https://www.instagram.com/reel/DdUUeIlAeRx/', 24, 4, 1, 35, 75, 30, 15, 3, 3, '10:00-20:00', '09:00-22:00', 90]);
  assert.equal(loadConfig({ MC_SPOT_INTRO_URL: '' }).MC.spot.introUrl, '', 'явно пустая — A1i выключен');
  assert.equal(c.a1nMin, undefined, 'A1n/A2n удалены');
});

// ---------- воронка ----------
async function visitAt(s, scanZ, clickZ, regZ, o = {}) {
  s.now.set(scanZ); s.service.handleSpotScan(m());
  s.now.set(clickZ); s.service.handleSpotClick(m());
  s.now.set(regZ);
  return s.service.handleSpotRegistered(reg({ regAt: regZ, ...o }));
}
const DEADLINE_RE = /עד (מחר ב-|היום ב-)?\d\d:\d\d/;

test('A1i «знакомство»: скан + 60 мин, всем (и нажавшим, и зарегистрированным), без кнопки — ссылка последней строкой, раз на визит', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:00:00Z', '2026-12-06T09:02:00Z', '2026-12-06T09:05:00Z');
  assert.equal(job(s, 'A1i').send_at, '2026-12-06T10:00:00.000Z'); assert.equal(job(s, 'A1i').key, `spot:${ID}:2026-12-06:A1i`);
  await at(s, '2026-12-06T10:00:00Z');
  const msg = s.MC.sends()[0].data.content.messages[0];
  assert.equal(msg.text, `תודה שעצרתם בעמדת AVA Spot 🤍 רוצים להכיר אותנו קצת יותר? ככה זה נראה בסטודיו שלנו 👇\n\nThanks for stopping by AVA Spot 🤍 Want to get to know us a little better? Here's what our studio looks like 👇\n${INTRO}`);
  assert.equal(msg.buttons, undefined, 'без кнопки');
  s.now.set('2026-12-06T11:00:00Z'); s.service.handleSpotScan(m()); // второй скан в тот же день — A1i не повторяется
  await at(s, '2026-12-06T12:05:00Z');
  assert.equal(s.MC.texts().filter((x) => x.startsWith('תודה שעצרתם')).length, 1);
  assert.ok(s.store.q.msgHistory.all(`mc:${ID}`, '2026-01-01', 10).some((h) => h.source === 'spot' && /תודה שעצרתם/.test(h.text)), 'в истории как исходящее');
});

test('A1i: пустой MC_SPOT_INTRO_URL — не планируется; только в день визита до 22:00; не считается в паузе 3 ч', async () => {
  const s = setup({ MC_SPOT_INTRO_URL: '' }, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  assert.equal(job(s, 'A1i'), undefined);
  const t = setup({}, '2026-12-06T19:10:00Z'); // вс 21:10 → желаемо 22:10 — после 22:00
  t.service.handleSpotScan(m());
  assert.equal(job(t, 'A1i').status, 'skipped');
  // A1i в 11:00, A3 в 14:00 — 3 ч не нужны
  const u = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(u, '2026-12-06T12:00:00Z', '2026-12-06T12:01:00Z', '2026-12-06T12:05:00Z'); // вс 14:05 → A1i 15:00, A3 18:05
  await at(u, '2026-12-06T13:00:00Z');
  await at(u, '2026-12-06T16:05:00Z');
  assert.equal(job(u, 'A3').status, 'sent', 'A1i не держит A3 паузой 3 ч');
});

test('A1i/B3/A3/A4 уходят и в шаббат (часы остаются)', async () => {
  const s = setup({}, '2026-12-05T08:00:00Z'); // сб 10:00
  await visitAt(s, '2026-12-05T08:00:00Z', '2026-12-05T08:02:00Z', '2026-12-05T08:05:00Z');
  assert.equal(job(s, 'A1i').send_at, '2026-12-05T09:00:00.000Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-05T12:05:00.000Z', 'сб 14:05');
});

test('сценарий: рег вс 12:00 (нажатие 11:55) → A3 вс 16:00 «до завтра 12:00», A4 пн 10:45 «כשעה (עד 12:00)» с кнопкой c=dm-a4', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  const r = await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  assert.equal(r.json.deadline, '2026-12-07T10:00:00.000Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-06T14:00:00.000Z');
  assert.equal(job(s, 'A4').send_at, '2026-12-07T08:45:00.000Z', 'дедлайн − 75 мин = пн 10:45 (граница e1 10:45, окно до 11:10)');
  await at(s, '2026-12-06T14:00:00Z');
  const a3 = s.MC.sends().at(-1).data.content.messages[0];
  assert.equal(a3.text, '\u200FDana, התמונות מעמדת AVA Spot מחכות לכם בגלריה עד 13.12 — שמרו את האהובות 📥\nומתנה: ₪50 לצילום בסטודיו שלנו — ההצעה בתוקף 24 שעות, עד מחר ב-12:00. הקוד כבר בקישור 👇');
  assert.deepEqual(a3.buttons.map((x) => x.caption), ['לגלריה 📥', 'לקבל ₪50 🎁']);
  assert.equal(a3.buttons[1].url, 'https://spot.anivea.com/spot/go/ev-0612/gift?t=tok1&c=dm-a3');
  await at(s, '2026-12-07T08:45:00Z');
  const a4 = s.MC.sends().at(-1).data.content.messages[0];
  assert.equal(a4.text, '\u200FDana, תזכורת קטנה: ה-₪50 שלכם לסטודיו בתוקף עוד כשעה (עד 12:00). אחרי זה ההצעה נעלמת גם מהגלריה 👇');
  assert.deepEqual(a4.buttons, [{ type: 'url', caption: 'לקבל ₪50 🎁', url: 'https://spot.anivea.com/spot/go/ev-0612/gift?t=tok1&c=dm-a4' }]);
});

test('сценарий: рег вс 17:00 → A3 вс 19:59, A4 пн 15:45 (дедлайн 17:00 − 75)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T14:55:00Z', '2026-12-06T14:57:00Z', '2026-12-06T15:00:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-06T17:59:00.000Z');
  assert.equal(job(s, 'A4').send_at, '2026-12-07T13:45:00.000Z');
});

test('сценарий: рег вс 19:30 → A3 пн 12:00 (дедлайн сегодня 19:30 — «до сегодня», без «24 часа»), A4 нет (день A3 = последний день до дедлайна)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T17:25:00Z', '2026-12-06T17:27:00Z', '2026-12-06T17:30:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-07T10:00:00.000Z');
  assert.equal(job(s, 'A4').status, 'skipped');
  await at(s, '2026-12-07T10:00:00Z');
  assert.match(s.MC.texts().at(-1), /ההצעה בתוקף עד היום ב-19:30\./);
  assert.doesNotMatch(s.MC.texts().at(-1), /24 שעות/);
});

test('сценарий: пятница 11:00 → A3 пт 15:00 (шаббата нет), A4 пропуск (сб: граница e1 10:45 > окно 10:12); с MC_SPOT_CHAIN_SHABBAT=on — A4 сб 10:00', async () => {
  const s = setup({}, '2026-12-04T08:00:00Z');
  await visitAt(s, '2026-12-04T08:55:00Z', '2026-12-04T08:57:00Z', '2026-12-04T09:00:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-04T13:00:00.000Z');
  assert.equal(job(s, 'A4').status, 'skipped');
  const t = setup({ MC_SPOT_CHAIN_SHABBAT: 'on' }, '2026-12-04T08:00:00Z');
  await visitAt(t, '2026-12-04T08:55:00Z', '2026-12-04T08:57:00Z', '2026-12-04T09:00:00Z');
  assert.equal(job(t, 'A4').send_at, '2026-12-05T08:00:00.000Z', 'e1 письма в вс → сб без границы: самое близкое к 09:45 — 10:00');
});

test('A3: claimed → без строки и кнопки подарка, A4 → вариант A4g (сертификат); EN/RU тексты; без giftUrl — запасная ссылка', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { lang: 'en', name: 'x@y.com' });
  s.S.st[ID] = { claimed: true };
  await at(s, '2026-12-06T14:00:00Z');
  assert.equal(s.MC.texts().at(-1), 'Your AVA Spot photos are in the gallery until Dec 13 — save your favorites 📥');
  assert.deepEqual(s.MC.sends().at(-1).data.content.messages[0].buttons.map((x) => x.caption), ['Gallery 📥']);
  assert.equal(job(s, 'A4').status, 'scheduled');
  await at(s, '2026-12-07T08:45:00Z');
  assert.equal(job(s, 'A4').status, 'sent'); assert.equal(job(s, 'A4').variant, 'a4g:claimed');
  assert.equal(s.MC.texts().at(-1), 'Glad you enjoyed it 🤍 Want to treat someone close too? An AVA photo session gift card arrives by email in a minute 👇');

  const e = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(e, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { lang: 'en', giftUrl: '' });
  await at(e, '2026-12-06T14:00:00Z');
  assert.equal(e.MC.texts().at(-1), 'Dana, your AVA Spot photos are in the gallery until Dec 13 — save your favorites 📥\nAnd a gift: ₪50 toward a session at our studio — valid for 24 hours, until tomorrow 12:00. The code is already in the link 👇');
  assert.equal(e.MC.sends().at(-1).data.content.messages[0].buttons[1].url, 'https://www.anivea.com/account/my-account?promo=SPOT50&utm_source=ava-spot&utm_medium=instagram&utm_campaign=spot-dm-a3');
  await at(e, '2026-12-07T08:45:00Z');
  assert.equal(e.MC.texts().at(-1), "Dana, a quick reminder: your ₪50 for the studio is valid for about 1 more hour (until 12:00). After that the offer disappears from the gallery too 👇");

  const r = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(r, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { lang: 'ru', name: 'Аня Ким' });
  await at(r, '2026-12-06T14:00:00Z');
  assert.equal(r.MC.texts().at(-1), 'Аня, фото со Spot ждут вас в галерее до 13 декабря — сохраните любимые 📥\nИ подарок: ₪50 на съёмку в нашей студии — предложение действует 24 часа, до завтра 12:00. Код уже в ссылке 👇');
  await at(r, '2026-12-07T08:45:00Z');
  assert.equal(r.MC.texts().at(-1), 'Аня, небольшое напоминание: ваши ₪50 на студию действуют ещё около 1 ч (до 12:00). Потом предложение исчезнет и из галереи 👇');
  assert.deepEqual(r.MC.sends().at(-1).data.content.messages[0].buttons.map((x) => x.caption), ['Забрать ₪50 🎁']);
});

test('A4: N часов вниз, < 1 ч — «меньше часа»; giftDeadline из Spot заменяет T_reg + 24 ч', async () => {
  // giftDeadline пн 18:00 → A4 желаемо 16:45, окно до пн 11:10 → ближайшее к желаемому — 11:10 (≥ 10:45) → осталось 6 ч 50 мин → «6»
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { giftDeadline: '2026-12-07T16:00:00Z' });
  assert.equal(job(s, 'A4').send_at, '2026-12-07T09:10:00.000Z');
  await at(s, '2026-12-06T14:00:00Z');
  assert.match(s.MC.texts().at(-1), /עד מחר ב-18:00/);
  await at(s, '2026-12-07T09:10:00Z');
  assert.match(s.MC.texts().at(-1), /בתוקף עוד כ-6 שעות \(עד 18:00\)/);
  // < 1 ч: дедлайн через 40 мин (A4 отправляется вручную в тесте через runJob — проверяем текст)
  const { A4 } = require('../server/mcSpot');
  assert.match(A4.he('', 0, '12:00'), /פחות משעה/); assert.match(A4.en('', 0, '12:00'), /less than an hour/); assert.match(A4.ru('', 0, '12:00'), /меньше часа/);
  assert.match(A4.en('', 3, '12:00'), /about 3 more hours/);
});

test('A4: booked → A4g; отказ от писем → ничего; закрытая галерея → напоминание о дедлайне не уходит', async () => {
  for (const [st, status, re] of [[{ booked: true }, 'sent', null], [{ emailOptOut: true }, 'skipped', /opt-out|unsubscribed/], [{ closesAt: '2026-12-07T08:00:00Z' }, 'skipped', /gallery already closed/]]) {
    const s = setup({}, '2026-12-06T09:00:00Z');
    await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
    await at(s, '2026-12-06T14:00:00Z');
    s.S.st[ID] = st;
    await at(s, '2026-12-07T08:45:00Z');
    assert.equal(job(s, 'A4').status, status, JSON.stringify(st));
    if (re) assert.match(job(s, 'A4').reason, re); else assert.equal(job(s, 'A4').variant, 'a4g:booked');
  }
});

test('emailOptOut в форме → A3 только с галереей, A4 не планируется', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { emailOptOut: true });
  assert.match(job(s, 'A4').reason, /opt-out/);
  await at(s, '2026-12-06T14:00:00Z');
  assert.deepEqual(s.MC.sends().at(-1).data.content.messages[0].buttons.map((x) => x.caption), ['לגלריה 📥']);
  assert.ok(!DEADLINE_RE.test(s.MC.texts().at(-1)));
});

test('A3 после дедлайна (простой) — без строки подарка', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { giftDeadline: '2026-12-06T13:00:00Z' });
  await at(s, '2026-12-06T14:00:00Z');
  assert.ok(!DEADLINE_RE.test(s.MC.texts().at(-1))); assert.equal(job(s, 'A3').variant, 'not_claimed+past_deadline');
});

test('перенос A4 сообщением гостя — те же границы (не в день A3, ≤ дедлайн − 30, ≥ письмо + 45)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T14:00:00Z');
  s.now.set('2026-12-06T17:00:00Z'); await say(s, 'תודה'); // окно до пн 18:30 → A4 = дедлайн − 75 = пн 10:45 (как было)
  assert.equal(job(s, 'A4').send_at, '2026-12-07T08:45:00.000Z');
  s.now.set('2026-12-07T08:00:00Z'); await say(s, 'שאלה'); // пн 10:00
  assert.equal(job(s, 'A4').send_at, '2026-12-07T08:45:00.000Z', 'граница e1 10:45, дедлайн 12:00 — то же');
});

test('перенос A3 (ВАЖНО-1): сейчас нельзя / пауза 3 ч / свежее сообщение / mc-status недоступен — пересчёт через planA3 с тем же дедлайном', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z'); // A3 16:00
  s.now.set('2026-12-06T13:50:00Z'); await say(s, 'היי'); // сообщение за 10 мин до A3 → planA3: ≥ 16:20
  assert.equal(job(s, 'A3').send_at, '2026-12-06T14:20:00.000Z');
  s.S.fail = true;
  await at(s, '2026-12-06T14:20:00Z'); // Spot недоступен → planA3 с minAt +10 мин
  assert.equal(job(s, 'A3').send_at, '2026-12-06T14:30:00.000Z'); assert.equal(job(s, 'A3').status, 'scheduled');
  s.S.fail = false;
  await at(s, '2026-12-06T14:30:00Z');
  assert.equal(job(s, 'A3').status, 'sent');
  assert.match(s.MC.texts().at(-1), /עד מחר ב-12:00/, 'дедлайн тот же');
  // пауза 3 ч: B3 отправлен в 15:00 → A3 в 16:00 переносится на 18:00
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(t, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  t.store.q.jobAdd.run({ key: `follow:${ID}:B3`, mc: ID, step: 'B3', status: 'scheduled', send_at: '2026-12-06T13:00:00.000Z', desired_at: '2026-12-06T13:00:00.000Z', reason: 't', meta: null, now: '2026-12-06T09:00:00.000Z' });
  t.store.q.jobDone.run('sent', null, null, '2026-12-06T13:00:00.000Z', '2026-12-06T13:00:00.000Z', t.store.q.jobGet.get(`follow:${ID}:B3`).id);
  await at(t, '2026-12-06T14:00:00Z');
  assert.equal(job(t, 'A3').send_at, '2026-12-06T16:00:00.000Z'); assert.equal(job(t, 'A3').status, 'scheduled');
  // простой: A3 просрочен на 2,5 ч → planA3
  const u = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(u, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(u, '2026-12-06T16:30:00Z');
  assert.equal(job(u, 'A3').status, 'scheduled'); assert.ok(Date.parse(job(u, 'A3').send_at) >= Z('2026-12-06T16:30:00Z'));
});

test('STOP: отменяет A1i/A3/A4/REC и B3; до первого скана — навсегда; передача Владу отменяет A3/A4', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  s.now.set('2026-12-06T10:30:00Z'); await say(s, 'STOP');
  for (const st of ['A1i', 'A3', 'A4']) assert.equal(job(s, st).status, 'cancelled', st);
  await say(s, 'hello?');
  assert.equal(job(s, 'A4').status, 'cancelled');
  await at(s, '2026-12-06T14:00:00Z');
  assert.equal(s.MC.sends().length, 0);

  const b = setup({}, '2026-12-06T09:00:00Z');
  await say(b, 'הסר');
  await visitAt(b, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  for (const st of ['A1i', 'A3', 'A4', 'REC']) assert.equal(job(b, st), undefined, st);

  const ai = { configured: () => true, async decide() { return { action: 'handoff', reason: 'booking', urgency: 'normal', reply: '' }; } };
  const h = setup({}, '2026-12-06T09:00:00Z', { ai });
  await visitAt(h, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  h.now.set('2026-12-06T11:00:00Z'); await say(h, 'can I move my booking?');
  h.now.set('2026-12-06T11:05:00Z'); await h.service.processAiDue();
  assert.equal(job(h, 'A3').status, 'cancelled'); assert.match(job(h, 'A3').reason, /handoff/);
});

test('ответ гостя на A4 — обычный ИИ (без принудительного черновика и Telegram «slot offer»)', async () => {
  const ai = { configured: () => true, async decide() { return { action: 'reply', reply: 'בשמחה 🙂' }; } };
  const s = setup({ MC_AI: 'auto' }, '2026-12-06T09:00:00Z', { ai });
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T14:00:00Z'); await at(s, '2026-12-07T08:45:00Z');
  const n = s.MC.sends().length;
  s.now.set('2026-12-07T09:00:00Z'); await say(s, 'כן');
  s.now.set('2026-12-07T09:01:00Z'); await s.service.processAiDue();
  assert.equal(s.MC.sends().length, n + 1, 'автоответ ИИ');
  assert.ok(!s.N.tg.some((x) => /slot offer/.test(x)));
});

test('дедупликация: повтор registered того же события — расписание и данные не меняются; другое имя → без имени; A3 один раз', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  const a = await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  s.now.set('2026-12-06T10:20:00Z');
  const b = s.service.handleSpotRegistered(reg({ name: 'Rina', lang: 'en', galleryUrl: 'https://evil.example/g', regAt: '2026-12-06T10:20:00Z', giftDeadline: '2026-12-09T10:00:00Z' }));
  assert.equal(b.json.duplicate, true); assert.equal(b.json.A3.at, a.json.A3.at); assert.equal(b.json.deadline, a.json.deadline);
  const row = s.store.q.spotGet.get(ID);
  assert.equal(row.name, 'Dana Levi'); assert.equal(row.lang, 'he'); assert.equal(row.name_conflict, 1); assert.equal(row.gift_deadline, null, 'дедлайн — от первой регистрации');
  s.now.set('2026-12-06T14:00:00Z');
  await Promise.all([s.service.processSpotDue(), s.service.processSpotDue()]);
  await s.service.processSpotDue();
  assert.equal(s.MC.sends().filter((x) => /התמונות מעמדת/.test(x.data.content.messages[0].text)).length, 1);
  assert.match(s.MC.texts().at(-1), /^התמונות מעמדת AVA Spot/, 'без имени (конфликт имён)');
});

test('mc-status: не зарегистрирован → A3 пропуск окончательно (сообщение не возвращает); окно неизвестно → сообщение возвращает A3', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  s.S.st[ID] = { registered: false };
  await at(s, '2026-12-06T14:00:00Z');
  assert.match(job(s, 'A3').reason, /not registered/);
  s.now.set('2026-12-06T14:30:00Z'); await say(s, 'hi');
  assert.equal(job(s, 'A3').status, 'skipped');
  const t = setup({}, '2026-12-06T10:00:00Z');
  t.service.handleSpotRegistered(reg({ regAt: '2026-12-06T10:00:00Z' }));
  assert.match(job(t, 'A3').reason, /window unknown/);
  t.now.set('2026-12-06T11:00:00Z'); await say(t, 'היי');
  assert.equal(job(t, 'A3').status, 'scheduled'); assert.equal(job(t, 'A3').send_at, '2026-12-06T14:00:00.000Z');
});

test('MC_SPOT=off: скан пишется (подавление /mc/follow), сообщения не ставятся; dry: всё считается, ничего не уходит', async () => {
  const s = setup({ MC_SPOT: 'off' }, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  assert.ok(s.store.q.spotGet.get(ID).scan_at); assert.equal(job(s, 'A1i'), undefined);
  assert.equal(s.service.handleSpotRegistered(reg()).json.skipped, 'MC_SPOT=off');
  assert.deepEqual(s.service.handleMcFollow(m()), { welcome: '', skip: true });
  const d = setup({ MC_SPOT: 'dry' }, '2026-12-06T09:00:00Z');
  await visitAt(d, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(d, '2026-12-06T10:54:00Z'); await at(d, '2026-12-06T14:00:00Z'); await at(d, '2026-12-07T08:45:00Z');
  assert.equal(d.MC.calls.length, 0);
  assert.deepEqual(['A1i', 'A3', 'A4'].map((x) => job(d, x).status), ['dry', 'dry', 'dry']);
  assert.ok(d.N.tg.some((x) => /\[dry\] Spot A3/.test(x)));
  // в on A4 требует реально отправленного A3
  const o = setup({ MC_SPOT: 'dry' }, '2026-12-06T09:00:00Z');
  await visitAt(o, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(o, '2026-12-06T14:00:00Z');
  o.cfg.MC.spot.mode = 'on';
  await at(o, '2026-12-07T08:45:00Z');
  assert.match(job(o, 'A4').reason, /A3 not sent \(dry\)/);
});

test('маршруты: ключи, 400 на неверный mc, /health mcSpot', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  const app = createApp({ cfg: s.cfg, service: s.service, store: s.store, provider: fakeProvider().api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, headers, b) => fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(b) });
  assert.equal((await post('/mc/spot/scan', {}, { id: ID })).status, 401);
  assert.equal((await post('/mc/spot/scan', { 'X-AVA-Key': 'mc-sec' }, { x: 1 })).status, 400);
  const sc = await post('/mc/spot/scan', { 'X-AVA-Key': 'mc-sec' }, { id: ID });
  assert.equal(sc.status, 200); assert.deepEqual(await sc.json(), {});
  assert.equal((await post('/mc/spot/click', { 'X-AVA-Key': 'mc-sec' }, { id: ID })).status, 200);
  assert.equal((await post('/mc/spot/registered', { 'X-AVA-Key': 'mc-sec' }, reg())).status, 401);
  assert.equal((await post('/mc/spot/registered', { Authorization: 'Bearer int-tok' }, reg({ mc: '12ab' }))).status, 400);
  const ok = await post('/mc/spot/registered', { Authorization: 'Bearer int-tok' }, reg({ regAt: '2026-12-06T09:00:00Z' }));
  const j = await ok.json();
  assert.equal(j.ok, true); assert.equal(j.A3.status, 'scheduled'); assert.equal(j.deadline, '2026-12-07T09:00:00.000Z');
  const h = await (await fetch(`${base}/health`)).json();
  assert.equal(h.version, '0.8.0'); assert.equal(h.mcSpot.mode, 'on'); assert.equal(h.mcSpot.introUrl, true);
  assert.equal(h.mcSpot.last30d.scans, 1); assert.equal(h.mcSpot.last30d.registered, 1); assert.equal(h.mcSpot.last30d.jobs.A1i.scheduled, 1);
  srv.close();
});

test('mc-status клиент: путь, Bearer, разбор (booked, marketing, giftDeadline, emailOptOut), ошибки', async () => {
  const calls = [];
  const api = createSpotApi({ url: 'https://spot.test', token: 'int-tok' }, async (url, o) => {
    calls.push({ url, auth: o.headers.Authorization });
    if (url.includes('mc=1')) return new Response(JSON.stringify({ ok: true, registered: true, eventId: 'e', claimed: null, booked: false, unsub: false, closesAt: 'x', marketing: false, giftDeadline: 'd', emailOptOut: true }), { status: 200 });
    return new Response('{}', { status: 401 });
  });
  const st = await api.status('1');
  assert.deepEqual([st.registered, st.claimed, st.booked, st.marketing, st.giftDeadline, st.emailOptOut], [true, null, false, false, 'd', true]);
  assert.equal(calls[0].url, 'https://spot.test/api/spot/mc-status?mc=1'); assert.equal(calls[0].auth, 'Bearer int-tok');
  await assert.rejects(api.status('2'), /mc-status 401/);
  assert.equal(createSpotApi({ url: '', token: 'x' }).configured(), false);
});

test('REC: через 90 мин после нажатия — восстановление регистрации этого визита из mc-status (с отказом от писем); старая регистрация — нет', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  s.now.set('2026-12-06T09:02:00Z'); s.service.handleSpotClick(m());
  assert.equal(job(s, 'REC').send_at, '2026-12-06T10:32:00.000Z');
  s.S.st[ID] = { registered: true, eventId: 'ev-0612', regAt: '2026-12-06T09:40:00Z', name: 'Dana', lang: 'he', galleryUrl: 'https://spot.anivea.com/spot/g/ev-0612?t=x', closesAt: '2026-12-13T22:00:00Z', emailOptOut: true, giftDeadline: '2026-12-07T09:40:00Z' };
  await at(s, '2026-12-06T10:32:00Z');
  // A1i (тоже на 10:32) сначала спрашивает mc-status и восстанавливает регистрацию — REC уже не нужен (раунд 13)
  assert.ok(['done', 'cancelled'].includes(job(s, 'REC').status));
  const row = s.store.q.spotGet.get(ID);
  assert.equal(row.email_opt_out, 1); assert.equal(row.gift_deadline, '2026-12-07T09:40:00.000Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-06T13:40:00.000Z'); assert.match(job(s, 'A4').reason, /opt-out/);
  const t = setup({}, '2026-12-06T09:00:00Z');
  t.service.handleSpotScan(m());
  t.S.st[ID] = { registered: true, eventId: 'ev-old', regAt: '2026-11-20T10:00:00Z' };
  await at(t, '2026-12-06T10:30:00Z');
  assert.match(job(t, 'REC').reason, /not registered in this visit/); assert.equal(job(t, 'A3'), undefined);
  const u = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(u, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  assert.equal(job(u, 'REC').status, 'cancelled');
});

test('ключи: новый визит в другой день отменяет A3/A4 прошлого события; другое событие — воронка заново; тот же день — A1i один раз', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T14:00:00Z');
  s.now.set('2026-12-07T07:00:00Z'); s.service.handleSpotScan(m()); // пн 09:00 — новый визит
  assert.match(s.store.db.prepare('SELECT * FROM mc_jobs WHERE key=?').get(`spot:${ID}:ev-0612:A4`).reason, /superseded by a new visit/);
  assert.equal(job(s, 'A1i').key, `spot:${ID}:2026-12-07:A1i`);
  s.now.set('2026-12-07T07:30:00Z');
  s.service.handleSpotRegistered(reg({ eventId: 'ev-0712', regAt: '2026-12-07T07:30:00Z', closesAt: '2026-12-14T22:00:00Z' }));
  assert.equal(job(s, 'A3').key, `spot:${ID}:ev-0712:A3`); assert.equal(job(s, 'A3').status, 'scheduled');
});

test('e2 в границах — только при marketing; marketing=false (раунд 13) — A4 не планируется вовсе', async () => {
  // гость пишет так, что A4 желаемо в день e2 (ср 9.12) — с marketing граница 10:45, без — 10:00
  const mk = async (marketing) => {
    const s = setup({}, '2026-12-06T09:00:00Z');
    await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { giftDeadline: '2026-12-09T08:45:00Z', marketing });
    await at(s, '2026-12-06T14:00:00Z');
    s.now.set('2026-12-07T10:00:00Z'); await say(s, 'א');
    s.now.set('2026-12-08T09:00:00Z'); await say(s, 'ב'); // вт 11:00 → окно до ср 10:30 − 15 = 10:15; дедлайн ср 10:45 − 30 = 10:15
    return job(s, 'A4').send_at;
  };
  const withM = await mk(true); const noM = await mk(false);
  assert.equal(withM, '2026-12-08T17:59:00.000Z', 'с e2 (граница ср 10:45 позже окна 10:15) — вт 19:59');
  assert.equal(noM, null, 'marketing=false — без A4');
});

test('d0: A3 всегда ≥ T_reg + 35 мин; пятница — граница 35 мин', async () => {
  for (const [start, regZ] of [['2026-12-04T10:00:00Z', '2026-12-04T17:30:00Z'], ['2026-12-06T09:00:00Z', '2026-12-06T15:00:00Z'], ['2026-12-06T09:00:00Z', '2026-12-06T10:00:00Z']]) {
    const s = setup({}, start);
    await visitAt(s, new Date(Z(regZ) - 6 * M).toISOString(), new Date(Z(regZ) - 5 * M).toISOString(), regZ);
    assert.ok(Date.parse(job(s, 'A3').send_at) - Z(regZ) >= 35 * M, `${regZ}: ${job(s, 'A3').send_at}`);
  }
  const f = setup({}, '2026-12-04T17:00:00Z');
  await visitAt(f, '2026-12-04T16:30:00Z', '2026-12-04T16:31:00Z', '2026-12-04T17:22:00Z'); // пт 19:22 → граница 19:57 (визит + 1 ч = 19:31) → 19:59
  assert.equal(job(f, 'A3').send_at, '2026-12-04T17:59:00.000Z');
});

test('после закрытия галереи сообщение гостя не перепланирует A3/A4', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { closesAt: '2026-12-06T12:00:00Z' });
  s.S.st[ID] = { closesAt: '2026-12-06T12:00:00Z' };
  await at(s, '2026-12-06T14:00:00Z');
  assert.match(job(s, 'A3').reason, /gallery already closed/);
  const before = job(s, 'A4').updated_at;
  s.now.set('2026-12-06T15:00:00Z'); await say(s, 'hi');
  assert.equal(job(s, 'A4').updated_at, before);
});


test('раунд 8: гость Spot — без приветствия B1; сторис начисляет Spot (POST /api/spot/mc-story), почту не спрашиваем', async () => {
  const mk = () => { const s = setup({ MC_COINS: 'on' }, '2026-12-06T09:00:00Z'); s.service.handleSpotScan(m({ first_name: 'Аня' })); return s; };
  const s = mk();
  assert.deepEqual(s.service.handleMcFollow(m({ first_name: 'Аня' })), { welcome: '', skip: true });
  // начислено Spot → storyAwarded на языке из ответа Spot
  s.S.story = { ok: true, awarded: true, amount: 5, lang: 'en', name: 'Anya' };
  await s.service.handleMcStory(m({ first_name: 'Аня' }));
  assert.deepEqual(s.S.storyCalls, [ID]);
  assert.equal(s.MC.texts().at(-1), "Thank you for mentioning AVA in your story! We've added 5 AVA Coins 🤍\nAVA");
  assert.equal(s.W.calls.length, 0, 'ava-whatsapp сам Wix не трогает');
  // Р11-4: вторая сторис за 30 дней — Spot не вызываем, спасибо + Telegram refused (30 days)
  s.now.add(2 * 24 * H);
  await s.service.handleMcStory(m({ first_name: 'Аня' }));
  assert.deepEqual(s.S.storyCalls, [ID]);
  assert.equal(s.MC.texts().at(-1), 'Спасибо, что отметили AVA в сторис! 🤍\nAVA');
  assert.ok(s.N.tg.some((x) => /refused \(30 days\)/.test(x)));
  // через 8 дней (скан не «свежий») — обычная ветка тоже видит лимит; через 31 день — вопрос о почте
  s.now.add(6 * 24 * H);
  await s.service.handleMcStory(m({ first_name: 'Аня' }));
  assert.equal(s.MC.texts().at(-1), 'Спасибо, что отметили AVA в сторис! 🤍\nAVA');
  s.now.add(23 * 24 * H);
  await s.service.handleMcStory(m({ first_name: 'Аня' }));
  assert.match(s.MC.texts().at(-1), /На какую почту их добавить\?/);
  // не начислено (лимит у Spot по почте) → спасибо
  const n = mk(); n.S.story = { ok: true, awarded: false, amount: 0, lang: 'ru', reason: 'limit' };
  await n.service.handleMcStory(m({ first_name: 'Аня' }));
  assert.equal(n.MC.texts().at(-1), 'Спасибо, что отметили AVA в сторис! 🤍\nAVA');
  // Spot недоступен → спасибо + Telegram «award manually»
  const f = mk(); f.S.storyFail = true;
  await f.service.handleMcStory(m({ first_name: 'Аня' }));
  assert.equal(f.MC.texts().at(-1), 'Спасибо, что отметили AVA в сторис! 🤍\nAVA');
  assert.ok(f.N.tg.some((x) => /Spot story coins NOT awarded — award manually/.test(x)));
  for (const x of [n, f]) assert.ok(!x.MC.texts().some((t) => /почту|מייל|email address/i.test(t)), 'почту гостя Spot не спрашиваем');
});

test('раунд 8: mc-story клиент — POST, Bearer, тело {mc}, разбор ответа, ошибка', async () => {
  const calls = [];
  const api = createSpotApi({ url: 'https://spot.test', token: 'int-tok' }, async (url, o) => {
    calls.push({ url, method: o.method, auth: o.headers.Authorization, body: JSON.parse(o.body) });
    if (JSON.parse(o.body).mc === '1') return new Response(JSON.stringify({ ok: true, awarded: true, amount: 5, lang: 'he', name: 'Dana' }), { status: 200 });
    return new Response(JSON.stringify({ ok: false, reason: 'guest not found' }), { status: 404 });
  });
  assert.deepEqual(await api.story('1'), { ok: true, awarded: true, amount: 5, lang: 'he', name: 'Dana', reason: null });
  assert.deepEqual(calls[0], { url: 'https://spot.test/api/spot/mc-story', method: 'POST', auth: 'Bearer int-tok', body: { mc: '1' } });
  assert.equal((await api.story('2')).notFound, true, 'not_found — обычная ветка сторис');
});

// ---------- раунд 9: A4g «сертификат» ----------
test('A4g: тексты HE/EN/RU дословно, кнопка → offerUrl + c=dm-a4g; без offerUrl — /gift с UTM', async () => {
  const run = async (lang, o, st) => {
    const s = setup({}, '2026-12-06T09:00:00Z');
    await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { lang, ...o });
    await at(s, '2026-12-06T14:00:00Z');
    s.S.st[ID] = st;
    await at(s, '2026-12-07T08:45:00Z');
    return s.MC.sends().at(-1).data.content.messages[0];
  };
  const he = await run('he', { offerUrl: 'https://spot.anivea.com/spot/go/ev-0612/offer?t=tok1' }, { claimed: true });
  assert.equal(he.text, '‏Dana, שמחים שנהניתם 🤍 רוצים לפנק גם מישהו קרוב? שובר מתנה לצילום באווא מגיע למייל תוך דקה 👇');
  assert.deepEqual(he.buttons, [{ type: 'url', caption: 'לשובר מתנה 🎁', url: 'https://spot.anivea.com/spot/go/ev-0612/offer?t=tok1&c=dm-a4g' }]);
  const en = await run('en', {}, { booked: true, offerUrl: 'https://spot.anivea.com/spot/go/ev-0612/offer?t=tok9' });
  assert.equal(en.text, 'Dana, glad you enjoyed it 🤍 Want to treat someone close too? An AVA photo session gift card arrives by email in a minute 👇');
  assert.deepEqual(en.buttons.map((b) => [b.caption, b.url]), [['Gift card 🎁', 'https://spot.anivea.com/spot/go/ev-0612/offer?t=tok9&c=dm-a4g']], 'offerUrl из mc-status');
  const ru = await run('ru', { name: 'Аня' }, { claimed: true });
  assert.equal(ru.text, 'Аня, рады, что вам понравилось 🤍 Хотите порадовать кого-то близкого? Сертификат на съёмку в AVA придёт на почту за минуту 👇');
  assert.deepEqual(ru.buttons.map((b) => [b.caption, b.url]), [['Сертификат 🎁', 'https://www.anivea.com/gift?utm_source=instagram&utm_medium=instagram&utm_campaign=spot-dm&utm_content=dm-a4g']]);
});

test('A4g: напоминание о дедлайне не помещается → слот по правилам A4g (windowEnd − 45); при отправке claimed → A4g, не claimed после дедлайна → пропуск', async () => {
  const mk = async () => {
    const s = setup({}, '2026-12-06T09:00:00Z');
    await visitAt(s, '2026-12-06T17:25:00Z', '2026-12-06T17:27:00Z', '2026-12-06T17:30:00Z'); // вс 19:30 → A3 пн 12:00, дедлайн пн 19:30
    assert.equal(job(s, 'A4').status, 'skipped', 'до сообщения гостя окно кончается в пн');
    await at(s, '2026-12-07T10:00:00Z');
    s.now.set('2026-12-07T13:00:00Z'); await say(s, 'תודה'); // пн 15:00 → окно до вт 14:30
    assert.equal(job(s, 'A4').status, 'scheduled'); assert.equal(job(s, 'A4').send_at, '2026-12-08T11:45:00.000Z', 'вт 13:45 = windowEnd − 45');
    assert.match(job(s, 'A4').reason, /A4g slot/);
    return s;
  };
  const c = await mk(); c.S.st[ID] = { claimed: true };
  await at(c, '2026-12-08T11:45:00Z');
  assert.equal(job(c, 'A4').status, 'sent'); assert.equal(job(c, 'A4').variant, 'a4g:claimed');
  const n = await mk();
  await at(n, '2026-12-08T11:45:00Z');
  assert.equal(job(n, 'A4').status, 'skipped'); assert.match(job(n, 'A4').reason, /deadline passed/);
});

test('A4: не claimed и до дедлайна — напоминание о дедлайне (как раньше); emailOptOut в форме — A4 не планируется', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T14:00:00Z'); await at(s, '2026-12-07T08:45:00Z');
  assert.equal(job(s, 'A4').variant, 'not_claimed'); assert.match(s.MC.texts().at(-1), /תזכורת קטנה/);
  const o = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(o, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { emailOptOut: true });
  assert.match(job(o, 'A4').reason, /opt-out/);
});

// ---------- раунд 10 ----------
test('Р10-1: A1i ↔ A3 ≥ 30 мин — A1i не шлётся, если A3 ближе 30 мин или уже ушёл; A3 через < 30 мин после A1i — пересчёт planA3', async () => {
  const s = setup({ MC_SPOT_INTRO_MIN: '240' }, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:58:00Z', '2026-12-06T09:59:00Z', '2026-12-06T10:05:00Z'); // A1i 13:58Z, A3 14:05Z
  await at(s, '2026-12-06T13:58:00Z');
  assert.equal(job(s, 'A1i').status, 'skipped'); assert.match(job(s, 'A1i').reason, /A3 within 30 min/);
  const t = setup({ MC_SPOT_INTRO_MIN: '250' }, '2026-12-06T09:00:00Z');
  await visitAt(t, '2026-12-06T09:58:00Z', '2026-12-06T09:59:00Z', '2026-12-06T10:05:00Z'); // A3 14:05Z, A1i 14:08Z
  await at(t, '2026-12-06T14:05:00Z'); await at(t, '2026-12-06T14:08:00Z');
  assert.equal(job(t, 'A3').status, 'sent'); assert.match(job(t, 'A1i').reason, /A3 already sent/);
  // A1i ушёл в 13:58, A3 оказался на 14:10 → planA3: не раньше 14:28
  const u = setup({ MC_SPOT_INTRO_MIN: '240' }, '2026-12-06T09:00:00Z');
  await visitAt(u, '2026-12-06T09:58:00Z', '2026-12-06T09:59:00Z', '2026-12-06T10:45:00Z'); // A3 14:45Z
  await at(u, '2026-12-06T13:58:00Z');
  assert.equal(job(u, 'A1i').status, 'sent');
  u.store.q.jobPlan.run('scheduled', '2026-12-06T14:10:00.000Z', '2026-12-06T14:10:00.000Z', 'test', null, '2026-12-06T13:59:00.000Z', job(u, 'A3').id);
  await at(u, '2026-12-06T14:10:00Z');
  assert.equal(job(u, 'A3').status, 'scheduled'); assert.ok(Date.parse(job(u, 'A3').send_at) >= Z('2026-12-06T14:28:00Z'), job(u, 'A3').send_at);
});

test('Р10-2: A1i ↔ d0 ≥ 30 мин (перенос на d0 + 30); A1i не при handoff и не сразу после сообщения гостя', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T10:00:00Z', '2026-12-06T10:01:00Z', '2026-12-06T10:50:00Z'); // A1i 11:00, d0 10:55
  assert.equal(job(s, 'A1i').send_at, '2026-12-06T11:25:00.000Z'); assert.match(job(s, 'A1i').reason, /after d0/);
  const t = setup({}, '2026-12-06T19:00:00Z');
  await visitAt(t, '2026-12-06T19:30:00Z', '2026-12-06T19:31:00Z', '2026-12-06T20:25:00Z'); // вс 21:30 → A1i 22:30? нет: 22:00 — пропуск уже при скане
  assert.equal(job(t, 'A1i').status, 'skipped');
  const u = setup({}, '2026-12-06T09:00:00Z');
  u.service.handleSpotScan(m());
  u.now.set('2026-12-06T09:50:00Z'); await say(u, 'היי'); // гость написал за 10 мин до A1i
  await at(u, '2026-12-06T10:00:00Z');
  assert.equal(job(u, 'A1i').status, 'scheduled'); assert.equal(job(u, 'A1i').send_at, '2026-12-06T10:20:00.000Z');
  const ai = { configured: () => true, async decide() { return { action: 'handoff', reason: 'x', urgency: 'normal', reply: '' }; } };
  const h = setup({}, '2026-12-06T09:00:00Z', { ai });
  h.service.handleSpotScan(m());
  h.now.set('2026-12-06T09:10:00Z'); await say(h, 'can I talk to a person?');
  h.now.set('2026-12-06T09:11:00Z'); await h.service.processAiDue();
  await at(h, '2026-12-06T10:00:00Z');
  assert.equal(job(h, 'A1i').status, 'cancelled');
});

test('Р10-4: сторис гостя Spot при MC_COINS=off или MC_SPOT=dry — Spot не вызываем, спасибо + Telegram ⏸', async () => {
  for (const env of [{ MC_COINS: 'off' }, { MC_COINS: 'on', MC_SPOT: 'dry' }]) {
    const s = setup(env, '2026-12-06T09:00:00Z');
    s.service.handleSpotScan(m({ first_name: 'Аня' }));
    s.MC.calls.length = 0;
    await s.service.handleMcStory(m({ first_name: 'Аня' }));
    assert.deepEqual(s.S.storyCalls, [], JSON.stringify(env));
    assert.ok(s.N.tg.some((x) => /Story coins NOT awarded<\/b> \(Spot guest, MC_(COINS=off|SPOT=dry)\)/.test(x)));
  }
});

test('Р10-5: A4 не раньше сообщения гостя + 30 мин — при планировании и перед отправкой', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T14:00:00Z');
  s.now.set('2026-12-07T08:30:00Z'); await say(s, 'שאלה'); // пн 10:30 → A4 ≥ 11:00
  assert.equal(job(s, 'A4').send_at, '2026-12-07T09:00:00.000Z');
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(t, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(t, '2026-12-06T14:00:00Z');
  t.store.q.msgAdd.run(`mc:${ID}`, '2026-12-07T08:30:00.000Z', 'in', null, 'x'); // сообщение без перепланирования
  await at(t, '2026-12-07T08:45:00Z');
  assert.equal(job(t, 'A4').status, 'scheduled'); assert.equal(job(t, 'A4').send_at, '2026-12-07T09:00:00.000Z');
});

test('Р10-6: подавленное приветствие гостя Spot запоминается — повторная подписка через 8 дней тоже без B1', () => {
  const s = setup({ MC_COINS: 'on' }, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  assert.deepEqual(s.service.handleMcFollow(m()), { welcome: '', skip: true });
  s.now.add(8 * 24 * H);
  assert.deepEqual(s.service.handleMcFollow(m()), { welcome: '', skip: true });
});

test('Р10-7: Spot не нашёл гостя (not_found) → обычная ветка сторис (спросить почту)', async () => {
  const s = setup({ MC_COINS: 'on' }, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m({ first_name: 'Аня' }));
  s.S.story = { ok: false, notFound: true, awarded: false, reason: 'not_found' };
  await s.service.handleMcStory(m({ first_name: 'Аня' }));
  assert.match(s.MC.texts().at(-1), /На какую почту их добавить\?/);
});

// ---------- раунд 11 ----------
async function at2(s, isoT) { s.now.set(isoT); await s.service.processSpotDue(); }
test('Р11-1: A3 «день e1, последняя попытка» уходит в e1 + 60 мин (проверка при отправке — те же границы)', async () => {
  // скан вс 11:45 (без нажатия), рег 19:30 → окно до пн 11:15 → A3 пн 11:00
  const a = setup({}, '2026-12-06T09:00:00Z');
  a.now.set('2026-12-06T09:45:00Z'); a.service.handleSpotScan(m());
  a.now.set('2026-12-06T17:30:00Z'); a.service.handleSpotRegistered(reg({ regAt: '2026-12-06T17:30:00Z' }));
  assert.equal(job(a, 'A3').send_at, '2026-12-07T09:00:00.000Z'); assert.equal(job(a, 'A3').reason, 'e1 day (last attempt)');
  await at2(a, '2026-12-07T09:00:00Z');
  assert.equal(job(a, 'A3').status, 'sent');
  // скан 12:10, рег 19:15 → A3 пн 11:00
  const b = setup({}, '2026-12-06T09:00:00Z');
  b.now.set('2026-12-06T10:10:00Z'); b.service.handleSpotScan(m());
  b.now.set('2026-12-06T17:15:00Z'); b.service.handleSpotRegistered(reg({ regAt: '2026-12-06T17:15:00Z' }));
  await at2(b, '2026-12-07T09:00:00Z');
  assert.equal(job(b, 'A3').status, 'sent');
});

test('Р11-1: простой 15:00–20:30 и mc-status недоступен 12:10–22:10 — A3 всё равно уходит (пн 11:00)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z'); // A3 вс 16:00
  await at2(s, '2026-12-06T18:30:00Z'); // сервис не работал до 20:30 → planA3: пн 11:00 (окно до 11:25)
  assert.equal(job(s, 'A3').send_at, '2026-12-07T09:00:00.000Z');
  await at2(s, '2026-12-07T09:00:00Z');
  assert.equal(job(s, 'A3').status, 'sent');
  const u = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(u, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  u.S.fail = true;
  let guard = 0;
  while (job(u, 'A3').status === 'scheduled' && Date.parse(job(u, 'A3').send_at) < Z('2026-12-06T20:10:00Z') && guard++ < 100) await at2(u, job(u, 'A3').send_at);
  assert.equal(job(u, 'A3').send_at, '2026-12-07T09:00:00.000Z', 'повторы до 20:00, затем пн 11:00');
  u.S.fail = false;
  await at2(u, '2026-12-07T09:00:00Z');
  assert.equal(job(u, 'A3').status, 'sent');
});

test('Р11-2: giftDeadline: null (обычный QR) — A3 «небольшой подарок» без 24 ч; A4 только A4g; поля нет — 24 ч', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  const r = await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { giftDeadline: null });
  assert.equal(r.json.deadline, null);
  await at2(s, '2026-12-06T14:00:00Z');
  assert.equal(s.MC.texts().at(-1), '‏Dana, התמונות מעמדת AVA Spot מחכות לכם בגלריה עד 13.12 — שמרו את האהובות 📥\nומתנה קטנה: ₪50 לצילום בסטודיו שלנו. הקוד כבר בקישור 👇');
  assert.match(job(s, 'A4').reason, /no gift deadline/);
  await at2(s, job(s, 'A4').send_at);
  assert.equal(job(s, 'A4').status, 'skipped'); assert.match(job(s, 'A4').reason, /no gift deadline/);
  const c = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(c, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { giftDeadline: null, lang: 'en' });
  await at2(c, '2026-12-06T14:00:00Z');
  assert.match(c.MC.texts().at(-1), /\nAnd a small gift: ₪50 toward a session at our studio\. The code is already in the link 👇$/);
  c.S.st[ID] = { claimed: true };
  await at2(c, job(c, 'A4').send_at);
  assert.equal(job(c, 'A4').variant, 'a4g:claimed');
  const d = setup({}, '2026-12-06T09:00:00Z');
  const rd = await visitAt(d, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z'); // поля нет
  assert.equal(rd.json.deadline, '2026-12-07T10:00:00.000Z');
  const { createSpotApi: mk } = require('../server/mcSpot');
  const api = mk({ url: 'https://x', token: 't' }, async () => new Response(JSON.stringify({ ok: true, registered: true, giftDeadline: null }), { status: 200 }));
  assert.strictEqual((await api.status('1')).giftDeadline, null);
  const api2 = mk({ url: 'https://x', token: 't' }, async () => new Response(JSON.stringify({ ok: true, registered: true }), { status: 200 }));
  assert.strictEqual((await api2.status('1')).giftDeadline, undefined);
});

test('Р11-3: A1i при повторном визите — не раньше письма цепочки прошлой регистрации + 45 мин', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z'); // событие вс → e2 ср 10:00
  s.now.set('2026-12-09T07:00:00Z'); s.service.handleSpotScan(m()); // ср 09:00 → A1i желаемо 10:00 → граница e2 10:45
  assert.equal(job(s, 'A1i').send_at, '2026-12-09T08:45:00.000Z');
});

test('Р11-5: MC_COINS=off — сторис: спасибо без вопроса о почте, Telegram ⏸', async () => {
  const s = setup({ MC_COINS: 'off' }, '2026-12-06T09:00:00Z');
  await s.service.handleMcStory(m({ first_name: 'Аня' }));
  assert.equal(s.MC.texts().at(-1), 'Спасибо, что отметили AVA в сторис! 🤍\nAVA');
  assert.ok(s.N.tg.some((x) => /NOT awarded<\/b> \(MC_COINS=off\)/.test(x)));
});

// ---------- раунд 12 ----------
test('Р12-1: повторный визит — границы писем обеих цепочек: событие вс (e3 пт 13:37), рег пт 10:00 → A3 не раньше 14:22', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T11:30:00Z', '2026-12-06T11:32:00Z', '2026-12-06T11:37:00Z', { eventId: '2026-12-06-cafe', closesAt: '2026-12-13T11:37:00Z' });
  await visitAt(s, '2026-12-11T07:50:00Z', '2026-12-11T07:55:00Z', '2026-12-11T08:00:00Z', { eventId: '2026-12-11-cafe', closesAt: '2026-12-18T22:00:00Z' });
  const row = s.store.q.spotGet.get(ID);
  assert.equal(row.prev_event_id, '2026-12-06-cafe'); assert.equal(row.prev_reg_at, '2026-12-06T11:37:00.000Z');
  assert.equal(job(s, 'A3').key, `spot:${ID}:2026-12-11-cafe:A3`);
  assert.equal(job(s, 'A3').send_at, '2026-12-11T12:22:00.000Z', 'e3 прошлого события пт 13:37 + 45 мин = 14:22');
});

test('Р12-2: нажал без регистрации — A1i не раньше REC (нажатие + 90); регистрация возвращает A1i (скан + 60, правило d0)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  s.now.set('2026-12-06T09:10:00Z'); s.service.handleSpotClick(m());
  assert.equal(job(s, 'A1i').send_at, '2026-12-06T10:40:00.000Z', 'нажатие + 90 мин');
  await at(s, '2026-12-06T10:00:00Z');
  assert.equal(s.MC.sends().length, 0, 'в скан + 60 не ушло');
  const t = setup({}, '2026-12-06T09:00:00Z');
  t.service.handleSpotScan(m());
  t.now.set('2026-12-06T09:10:00Z'); t.service.handleSpotClick(m());
  t.now.set('2026-12-06T09:20:00Z'); t.service.handleSpotRegistered(reg({ regAt: '2026-12-06T09:20:00Z' })); // d0 9:25
  assert.equal(job(t, 'A1i').send_at, '2026-12-06T10:00:00.000Z', 'скан + 60 (d0 далеко)');
  const u = setup({}, '2026-12-06T09:00:00Z');
  u.service.handleSpotScan(m());
  u.now.set('2026-12-06T09:10:00Z'); u.service.handleSpotClick(m());
  u.now.set('2026-12-06T09:50:00Z'); u.service.handleSpotRegistered(reg({ regAt: '2026-12-06T09:50:00Z' })); // d0 9:55 рядом со скан+60 → d0 + 30
  assert.equal(job(u, 'A1i').send_at, '2026-12-06T10:25:00.000Z');
  const v = setup({}, '2026-12-06T19:00:00Z'); // вс 21:00 нажал → REC 22:30 — после 22:00 → пропуск
  v.service.handleSpotScan(m());
  v.now.set('2026-12-06T19:05:00Z'); v.service.handleSpotClick(m());
  assert.equal(job(v, 'A1i').status, 'skipped');
});

test('Р12-3: A3 не раньше скана/нажатия этого визита + 1 ч (гость обычного QR пришёл из директа со старой регистрацией)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  // регистрация пришла через REC-восстановление с regAt ранее (обычный QR утром), скан из директа в 15:30
  s.now.set('2026-12-06T13:30:00Z'); s.service.handleSpotScan(m());
  s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T13:25:00Z' })); // регистрация за 5 мин до скана
  assert.ok(Date.parse(job(s, 'A3').send_at) >= Z('2026-12-06T14:30:00Z'));
  const t = setup({}, '2026-12-06T09:00:00Z');
  t.now.set('2026-12-06T12:30:00Z'); t.service.handleSpotScan(m()); // вс 14:30
  t.service.handleSpotRegistered(reg({ regAt: '2026-12-06T09:00:00Z' })); // старая регистрация 11:00 → desired 15:00 = у стойки
  assert.equal(job(t, 'A3').send_at, '2026-12-06T13:30:00.000Z', 'скан 14:30 + 1 ч = 15:30');
});

test('Р12-4: REC при недоступном mc-status — повтор через 10 мин, пока открыто окно', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  s.S.fail = true;
  await at(s, '2026-12-06T10:30:00Z');
  assert.equal(job(s, 'REC').status, 'scheduled'); assert.equal(job(s, 'REC').send_at, '2026-12-06T10:40:00.000Z');
  s.S.fail = false;
  s.S.st[ID] = { registered: true, eventId: 'ev-0612', regAt: '2026-12-06T09:30:00Z', name: 'Dana', lang: 'he', closesAt: '2026-12-13T22:00:00Z' };
  await at(s, '2026-12-06T10:40:00Z');
  assert.equal(job(s, 'REC').status, 'done'); assert.equal(job(s, 'A3').status, 'scheduled');
});

// ---------- раунд 13 ----------
test('Р13-1: скан 12:00 → рег 12:02 → повторные сканы 15:30 и 15:50 → A3 ≥ последний скан + 1 ч (план и проверка при отправке)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.now.set('2026-12-06T10:00:00Z'); s.service.handleSpotScan(m()); // вс 12:00
  s.now.set('2026-12-06T10:02:00Z'); s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T10:02:00Z' }));
  assert.equal(job(s, 'A3').send_at, '2026-12-06T14:02:00.000Z', 'A3 = рег + 4 ч = 16:02');
  s.now.set('2026-12-06T13:30:00Z'); s.service.handleSpotScan(m()); // 15:30
  assert.ok(Date.parse(job(s, 'A3').send_at) >= Z('2026-12-06T14:30:00Z'));
  s.now.set('2026-12-06T13:50:00Z'); s.service.handleSpotScan(m()); // 15:50
  assert.ok(Date.parse(job(s, 'A3').send_at) >= Z('2026-12-06T14:50:00Z'), 'A3 ≥ 16:50');
  assert.equal(job(s, 'A1i').key, `spot:${ID}:2026-12-06:A1i`, 'A1i — один на визит');
  // проверка при отправке: задание оказалось раньше (старая сборка / гонка) → replanA3, ничего не уходит
  s.store.db.prepare("UPDATE mc_jobs SET send_at='2026-12-06T14:02:00.000Z' WHERE id=?").run(job(s, 'A3').id);
  await at(s, '2026-12-06T14:02:00Z');
  assert.equal(job(s, 'A3').status, 'scheduled'); assert.ok(Date.parse(job(s, 'A3').send_at) >= Z('2026-12-06T14:50:00Z'));
  assert.equal(s.MC.texts().filter((x) => /התמונות מעמדת/.test(x)).length, 0);
  await at(s, job(s, 'A3').send_at);
  assert.equal(job(s, 'A3').status, 'sent');
});

test('Р13-1: пара — вторая почта 15:40 (повтор события) → A3 ≥ 16:17, данные первой регистрации; A1i ≥ последний d0 + 30', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.now.set('2026-12-06T10:00:00Z'); s.service.handleSpotScan(m());
  s.now.set('2026-12-06T10:02:00Z'); s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T10:02:00Z' }));
  await at(s, '2026-12-06T11:00:00Z'); // A1i ушёл в 13:00
  s.now.set('2026-12-06T13:40:00Z');
  const r = s.service.handleSpotRegistered(reg({ name: 'Rina', lang: 'en', regAt: '2026-12-06T13:40:00Z' }));
  assert.equal(r.json.duplicate, true);
  const row = s.store.q.spotGet.get(ID);
  assert.equal(row.name, 'Dana Levi'); assert.equal(row.lang, 'he'); assert.equal(row.reg_at, '2026-12-06T10:02:00.000Z');
  assert.equal(row.last_reg_at, '2026-12-06T13:40:00.000Z');
  assert.ok(Date.parse(job(s, 'A3').send_at) >= Z('2026-12-06T14:17:00Z'), `A3 ${job(s, 'A3').send_at} ≥ 16:17`);
  // повтор Spot-уведомления с более ранним regAt не сдвигает «последнюю» назад
  s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T10:02:00Z' }));
  assert.equal(s.store.q.spotGet.get(ID).last_reg_at, '2026-12-06T13:40:00.000Z');
  // A1i ещё не ушёл: вторая почта в 12:40 → d0 12:45, A1i 13:00 ближе 30 мин → 13:15
  const t = setup({}, '2026-12-06T09:00:00Z');
  t.now.set('2026-12-06T10:00:00Z'); t.service.handleSpotScan(m());
  t.now.set('2026-12-06T10:02:00Z'); t.service.handleSpotRegistered(reg({ regAt: '2026-12-06T10:02:00Z' }));
  assert.equal(job(t, 'A1i').send_at, '2026-12-06T11:00:00.000Z');
  t.now.set('2026-12-06T10:40:00Z'); t.service.handleSpotRegistered(reg({ regAt: '2026-12-06T10:40:00Z' }));
  assert.equal(job(t, 'A1i').send_at, '2026-12-06T11:15:00.000Z');
});

test('Р13-2: скан 20:31, нажатие 20:35 (REC после 22:00) — A1i не пропускается; регистрация 20:50 → A1i уходит в 21:31', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.now.set('2026-12-06T18:31:00Z'); s.service.handleSpotScan(m());
  s.now.set('2026-12-06T18:35:00Z'); s.service.handleSpotClick(m());
  assert.equal(job(s, 'A1i').status, 'scheduled'); assert.equal(job(s, 'A1i').send_at, '2026-12-06T19:31:00.000Z');
  s.now.set('2026-12-06T18:50:00Z'); s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T18:50:00Z' })); // d0 20:55 — 36 мин до A1i
  await at(s, '2026-12-06T19:31:00Z');
  assert.equal(job(s, 'A1i').status, 'sent'); assert.match(s.MC.texts().at(-1), /תודה שעצרתם/);
  // без регистрации: mc-status «не зарегистрирован» → после REC в день визита места нет → пропуск
  const t = setup({}, '2026-12-06T09:00:00Z');
  t.now.set('2026-12-06T18:31:00Z'); t.service.handleSpotScan(m());
  t.now.set('2026-12-06T18:35:00Z'); t.service.handleSpotClick(m());
  await at(t, '2026-12-06T19:31:00Z');
  assert.equal(job(t, 'A1i').status, 'skipped'); assert.match(job(t, 'A1i').reason, /clicked, not registered/);
  assert.ok(t.S.calls.includes(ID), 'перед решением спросили mc-status');
});

test('Р13-3: A1i — регистрации нет: сначала mc-status (REC), восстановление, потом A1i не ближе 30 мин к d0', async () => {
  // нажал 20:35, уведомление о регистрации 20:50 потерялось → A1i 21:31 восстанавливает и уходит
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.now.set('2026-12-06T18:31:00Z'); s.service.handleSpotScan(m());
  s.now.set('2026-12-06T18:35:00Z'); s.service.handleSpotClick(m());
  s.S.st[ID] = { registered: true, eventId: 'ev-0612', regAt: '2026-12-06T18:50:00Z', name: 'Dana', lang: 'he', galleryUrl: 'https://spot.anivea.com/spot/g/ev-0612?t=x', closesAt: '2026-12-13T22:00:00Z' };
  await at(s, '2026-12-06T19:31:00Z');
  assert.equal(job(s, 'A1i').status, 'sent'); assert.equal(job(s, 'A3').status, 'scheduled');
  assert.equal(job(s, 'REC').status, 'cancelled', 'REC уже не нужен');
  // без нажатия: регистрация 09:58 потерялась, A1i 10:00 → mc-status → d0 10:03 рядом → перенос на 10:33
  const t = setup({}, '2026-12-06T07:00:00Z');
  t.service.handleSpotScan(m()); // вс 09:00
  t.S.st[ID] = { registered: true, eventId: 'ev-0612', regAt: '2026-12-06T07:58:00Z', name: 'Dana', lang: 'he', closesAt: '2026-12-13T22:00:00Z' };
  await at(t, '2026-12-06T08:00:00Z');
  assert.equal(job(t, 'A1i').status, 'scheduled'); assert.equal(job(t, 'A1i').send_at, '2026-12-06T08:33:00.000Z');
  assert.equal(t.MC.sends().length, 0);
  await at(t, '2026-12-06T08:33:00Z');
  assert.equal(job(t, 'A1i').status, 'sent');
});

test('Р13-4: README — шаг 7: SPOT_IG_GIFT_DEADLINE=on вместе с MC_SPOT=on, SPOT_CHAIN_SHABBAT=off, ссылка на «Порядок включения»', () => {
  const r = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  const step7 = r.slice(r.indexOf('7. Railway → ava-whatsapp'), r.indexOf('### Настройка ManyChat для бонусов'));
  assert.match(step7, /SPOT_IG_GIFT_DEADLINE=on/); assert.match(step7, /SPOT_CHAIN_SHABBAT=off/); assert.match(step7, /Порядок включения/);
});

test('Р13-5: repliedA4 — входящее в течение 24 ч после отправки A4 считается (раз); до A4 и позже 24 ч — нет', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T14:00:00Z');
  s.now.set('2026-12-06T15:00:00Z'); await say(s, 'תודה');
  assert.equal(s.service.spotCounts().last30d.repliedA4, 0, 'ответ на A3 — не A4');
  await at(s, job(s, 'A4').send_at);
  assert.equal(job(s, 'A4').status, 'sent');
  s.now.set(new Date(Date.parse(job(s, 'A4').sent_at) + 40 * M).toISOString()); await say(s, 'כן');
  s.now.add(5 * M); await say(s, 'עוד');
  assert.equal(s.service.spotCounts().last30d.repliedA4, 1);
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(t, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(t, '2026-12-06T14:00:00Z'); await at(t, job(t, 'A4').send_at);
  t.now.set(new Date(Date.parse(job(t, 'A4').sent_at) + 25 * H).toISOString()); await say(t, 'late');
  assert.equal(t.service.spotCounts().last30d.repliedA4, 0);
});

test('Р13-6: A3 в день дедлайна — «до сегодня HH:MM» без «24 часа» (HE/EN/RU); дедлайн завтра — «24 часа, до завтра»', async () => {
  const exp = { he: 'ההצעה בתוקף עד היום ב-19:30.', en: '— valid until today 19:30.', ru: '— предложение действует до сегодня 19:30.' };
  for (const lang of ['he', 'en', 'ru']) {
    const s = setup({}, '2026-12-06T09:00:00Z');
    await visitAt(s, '2026-12-06T17:25:00Z', '2026-12-06T17:27:00Z', '2026-12-06T17:30:00Z', { lang });
    await at(s, '2026-12-07T10:00:00Z');
    const txt = s.MC.texts().at(-1);
    assert.ok(txt.includes(exp[lang]), `${lang}: ${txt}`);
    assert.doesNotMatch(txt, /24/);
  }
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(t, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { lang: 'en' });
  await at(t, '2026-12-06T14:00:00Z');
  assert.match(t.MC.texts().at(-1), /— valid for 24 hours, until tomorrow 12:00\./);
  const u = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(u, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { lang: 'ru' });
  await at(u, '2026-12-06T14:00:00Z');
  assert.match(u.MC.texts().at(-1), /— предложение действует 24 часа, до завтра 12:00\./);
});

test('Р13-7: marketing=false (без emailOptOut) — A3 только с галереей, A4 не планируется; mc-status marketing=false — без подарка и без A4g', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { marketing: false });
  assert.match(job(s, 'A4').reason, /marketing=false/);
  await at(s, '2026-12-06T14:00:00Z');
  const card = s.MC.sends().at(-1).data.content.messages[0];
  assert.doesNotMatch(card.text, /₪50/); assert.equal(card.buttons.length, 1);
  assert.equal(job(s, 'A3').variant, 'not_claimed+no_marketing');
  assert.match(job(s, 'A4').reason, /marketing=false/, 'после A3 A4 тоже не появился');
  // marketing пришёл false только в mc-status (уведомление старое): A3 без подарка
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(t, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  t.S.st[ID] = { marketing: false };
  await at(t, '2026-12-06T14:00:00Z');
  assert.doesNotMatch(t.MC.texts().at(-1), /₪50/);
  // A4g: гость забрал ₪50, но marketing=false в mc-status к моменту A4 → не уходит
  const u = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(u, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(u, '2026-12-06T14:00:00Z');
  u.S.st[ID] = { claimed: true, marketing: false };
  await at(u, job(u, 'A4').send_at);
  assert.equal(job(u, 'A4').status, 'skipped'); assert.match(job(u, 'A4').reason, /marketing=false/);
  assert.equal(u.MC.texts().filter((x) => /שמחים שנהניתם/.test(x)).length, 0);
});

// ---------- раунд 14 ----------
test('Р14-1: нажатие вт 13:26, рег ср 09:47 — A3 ставится на windowEnd − 5 мин и уходит (не в момент закрытия окна)', async () => {
  const s = setup({}, '2026-12-08T11:00:00Z');
  s.now.set('2026-12-08T11:26:00Z'); s.service.handleSpotClick(m()); // вт 13:26 → окно до ср 12:56
  s.now.set('2026-12-09T07:47:00Z'); s.service.handleSpotRegistered(reg({ regAt: '2026-12-09T07:47:00Z', eventId: 'ev-0912', closesAt: '2026-12-16T22:00:00Z' }));
  assert.equal(job(s, 'A3').send_at, '2026-12-09T10:51:00.000Z', 'ср 12:51 = windowEnd 12:56 − 5');
  await at(s, '2026-12-09T10:51:00Z');
  assert.equal(job(s, 'A3').status, 'sent');
});

test('Р14-2: скан 12:00, нажатие 12:01, рег 12:03, повторное нажатие 15:30 → A3 ≥ 16:30', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T10:00:00Z', '2026-12-06T10:01:00Z', '2026-12-06T10:03:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-06T14:03:00.000Z');
  s.now.set('2026-12-06T13:30:00Z'); s.service.handleSpotClick(m());
  const row = s.store.q.spotGet.get(ID);
  assert.equal(row.click_at, '2026-12-06T10:01:00.000Z'); assert.equal(row.last_click_at, '2026-12-06T13:30:00.000Z');
  assert.ok(Date.parse(job(s, 'A3').send_at) >= Z('2026-12-06T14:30:00Z'), job(s, 'A3').send_at);
  // и при отправке: задание раньше → пересчёт
  s.store.db.prepare("UPDATE mc_jobs SET send_at='2026-12-06T14:03:00.000Z' WHERE id=?").run(job(s, 'A3').id);
  await at(s, '2026-12-06T14:03:00Z');
  assert.equal(job(s, 'A3').status, 'scheduled'); assert.ok(Date.parse(job(s, 'A3').send_at) >= Z('2026-12-06T14:30:00Z'));
});

test('Р14-3: /mc/spot/registered отдаёт lastDmAt (A1i ушёл 16:31, рег 16:40); A1i в ближайшие 30 мин после рег — на d0 + 30', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.now.set('2026-12-06T13:31:00Z'); s.service.handleSpotScan(m()); // 15:31
  await at(s, '2026-12-06T14:31:00Z'); // A1i 16:31
  assert.equal(job(s, 'A1i').status, 'sent');
  s.now.set('2026-12-06T14:40:00Z');
  const r = s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T14:40:00Z' }));
  assert.equal(r.json.lastDmAt, '2026-12-06T14:31:00.000Z');
  const t = setup({}, '2026-12-06T09:00:00Z');
  t.now.set('2026-12-06T10:00:00Z'); t.service.handleSpotScan(m()); // A1i 13:00
  t.now.set('2026-12-06T10:45:00Z');
  const r2 = t.service.handleSpotRegistered(reg({ regAt: '2026-12-06T10:45:00Z' })); // d0 12:50 → A1i 13:00 ближе 30 мин → 13:20
  assert.equal(r2.json.lastDmAt, null);
  assert.equal(job(t, 'A1i').send_at, '2026-12-06T11:20:00.000Z');
});

test('Р14-4 (S5b): пара — первая 21:03, вторая 23:40 → A3 ≥ e1 второй почты + 45 мин', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T18:58:00Z', '2026-12-06T19:00:00Z', '2026-12-06T19:03:00Z'); // вс 21:03
  assert.equal(job(s, 'A3').send_at, '2026-12-07T10:00:00.000Z', 'пн 12:00');
  s.now.set('2026-12-06T21:40:00Z'); s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T21:40:00Z' })); // вс 23:40
  const e1b = e1AtFor(Z('2026-12-06T21:40:00Z'), { tz: 'Asia/Jerusalem', eventDay: null });
  assert.equal(e1b, Z('2026-12-07T09:40:00Z'), 'e1 второй почты — пн 11:40');
  assert.ok(Date.parse(job(s, 'A3').send_at) >= e1b + 45 * M, job(s, 'A3').send_at);
  await at(s, job(s, 'A3').send_at);
  assert.equal(job(s, 'A3').status, 'sent');
});

test('Р14-5: сторис гостя Spot — таймаут Spot: один повтор; второй таймаут — Telegram «CHECK Wix Loyalty first»', async () => {
  const s = setup({ MC_COINS: 'on' }, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  let n = 0;
  s.S.api.story = async () => { n++; if (n === 1) throw new Error('mc-story: таймаут'); return { ok: true, awarded: true, amount: 5, lang: 'he', name: 'Dana' }; };
  await s.service.handleMcStory(m());
  assert.equal(n, 2); assert.ok(s.N.tg.some((x) => /awarded by Spot/.test(x)));
  const t = setup({ MC_COINS: 'on' }, '2026-12-06T09:00:00Z');
  t.service.handleSpotScan(m());
  let k = 0;
  t.S.api.story = async () => { k++; throw new Error('mc-story: таймаут'); };
  await t.service.handleMcStory(m());
  assert.equal(k, 2);
  assert.ok(t.N.tg.some((x) => /award manually — CHECK Wix Loyalty first \(Spot may have awarded\)/.test(x)));
  // не таймаут (502) — без повтора, обычное «award manually»
  const u = setup({ MC_COINS: 'on' }, '2026-12-06T09:00:00Z');
  u.service.handleSpotScan(m());
  let c = 0;
  u.S.api.story = async () => { c++; throw new Error('mc-story 502'); };
  await u.service.handleMcStory(m());
  assert.equal(c, 1); assert.ok(u.N.tg.some((x) => /Spot story coins NOT awarded — award manually/.test(x)));
});
