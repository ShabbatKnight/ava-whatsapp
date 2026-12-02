// Воронка A «гость Spot через Instagram» (A1n, A2n, A3, A4), подавление /mc/follow, B3, правила времени slotFor.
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
  assert.equal(cap20('לגלריה 📸'), 'לגלריה 📸');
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
  S.api = {
    configured: () => true,
    async status(mc) { S.calls.push(mc); if (S.fail) throw new Error('mc-status 502'); const row = S.store && S.store.q.spotGet.get(mc);
      return { registered: Boolean(row && row.reg_at), claimed: false, unsub: false, closesAt: '2026-12-13T22:00:00Z', ...(S.st[mc] || {}) }; },
  };
  return S;
}

function setup(env = {}, start = '2026-12-06T11:00:00Z', extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-spot-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_AI: 'off', MC_AI: 'draft', MC_SECRET: 'mc-sec', MC_API_TOKEN: 'mc-tok', WIX_API_KEY: 'wix-key',
    WA_INTERNAL_TOKEN: 'int-tok', MC_SPOT: 'on', ...env });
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
// последняя запись шага (ключи: spot:<mc>:<день визита>:A1n|A2n, spot:<mc>:<eventId>:A3|A4, follow:<mc>:B3)
const job = (s, step) => s.store.db.prepare('SELECT * FROM mc_jobs WHERE mc=? AND step=? ORDER BY id DESC LIMIT 1').get(ID, step);
async function at(s, isoT) { s.now.set(isoT); await s.service.processSpotDue(); }
async function say(s, text) { const r = s.service.handleMcInbound(m({ text })); if (r && r.done) await r.done; await new Promise((x) => setImmediate(x)); return r; }

test('config: MC_SPOT по умолчанию off, тайминги по умолчанию из спецификации', () => {
  const c = loadConfig({}).MC.spot;
  assert.equal(c.mode, 'off');
  assert.deepEqual([c.a1nMin, c.a2nMin, c.a3Hours, c.a3MinHours, c.a4BeforeEndMin, c.gapHours, c.marginMin, c.hours, c.visitHours, c.e1A3, c.chainBatchMin, c.chainGapMin, c.igDays],
    [15, 30, 4, 1, 45, 3, 30, '10:00-20:00', '09:00-22:00', '12:00', 15, 30, 7]);
  assert.equal(loadConfig({ MC_SPOT: 'dry' }).MC.spot.mode, 'dry');
  assert.equal(loadConfig({ MC_SPOT: 'yes' }).MC.spot.mode, 'off');
  assert.equal(loadConfig({}).MC.coins.b3Hours, 20);
});

test('scan → A1n через 15 мин (карточка с URL-кнопкой на форму Spot с mc); click отменяет A1n и ставит A2n', async () => {
  const s = setup();
  s.service.handleSpotScan(m());
  assert.equal(job(s, 'A1n').status, 'scheduled'); assert.equal(job(s, 'A1n').send_at, '2026-12-06T11:15:00.000Z');
  assert.ok(s.service.windowOpen(`mc:${ID}`), 'вход по Ref-ссылке открывает окно 24 ч');
  await at(s, '2026-12-06T11:15:00Z');
  const b = s.MC.sends()[0];
  assert.equal(b.subscriber_id, 987654321); assert.equal(b.data.version, 'v2'); assert.equal(b.data.content.type, 'instagram');
  const msg = b.data.content.messages[0];
  assert.equal(msg.text, 'התמונות שלכם מחכות 🙂 לחצו כדי להיכנס לגלריה 👇\n\nYour photos are waiting — tap to open the gallery 👇');
  assert.deepEqual(msg.buttons, [{ type: 'url', caption: 'לגלריה 📸', url: `https://spot.anivea.com/s/ICSV2HTT?mc=${ID}&src=ig` }]);
  assert.equal(job(s, 'A1n').status, 'sent');
  const hist = s.store.q.msgHistory.all(`mc:${ID}`, '2026-01-01', 10);
  assert.ok(hist.some((h) => h.dir === 'out' && h.source === 'spot' && /התמונות שלכם מחכות/.test(h.text)), 'A1n в истории как исходящее');
  // второй скан — A1n второй раз не ставится
  s.service.handleSpotScan(m());
  await at(s, '2026-12-06T11:40:00Z');
  assert.equal(s.MC.sends().length, 1);

  const s2 = setup();
  s2.service.handleSpotScan(m());
  s2.now.add(5 * M);
  s2.service.handleSpotClick(m());
  assert.equal(job(s2, 'A1n').status, 'cancelled'); assert.equal(job(s2, 'A2n').send_at, '2026-12-06T11:35:00.000Z');
  await at(s2, '2026-12-06T11:35:00Z');
  assert.equal(s2.MC.texts()[0], 'רק עוד צעד קטן — אחרי הרשמה קצרה הגלריה נפתחת 🙂 👇\n\nOne small step left — the gallery opens right after a quick sign-up 👇');
  assert.equal(s2.MC.texts().length, 1, 'A1n отменён');
});

test('registered → A1n/A2n отменены, A3 через 4 ч (not claimed: две кнопки, c=dm-a3), A4 = windowEnd − 45 мин; ответ гостя переносит A4', async () => {
  const s = setup();
  s.service.handleSpotScan(m());
  s.now.set('2026-12-06T11:01:00Z');
  s.service.handleSpotClick(m());
  s.now.set('2026-12-06T11:05:00Z');
  const r = s.service.handleSpotRegistered(reg());
  assert.equal(r.status, 200); assert.equal(r.json.A3.at, '2026-12-06T15:05:00.000Z');
  assert.equal(job(s, 'A2n').status, 'cancelled');
  // A4: окно до пн 12:31 (местн.) → желаемо 11:46, в день e1 ≥ 10:30 — подходит
  assert.equal(job(s, 'A4').status, 'scheduled'); assert.equal(job(s, 'A4').send_at, '2026-12-07T09:46:00.000Z');
  assert.equal(job(s, 'A4').key, `spot:${ID}:ev-0612:A4`); assert.equal(job(s, 'A2n').key, `spot:${ID}:2026-12-06:A2n`);
  await at(s, '2026-12-06T11:35:00Z');
  assert.equal(s.MC.sends().length, 0, 'A2n не ушёл — зарегистрирован');

  await at(s, '2026-12-06T15:05:00Z');
  const msg = s.MC.sends()[0].data.content.messages[0];
  assert.equal(msg.text, '\u200FDana, התמונות מעמדת AVA Spot מחכות לכם בגלריה עד 13.12 — שמרו את האהובות 📥\nומתנה קטנה: ₪50 לצילום בסטודיו שלנו. הקוד כבר בקישור 👇');
  assert.deepEqual(msg.buttons.map((x) => x.caption), ['לגלריה 📥', 'לקבל ₪50 🎁']);
  assert.equal(msg.buttons[0].url, 'https://spot.anivea.com/spot/g/ev-0612?t=tok1&c=dm-a3');
  assert.equal(msg.buttons[1].url, 'https://spot.anivea.com/spot/go/ev-0612/gift?t=tok1&c=dm-a3');
  assert.equal(job(s, 'A3').status, 'sent'); assert.equal(job(s, 'A3').variant, 'not_claimed');
  assert.deepEqual(s.S.calls, [ID], 'перед A3 — mc-status');

  // гость пишет в 17:30 → окно до пн 17:00 → A4 = пн 16:15 (местн.)
  s.now.set('2026-12-06T15:30:00Z');
  await say(s, 'תודה!');
  assert.equal(job(s, 'A4').status, 'scheduled'); assert.equal(job(s, 'A4').send_at, '2026-12-07T14:15:00.000Z');
  await at(s, '2026-12-07T14:15:00Z');
  assert.equal(s.MC.texts()[1], 'היי Dana 🙂 ה-₪50 שלכם לסטודיו עדיין מחכים. רוצים שנמצא לכם זמן נוח השבוע? ענו "כן" ונחזור אליכם עם שעות פנויות.');
  assert.equal(s.MC.sends()[1].data.content.messages[0].buttons, undefined, 'A4 — без кнопок');
  // ответ «כן» → Telegram (EN, коротко), один раз; сообщение идёт в обычный ИИ-черновик
  s.now.set('2026-12-07T14:20:00Z');
  const rr = await say(s, 'כן');
  assert.equal(rr.status, 'stored');
  const tg = s.N.tg.filter((x) => /Spot guest replied to slot offer/.test(x));
  assert.equal(tg.length, 1); assert.match(tg[0], /@dana\.l/);
  s.now.set('2026-12-07T14:30:00Z');
  await say(s, 'מחר בערב?');
  assert.equal(s.N.tg.filter((x) => /Spot guest replied/.test(x)).length, 1);
  assert.equal(s.MC.sends().length, 2, 'больше серверных сообщений нет');
});

test('A3 claimed: без строки подарка и кнопки подарка; A4 claimed-вариант; EN и RU без имени', async () => {
  const s = setup();
  s.S.st[ID] = { claimed: true };
  s.service.handleSpotScan(m());
  s.now.set('2026-12-06T11:05:00Z');
  s.service.handleSpotRegistered(reg({ lang: 'en', name: 'x@y.com' }));
  await at(s, '2026-12-06T15:05:00Z');
  const msg = s.MC.sends()[0].data.content.messages[0];
  assert.equal(msg.text, 'Your AVA Spot photos are in the gallery until Dec 13 — save your favorites 📥');
  assert.deepEqual(msg.buttons.map((x) => x.caption), ['Gallery 📥']);
  s.now.set('2026-12-06T15:20:00Z'); await say(s, 'thanks');
  await at(s, job(s, 'A4').send_at);
  assert.equal(s.MC.texts()[1], "Hi 🙂 Your ₪50 is already in your account 🎉 Want us to find you a good time at the studio this week? Reply \"yes\" and we'll get back to you with available slots.");
  assert.equal(job(s, 'A4').variant, 'claimed');

  const r = setup();
  r.service.handleSpotScan(m());
  r.now.set('2026-12-06T11:05:00Z');
  r.service.handleSpotRegistered(reg({ lang: 'ru', name: 'Аня Ким' }));
  await at(r, '2026-12-06T15:05:00Z');
  assert.equal(r.MC.texts()[0], 'Аня, фото со Spot ждут вас в галерее до 13 декабря — сохраните любимые 📥\nИ небольшой подарок: ₪50 на съёмку в нашей студии. Код уже в ссылке 👇');
  assert.deepEqual(r.MC.sends()[0].data.content.messages[0].buttons.map((x) => x.caption), ['Галерея 📥', 'Забрать ₪50 🎁']);
});

test('A3+ на день e1 не раньше 12:00; без giftUrl — запасная ссылка anivea.com с promo=SPOT50', async () => {
  const s = setup({}, '2026-12-06T16:59:00Z');
  s.service.handleSpotScan(m());
  s.now.set('2026-12-06T17:00:00Z'); // вс 19:00
  s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T17:00:00Z', giftUrl: '' }));
  assert.equal(job(s, 'A3').send_at, '2026-12-07T10:00:00.000Z', 'в тот же день нельзя (19:59 < T_reg + 1 ч) → A3+ пн 12:00');
  await at(s, '2026-12-07T10:00:00Z');
  assert.equal(s.MC.sends()[0].data.content.messages[0].buttons[1].url, 'https://www.anivea.com/account/my-account?promo=SPOT50&utm_source=ava-spot&utm_medium=instagram&utm_campaign=spot-dm-a3');
});

test('STOP отменяет A3/A4 (и не даёт их перепланировать); handoff отменяет A3/A4', async () => {
  const s = setup();
  s.service.handleSpotScan(m());
  s.now.set('2026-12-06T11:05:00Z');
  s.service.handleSpotRegistered(reg());
  s.now.set('2026-12-06T12:00:00Z');
  await say(s, 'STOP');
  assert.equal(job(s, 'A3').status, 'cancelled'); assert.equal(job(s, 'A4').status, 'cancelled');
  await say(s, 'hello?');
  assert.equal(job(s, 'A4').status, 'cancelled');
  await at(s, '2026-12-06T15:05:00Z');
  assert.equal(s.MC.sends().length, 0);

  // handoff: ИИ передал Владу
  const ai = { configured: () => true, async decide() { return { action: 'handoff', reason: 'booking question', urgency: 'normal', reply: '' }; } };
  const h = setup({}, '2026-12-06T11:00:00Z', { ai });
  h.service.handleSpotScan(m());
  h.now.set('2026-12-06T11:05:00Z');
  h.service.handleSpotRegistered(reg());
  h.now.set('2026-12-06T12:00:00Z');
  await say(h, 'can I move my booking?');
  h.now.set('2026-12-06T12:05:00Z');
  await h.service.processAiDue();
  assert.equal(h.N.handoffs.length, 1);
  assert.equal(job(h, 'A3').status, 'cancelled'); assert.match(job(h, 'A3').reason, /handoff/);
});

test('дедупликация: повтор registered не меняет расписание; A3 уходит один раз; параллельный processDue', async () => {
  const s = setup();
  s.service.handleSpotScan(m());
  s.now.set('2026-12-06T11:05:00Z');
  const a = s.service.handleSpotRegistered(reg());
  s.now.set('2026-12-06T11:20:00Z');
  const b = s.service.handleSpotRegistered(reg());
  assert.equal(b.json.duplicate, true); assert.equal(b.json.A3.at, a.json.A3.at);
  s.now.set('2026-12-06T15:05:00Z');
  await Promise.all([s.service.processSpotDue(), s.service.processSpotDue()]);
  await s.service.processSpotDue();
  assert.equal(s.MC.sends().length, 1);
  assert.equal(job(s, 'A3').status, 'sent');
});

test('mc-status: не зарегистрирован / отписан → пропуск; недоступен → повтор через 10 мин; закрытое окно ManyChat → skipped', async () => {
  const mk = async (st, fail) => {
    const s = setup();
    s.service.handleSpotScan(m());
    s.now.set('2026-12-06T11:05:00Z');
    s.service.handleSpotRegistered(reg());
    if (st) s.S.st[ID] = st;
    s.S.fail = Boolean(fail);
    await at(s, '2026-12-06T15:05:00Z');
    return s;
  };
  let s = await mk({ registered: false });
  assert.equal(job(s, 'A3').status, 'skipped'); assert.match(job(s, 'A3').reason, /not registered/);
  s = await mk({ unsub: true });
  assert.equal(job(s, 'A3').status, 'sent'); assert.equal(job(s, 'A3').variant, 'not_claimed+optout', 'отписан от писем — A3 только с галереей');
  assert.deepEqual(s.MC.sends()[0].data.content.messages[0].buttons.map((x) => x.caption), ['לגלריה 📥']);
  s = await mk(null, true);
  assert.equal(job(s, 'A3').status, 'scheduled'); assert.equal(job(s, 'A3').send_at, '2026-12-06T15:15:00.000Z');
  s.S.fail = false;
  await at(s, '2026-12-06T15:15:00Z');
  assert.equal(job(s, 'A3').status, 'sent');
  s = await mk(null, false);
  // ManyChat 3011 (окно закрыто на стороне Meta)
  const s2 = setup();
  s2.service.handleSpotScan(m());
  s2.MC.fail = 3011;
  await at(s2, '2026-12-06T11:15:00Z');
  assert.equal(job(s2, 'A1n').status, 'skipped');
});

test('окно 24 ч: регистрация без известного действия в чате — A3 пропущен; сообщение гостя возвращает A3', async () => {
  const s = setup();
  s.service.handleSpotRegistered(reg());
  assert.equal(job(s, 'A3').status, 'skipped'); assert.match(job(s, 'A3').reason, /window unknown/);
  s.now.set('2026-12-06T12:00:00Z');
  await say(s, 'היי');
  assert.equal(job(s, 'A3').status, 'scheduled'); assert.equal(job(s, 'A3').send_at, '2026-12-06T15:05:00.000Z');
});

test('/mc/follow: гость Spot (spot_ig < 7 дней) → {welcome:"", skip:true}, без ожидания email; через 8 дней — обычное приветствие B1', async () => {
  const s = setup({ MC_COINS: 'on' });
  s.service.handleSpotScan(m());
  const r = s.service.handleMcFollow(m());
  assert.deepEqual(r, { welcome: '', skip: true });
  await say(s, 'dana@x.com');
  assert.equal(s.W.calls.length, 0, 'коинов за подписку нет — email обычное сообщение');
  s.now.add(8 * 24 * H);
  const r2 = s.service.handleMcFollow(m());
  assert.match(r2.welcome, /^היי! תודה על המעקב אחרי AVA 🤍 יש לכם ₪25/);
});

test('MC_SPOT=off: скан пишется (подавление /mc/follow работает), сообщения не ставятся; MC_SPOT=dry: всё считается, ничего не уходит', async () => {
  const s = setup({ MC_SPOT: 'off' });
  s.service.handleSpotScan(m());
  assert.ok(s.store.q.spotGet.get(ID).scan_at, 'скан записан и в off');
  assert.equal(job(s, 'A1n'), undefined);
  assert.equal(s.service.handleSpotRegistered(reg()).json.skipped, 'MC_SPOT=off');
  assert.equal(job(s, 'A3'), undefined);
  assert.deepEqual(s.service.handleMcFollow(m()), { welcome: '', skip: true }, 'подавление держит сервер и в off');

  const d = setup({ MC_SPOT: 'dry' });
  d.service.handleSpotScan(m());
  d.now.set('2026-12-06T11:05:00Z');
  d.service.handleSpotRegistered(reg());
  await at(d, '2026-12-06T15:05:00Z');
  assert.equal(d.MC.calls.length, 0);
  assert.equal(job(d, 'A3').status, 'dry');
  assert.ok(d.N.tg.some((x) => /\[dry\] Spot A3/.test(x)));
  assert.ok(!d.store.q.msgHistory.all(`mc:${ID}`, '2026-01-01', 10).some((h) => h.dir === 'out'), 'в dry в историю не пишем');
});

test('маршруты: ключи, 400 на неверный mc, /health mcSpot', async () => {
  const s = setup();
  const app = createApp({ cfg: s.cfg, service: s.service, store: s.store, provider: fakeProvider().api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, headers, b) => fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(b) });
  assert.equal((await post('/mc/spot/scan', {}, { id: ID })).status, 401);
  assert.equal((await post('/mc/spot/scan', { 'X-AVA-Key': 'mc-sec' }, { x: 1 })).status, 400);
  const sc = await post('/mc/spot/scan', { 'X-AVA-Key': 'mc-sec' }, { id: ID });
  assert.equal(sc.status, 200); assert.deepEqual(await sc.json(), {});
  assert.equal((await post('/mc/spot/click', { 'X-AVA-Key': 'mc-sec' }, { id: ID })).status, 200);
  assert.equal((await post('/mc/spot/registered', { 'X-AVA-Key': 'mc-sec' }, reg())).status, 401, 'registered — только Bearer INTERNAL_TOKEN');
  assert.equal((await post('/mc/spot/registered', { Authorization: 'Bearer int-tok' }, reg({ mc: '12ab' }))).status, 400);
  const ok = await post('/mc/spot/registered', { Authorization: 'Bearer int-tok' }, reg());
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.equal(j.ok, true); assert.equal(j.A3.status, 'scheduled');
  const h = await (await fetch(`${base}/health`)).json();
  assert.equal(h.version, '0.8.0'); assert.equal(h.mcSpot.mode, 'on');
  assert.equal(h.mcSpot.last30d.scans, 1); assert.equal(h.mcSpot.last30d.clicks, 1); assert.equal(h.mcSpot.last30d.registered, 1);
  assert.equal(h.mcSpot.last30d.jobs.A3.scheduled, 1);
  srv.close();
});

test('mc-status клиент: путь, Bearer, разбор ответа, ошибки', async () => {
  const calls = [];
  const api = createSpotApi({ url: 'https://spot.test', token: 'int-tok' }, async (url, o) => {
    calls.push({ url, auth: o.headers.Authorization });
    if (url.includes('mc=1')) return new Response(JSON.stringify({ ok: true, registered: true, eventId: 'e', claimed: null, unsub: false, closesAt: 'x' }), { status: 200 });
    return new Response('{}', { status: 401 });
  });
  assert.deepEqual(await api.status('1'), { registered: true, eventId: 'e', claimed: null, unsub: false, closesAt: 'x', booked: null, emailOptOut: false, name: null, lang: null, galleryUrl: null, giftUrl: null, regAt: null });
  assert.equal(calls[0].url, 'https://spot.test/api/spot/mc-status?mc=1'); assert.equal(calls[0].auth, 'Bearer int-tok');
  await assert.rejects(api.status('2'), /mc-status 401/);
  assert.equal(createSpotApi({ url: '', token: 'x' }).configured(), false);
});

test('B2 → метка Wix «Source: Instagram follow»; ошибка метки не ломает начисление', async () => {
  const s = setup({ MC_COINS: 'on' });
  s.service.handleMcFollow(m({ first_name: 'Аня' }));
  await say(s, 'anya@mail.com');
  const lab = s.W.calls.find((c) => c.path === '/contacts/v4/labels');
  assert.deepEqual(lab.body, { displayName: 'Source: Instagram follow' });
  const lc = s.W.calls.find((c) => /\/contacts\/v4\/contacts\/[^/]+\/labels$/.test(c.path));
  assert.deepEqual(lc.body, { labelKeys: ['custom.source-instagram-follow'] });

  const f = setup({ MC_COINS: 'on' });
  f.W.labelFail = true;
  f.service.handleMcFollow(m({ first_name: 'Аня' }));
  await say(f, 'anya@mail.com');
  assert.ok(f.W.calls.some((c) => c.path.endsWith('/earn-points')));
  assert.match(f.MC.texts()[0], /^Начислили 5 AVA Coins!/);
  assert.equal(job(f, 'B3').status, 'scheduled');
});

test('B3: через 20 ч, если не участник сайта; участник — не шлём; проверить нельзя — не шлём; MC_COINS=off — не ставится', async () => {
  const run = async (prep) => {
    const s = setup({ MC_COINS: 'on' }, '2026-12-06T10:00:00Z'); // вс 12:00
    s.service.handleMcFollow(m({ first_name: 'Аня' }));
    await say(s, 'anya@mail.com');
    if (prep) prep(s);
    return s;
  };
  let s = await run();
  // желаемо пн 08:00 (вне часов) → вперёд 10:00 пн = 08:00Z — в окне (до 09:30Z)
  assert.equal(job(s, 'B3').send_at, '2026-12-07T08:00:00.000Z');
  await at(s, '2026-12-07T08:00:00Z');
  assert.equal(s.MC.texts()[1], 'Ещё ₪20 ждут вас 🙂 Регистрация на сайте за минуту с той же почтой 👇 https://www.anivea.com/ru/account/my-account?utm_source=instagram&utm_medium=instagram&utm_campaign=follow-b3');
  const mq = s.W.calls.find((c) => c.path === '/members/v1/members/query');
  assert.deepEqual(mq.body, { query: { filter: { loginEmail: 'anya@mail.com' } }, fieldsets: ['FULL'] });

  s = await run((x) => { x.W.members = ['anya@mail.com']; });
  await at(s, '2026-12-07T08:00:00Z');
  assert.equal(job(s, 'B3').status, 'skipped'); assert.match(job(s, 'B3').reason, /already a site member/);
  assert.equal(s.MC.texts().length, 1);

  s = await run((x) => { x.W.memberFail = true; });
  await at(s, '2026-12-07T08:00:00Z');
  assert.equal(job(s, 'B3').status, 'skipped'); assert.match(job(s, 'B3').reason, /membership check failed/);
  assert.equal(s.MC.texts().length, 1);

  s = await run();
  await say(s, 'стоп');
  assert.equal(job(s, 'B3').status, 'cancelled');

  const off = setup({ MC_COINS: 'off' });
  off.service.handleMcFollow(m());
  await say(off, 'dana@x.com');
  assert.equal(job(off, 'B3'), undefined);
});

test('пропуск по mc-status (не зарегистрирован) окончательный: сообщение гостя A3 не возвращает', async () => {
  const s = setup();
  s.service.handleSpotScan(m());
  s.now.set('2026-12-06T11:05:00Z');
  s.service.handleSpotRegistered(reg());
  s.S.st[ID] = { registered: false };
  await at(s, '2026-12-06T15:05:00Z');
  assert.equal(job(s, 'A3').status, 'skipped');
  s.now.set('2026-12-06T15:30:00Z');
  await say(s, 'hi');
  assert.equal(job(s, 'A3').status, 'skipped');
  assert.equal(job(s, 'A4').status, 'skipped');
  assert.equal(s.MC.sends().length, 0);
});

// ---------- раунд 1: A4 «как можно позже», A3+, ключи на событие/визит, booked ----------
async function visit(s, regLocalIsoZ, o = {}) {
  const r = Date.parse(regLocalIsoZ);
  s.now.set(new Date(r - 5 * M).toISOString()); s.service.handleSpotScan(m());
  s.now.set(new Date(r - 3 * M).toISOString()); s.service.handleSpotClick(m());
  s.now.set(new Date(r).toISOString());
  return s.service.handleSpotRegistered(reg({ regAt: new Date(r).toISOString(), ...o }));
}

test('сценарий: регистрация вс 12:00 → A3 вс 16:00, A4 пн 10:45 (не в день A3; ≤ windowEnd − 45 нельзя → самое раннее в окне)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-06T14:00:00.000Z');
  // окно до пн 11:27: желаемо ≤ 10:42, но в день e1 DM не раньше 10:45, а вс — день A3 → самое раннее допустимое: пн 10:45 (≤ 11:12)
  assert.equal(job(s, 'A4').send_at, '2026-12-07T08:45:00.000Z');
  assert.match(job(s, 'A4').reason, /earliest in window/);
});

test('сценарий: регистрация вс 17:00 → A3 19:59 (раньше, тот же день), A4 пн 15:42', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T15:00:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-06T17:59:00.000Z'); assert.equal(job(s, 'A3').reason, 'earlier');
  assert.equal(job(s, 'A4').send_at, '2026-12-07T13:42:00.000Z');
});

test('сценарий: регистрация вс 19:30 → A3+ пн 12:00 с вопросом, без A4; ответ — Telegram как на A4; booked → A3+ без вопроса', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  const r = await visit(s, '2026-12-06T17:30:00Z');
  assert.equal(r.json.A3.plus, true); assert.equal(r.json.A3.at, '2026-12-07T10:00:00.000Z');
  assert.equal(job(s, 'A4').status, 'skipped'); assert.match(job(s, 'A4').reason, /A3\+ carries/);
  await at(s, '2026-12-07T10:00:00Z');
  assert.equal(s.MC.texts()[0], '\u200FDana, התמונות מעמדת AVA Spot מחכות לכם בגלריה עד 13.12 — שמרו את האהובות 📥\nומתנה קטנה: ₪50 לצילום בסטודיו שלנו. הקוד כבר בקישור 👇\n\nרוצים שנמצא לכם זמן נוח בסטודיו השבוע? ענו "כן" ונחזור אליכם עם שעות פנויות.');
  assert.equal(job(s, 'A3').variant, 'not_claimed+question');
  s.now.set('2026-12-07T10:30:00Z');
  await say(s, 'כן');
  assert.equal(s.N.tg.filter((x) => /Spot guest replied to slot offer/.test(x)).length, 1);
  assert.equal(job(s, 'A4').status, 'skipped', 'A4 после A3+ не появляется и после ответа');
  await at(s, '2026-12-07T17:00:00Z');
  assert.equal(s.MC.sends().length, 1);

  const b = setup({}, '2026-12-06T09:00:00Z');
  await visit(b, '2026-12-06T17:30:00Z', { lang: 'en' });
  b.S.st[ID] = { booked: true };
  await at(b, '2026-12-07T10:00:00Z');
  assert.equal(b.MC.texts()[0], 'Dana, your AVA Spot photos are in the gallery until Dec 13 — save your favorites 📥\nAnd a small gift: ₪50 toward a session at our studio. The code is already in the link 👇');
  assert.equal(job(b, 'A3').variant, 'not_claimed+booked');
});

test('сценарий: пятница 11:00 → A3+ пт 13:59 (A4 не помещается — вопрос в A3), A4 нет', async () => {
  const s = setup({}, '2026-12-04T08:00:00Z');
  await visit(s, '2026-12-04T09:00:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-04T11:59:00.000Z');
  assert.match(job(s, 'A3').reason, /A3\+ \(A4 would not fit\)/);
  assert.equal(job(s, 'A4').status, 'skipped'); assert.match(job(s, 'A4').reason, /A3\+ carries/);
  await at(s, '2026-12-04T11:59:00Z');
  assert.match(s.MC.texts()[0], /\n\nרוצים שנמצא לכם זמן נוח בסטודיו השבוע\?/);
});

test('A4: booked === true → не отправляем, причина в журнале; booked null — как раньше', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T14:00:00Z');
  s.S.st[ID] = { booked: true };
  await at(s, '2026-12-07T08:45:00Z');
  assert.equal(job(s, 'A4').status, 'skipped'); assert.match(job(s, 'A4').reason, /booked/);
  assert.equal(s.MC.sends().length, 1);
});

test('ключи: повторный визит в другое событие — воронка заново (A1n на визит, A3 на событие); тот же день — A1n один раз', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T14:00:00Z');
  assert.equal(job(s, 'A3').status, 'sent');
  // через 10 дней — новое событие
  s.now.set('2026-12-16T09:00:00Z');
  s.service.handleSpotScan(m());
  assert.equal(job(s, 'A1n').key, `spot:${ID}:2026-12-16:A1n`); assert.equal(job(s, 'A1n').status, 'scheduled');
  await at(s, '2026-12-16T09:15:00Z');
  assert.equal(job(s, 'A1n').status, 'sent', 'старая регистрация не считается регистрацией этого визита');
  assert.match(s.store.db.prepare("SELECT * FROM mc_jobs WHERE key=?").get(`spot:${ID}:ev-0612:A4`).reason, /superseded by a new visit/, 'новый визит отменяет старый A4 сразу при скане');
  // тот же день, второй скан — A1n второй раз не ставится
  s.service.handleSpotScan(m());
  assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM mc_jobs WHERE step='A1n' AND key LIKE ?").get(`%2026-12-16%`).n, 1);
  s.now.set('2026-12-16T09:30:00Z');
  const r = s.service.handleSpotRegistered(reg({ eventId: 'ev-1612', regAt: '2026-12-16T09:30:00Z', closesAt: '2026-12-23T22:00:00Z' }));
  s.S.st[ID] = { closesAt: '2026-12-23T22:00:00Z' };
  assert.equal(r.json.duplicate, false);
  assert.equal(job(s, 'A3').key, `spot:${ID}:ev-1612:A3`); assert.equal(job(s, 'A3').send_at, '2026-12-16T13:30:00.000Z');
  await at(s, '2026-12-16T13:30:00Z');
  assert.match(s.MC.texts().at(-1), /עד 23\.12/);
  assert.equal(s.store.db.prepare("SELECT COUNT(*) n FROM mc_jobs WHERE step='A3' AND status='sent'").get().n, 2);
});

// ---------- раунд 2 ----------
test('В1 / М12: /mc/follow всегда отдаёт skip (false у обычного приветствия); аккаунт с бонусом за подписку → пустой welcome + skip', async () => {
  const s = setup({ MC_COINS: 'on' });
  const r = s.service.handleMcFollow(m({ first_name: 'Аня' }));
  assert.equal(r.skip, false); assert.match(r.welcome, /^Привет!/);
  await say(s, 'anya@mail.com');
  assert.ok(s.W.calls.some((c) => c.path.endsWith('/earn-points')));
  assert.deepEqual(s.service.handleMcFollow(m({ first_name: 'Аня' })), { welcome: '', skip: true });
});

test('В2: Spot недоступен перед A3 в 19:59 → повтор не ночью, а в разрешённое время (пн 12:00, день e1); не помещается в окно → пропуск', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T15:00:00Z'); // вс 17:00 → A3 19:59
  s.S.fail = true;
  await at(s, '2026-12-07T08:45:00Z');
  assert.equal(job(s, 'A3').status, 'scheduled'); assert.equal(job(s, 'A3').send_at, '2026-12-07T10:00:00.000Z');
  s.S.fail = false;
  await at(s, '2026-12-07T10:00:00Z');
  assert.equal(job(s, 'A3').status, 'sent');

  // окно кончается раньше следующего разрешённого времени → пропуск
  const t = setup({}, '2026-12-04T08:00:00Z');
  await visit(t, '2026-12-04T09:00:00Z'); // пт 11:00 → A3 пт 13:59, окно до сб 10:27
  t.S.fail = true;
  await at(t, '2026-12-04T11:59:00Z');
  assert.equal(job(t, 'A3').status, 'skipped'); assert.match(job(t, 'A3').reason, /mc-status unavailable.*no allowed time/);
});

test('В2: B3 после простоя — просрочка > 2 ч не досылается; ночью — перенос, а если окно кончится — пропуск', async () => {
  const mk = async (emailAtZ) => {
    const s = setup({ MC_COINS: 'on' }, emailAtZ);
    s.service.handleMcFollow(m({ first_name: 'Аня' }));
    await say(s, 'anya@mail.com');
    return s;
  };
  let s = await mk('2026-12-06T21:59:00Z'); // вс 23:59 → B3 пн 19:59, окно до пн 23:29
  assert.equal(job(s, 'B3').send_at, '2026-12-07T17:59:00.000Z');
  await at(s, '2026-12-07T18:30:00Z'); // пн 20:30 — уже нельзя, до конца окна разрешённого времени нет
  assert.equal(job(s, 'B3').status, 'skipped'); assert.match(job(s, 'B3').reason, /no allowed time left/);
  s = await mk('2026-12-06T10:00:00Z');
  await at(s, '2026-12-07T11:00:00Z'); // B3 был на 08:00Z — 3 ч просрочки
  assert.equal(job(s, 'B3').status, 'skipped'); assert.match(job(s, 'B3').reason, /stale/);
  assert.equal(s.MC.texts().length, 1);
});

test('В3: повтор /mc/spot/registered того же события не перезаписывает данные; другое имя → тексты без имени', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z');
  s.now.set('2026-12-06T10:20:00Z');
  s.service.handleSpotRegistered(reg({ name: 'Rina', lang: 'en', galleryUrl: 'https://evil.example/g', regAt: '2026-12-06T10:20:00Z' }));
  const row = s.store.q.spotGet.get(ID);
  assert.equal(row.name, 'Dana Levi'); assert.equal(row.lang, 'he'); assert.equal(row.gallery_url, 'https://spot.anivea.com/spot/g/ev-0612?t=tok1');
  assert.equal(row.name_conflict, 1); assert.equal(row.reg_at, '2026-12-06T10:00:00.000Z');
  await at(s, '2026-12-06T14:00:00Z');
  assert.match(s.MC.texts()[0], /^התמונות מעמדת AVA Spot/, 'без имени');
  // то же имя — конфликта нет
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visit(t, '2026-12-06T10:00:00Z');
  t.service.handleSpotRegistered(reg({ name: 'dana levi ' }));
  assert.equal(t.store.q.spotGet.get(ID).name_conflict, 0);
});

test('В4: ответ на A4 — Telegram с языком, концом окна и ссылкой записи; черновик Владу даже при MC_AI=auto', async () => {
  const ai = { configured: () => true, async decide() { return { action: 'reply', reply: 'מעולה! יש לנו מקום מחר ב-12:00' }; } };
  const s = setup({ MC_AI: 'auto' }, '2026-12-06T09:00:00Z', { ai });
  await visit(s, '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T14:00:00Z');
  await at(s, '2026-12-07T08:45:00Z');
  assert.equal(job(s, 'A4').status, 'sent');
  s.now.set('2026-12-07T09:00:00Z');
  await say(s, 'כן');
  const tg = s.N.tg.find((x) => /Spot guest replied to slot offer/.test(x));
  assert.match(tg, /lang HE/); assert.match(tg, /Window closes Tue 8.12 10:30 \(Israel\) · in 23h30m/); assert.match(tg, /https:\/\/www\.anivea\.com\/he\/book-online/);
  s.now.set('2026-12-07T09:01:00Z');
  await s.service.processAiDue();
  assert.equal(s.N.drafts.length, 1, 'черновик, не автоответ');
  assert.equal(s.MC.sends().length, 2, 'ИИ сам не ответил');
  // черновик держится до ответа Влада: следующее сообщение до ответа — тоже черновик
  s.now.set('2026-12-07T09:05:00Z');
  await say(s, 'ואפשר בערב?');
  s.now.set('2026-12-07T09:06:00Z');
  await s.service.processAiDue();
  assert.equal(s.N.drafts.length, 2); assert.equal(s.MC.sends().length, 2);
  // Влад отправил черновик → дальше обычный auto
  const d = s.store.q.draftsRecent.all(1)[0];
  await s.service.approveDraft(d.id, 'יש מקום מחר ב-12:00 🙂');
  assert.equal(s.MC.sends().length, 3);
  s.now.set('2026-12-07T09:10:00Z');
  await say(s, 'ומה המחיר?');
  s.now.set('2026-12-07T09:11:00Z');
  await s.service.processAiDue();
  assert.equal(s.MC.sends().length, 4);
});

test('В5: emailOptOut → A3 только с галереей (даже если A3+), A4 и вопрос не шлём', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T17:30:00Z', { emailOptOut: true }); // 19:30 → следующий день
  assert.equal(job(s, 'A4').status, 'skipped'); assert.match(job(s, 'A4').reason, /opt-out/);
  await at(s, '2026-12-07T10:00:00Z');
  const msg = s.MC.sends()[0].data.content.messages[0];
  assert.equal(msg.text, '‏Dana, התמונות מעמדת AVA Spot מחכות לכם בגלריה עד 13.12 — שמרו את האהובות 📥');
  assert.deepEqual(msg.buttons.map((x) => x.caption), ['לגלריה 📥']);
  assert.equal(job(s, 'A3').variant, 'not_claimed+optout');
});

test('В6: пятница — нижняя граница A3 = T_reg + 30 мин; A4 не помещается → A3+ в тот же день', async () => {
  const s = setup({}, '2026-12-04T10:00:00Z');
  await visit(s, '2026-12-04T11:00:00Z'); // пт 13:00 → желаемо 17:00 (шаббат) → раньше 13:59 ≥ 13:30
  assert.equal(job(s, 'A3').send_at, '2026-12-04T11:59:00.000Z');
  assert.equal(JSON.parse(job(s, 'A3').meta).plus, true);
  assert.equal(job(s, 'A4').status, 'skipped');
  // в воскресенье при тех же часах граница 1 ч → 13:59 < 14:00 → A3+ на следующий день
  const t = setup({}, '2026-12-06T10:00:00Z');
  await visit(t, "2026-12-06T16:59:00Z"); // вс 18:59 → граница 19:59, раньше = 19:59 ✓
  assert.equal(job(t, 'A3').send_at, '2026-12-06T17:59:00.000Z');
  const u = setup({}, '2026-12-06T10:00:00Z');
  await visit(u, '2026-12-06T17:01:00Z'); // вс 19:01 → граница 20:01 > 19:59 → A3+ пн 12:00
  assert.equal(job(u, 'A3').send_at, '2026-12-07T10:00:00.000Z');
});

test('М1: иврит — RLM в начале строки с латинским именем, имя с заглавной; EN/RU без RLM', async () => {
  assert.equal(rtlLines('Dana, שלום\nשורה'), '‏Dana, שלום\nשורה');
  assert.equal(rtlLines('שלום Dana'), 'שלום Dana');
  assert.equal(firstName('dana levi'), 'Dana'); assert.equal(firstName('аня'), 'Аня'); assert.equal(firstName('דנה'), 'דנה');
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z', { name: 'dana' });
  await at(s, '2026-12-06T14:00:00Z');
  assert.ok(s.MC.texts()[0].startsWith('‏Dana, '));
  const e = setup({}, '2026-12-06T09:00:00Z');
  await visit(e, '2026-12-06T10:00:00Z', { name: 'dana', lang: 'en' });
  await at(e, '2026-12-06T14:00:00Z');
  assert.ok(e.MC.texts()[0].startsWith('Dana, your'));
});

test('М6: день e1 как в spotChain — первое разрешённое ≥ max(день события + 1 10:00, регистрация + 12 ч)', () => {
  const o = { tz: 'Asia/Jerusalem' };
  assert.equal(e1DayFor(Z('2026-12-06T10:00:00Z'), o), '2026-12-07', 'вс 12:00 → пн 10:00');
  assert.equal(e1DayFor(Z('2026-12-06T21:00:00Z'), o), '2026-12-07', 'вс 23:00 → пн 11:00 (рег + 12 ч)');
  assert.equal(e1DayFor(Z('2026-12-04T09:00:00Z'), o), '2026-12-06', 'пт 11:00 → сб шаббат → вс 10:00');
  assert.equal(e1DayFor(Z('2026-12-03T21:30:00Z'), o), '2026-12-04', 'чт 23:30 → пт 11:30 (до шаббата)');
  assert.equal(e1DayFor(Z('2026-12-04T00:30:00Z'), o), '2026-12-06', 'пт 02:30 → пт 14:30 — уже шаббат → вс 10:00');
  // A4 в день e1 (вс после пятничной регистрации) — не раньше 10:30
});

test('М9: A1n видит регистрацию только в mc-status → восстановление и A3/A4 как при обычной регистрации', async () => {
  const s = setup({}, '2026-12-06T09:55:00Z');
  s.service.handleSpotScan(m());
  s.S.st[ID] = { registered: true, eventId: 'ev-0612', regAt: '2026-12-06T10:00:00Z', name: 'Dana', lang: 'he', galleryUrl: 'https://spot.anivea.com/spot/g/ev-0612?t=x', giftUrl: null, closesAt: '2026-12-13T22:00:00Z' };
  await at(s, '2026-12-06T10:10:00Z');
  assert.equal(job(s, 'A1n').status, 'cancelled');
  assert.equal(s.store.q.spotGet.get(ID).event_id, 'ev-0612');
  assert.equal(job(s, 'A3').status, 'scheduled'); assert.equal(job(s, 'A3').send_at, '2026-12-06T14:00:00.000Z');
  assert.equal(s.MC.sends().length, 0);
});

test('М10: parseInbound — id до 20 цифр', () => {
  assert.equal(parseInbound({ id: '1'.repeat(20) }).id, '1'.repeat(20));
  assert.equal(parseInbound({ id: '1'.repeat(21) }), null);
});

// ---------- раунд 3 ----------
test('Р3-1: восстановление из mc-status сохраняет emailOptOut; emailOptOut из статуса → A3 только галерея, без A4', async () => {
  const s = setup({}, '2026-12-06T09:55:00Z');
  s.service.handleSpotScan(m());
  s.S.st[ID] = { registered: true, eventId: 'ev-0612', regAt: '2026-12-06T10:00:00Z', name: 'Dana', lang: 'he', galleryUrl: 'https://spot.anivea.com/spot/g/ev-0612?t=x', closesAt: '2026-12-13T22:00:00Z', emailOptOut: true };
  await at(s, '2026-12-06T10:10:00Z');
  assert.equal(s.store.q.spotGet.get(ID).email_opt_out, 1);
  assert.equal(job(s, 'A4').status, 'skipped'); assert.match(job(s, 'A4').reason, /opt-out/);
  await at(s, '2026-12-06T14:00:00Z');
  assert.deepEqual(s.MC.sends()[0].data.content.messages[0].buttons.map((x) => x.caption), ['לגלריה 📥']);
  // без восстановления: регистрация без отказа, а mc-status говорит emailOptOut → тоже только галерея
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visit(t, '2026-12-06T10:00:00Z');
  t.S.st[ID] = { emailOptOut: true };
  await at(t, '2026-12-06T14:00:00Z');
  assert.equal(job(t, 'A3').variant, 'not_claimed+optout');
});

test('Р3-2: повторная подписка после приветствия B1 (бонус не начислялся) → пустой welcome + skip', () => {
  const s = setup({ MC_COINS: 'on' });
  assert.match(s.service.handleMcFollow(m({ first_name: 'Аня' })).welcome, /^Привет!/);
  s.now.add(20 * 24 * H); // ожидание email давно истекло — но приветствие в истории есть
  assert.deepEqual(s.service.handleMcFollow(m({ first_name: 'Аня' })), { welcome: '', skip: true });
});

test('Р3-3: A1n/A2n не переносятся через ночь — не помещается до 22:00 дня визита → пропуск; простой — не досылаем утром', async () => {
  const s = setup({}, '2026-12-06T19:50:00Z'); // вс 21:50 → A1n желаемо 22:05
  s.service.handleSpotScan(m());
  assert.equal(job(s, 'A1n').status, 'skipped'); assert.match(job(s, 'A1n').reason, /no allowed time/);
  const t = setup({}, '2026-12-06T19:30:00Z'); // вс 21:30 → A1n 21:45
  t.service.handleSpotScan(m());
  assert.equal(job(t, 'A1n').send_at, '2026-12-06T19:45:00.000Z');
  await at(t, '2026-12-06T20:10:00Z'); // 22:10 — 25 мин просрочки, но уже после 22:00 дня визита
  assert.equal(job(t, 'A1n').status, 'skipped'); assert.equal(t.MC.sends().length, 0);
});

test('Р3-4: STOP до первого скана — навсегда: ни A1n/A2n, ни A3/A4', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await say(s, 'הסר');
  assert.ok(s.store.q.spotGet.get(ID).stopped_at);
  await visit(s, '2026-12-06T10:00:00Z');
  assert.equal(job(s, 'A1n'), undefined); assert.equal(job(s, 'A2n'), undefined);
  assert.equal(job(s, 'A3'), undefined); assert.equal(job(s, 'A4'), undefined);
  await at(s, '2026-12-06T14:00:00Z');
  assert.equal(s.MC.sends().length, 0);
});

test('Р3-5: A3+ на следующий день не совпадает с настоящим e1 (≥ 12:00 и там)', async () => {
  // чт 19:30 → A3+ пт ≥ 12:00; настоящий e1 = пт (чт+1) — совпадает, одно ограничение
  // сб 19:30 (после шаббата) → A3+ вс ≥ 12:00; e1 = вс 10:00 — тот же день
  // пт 19:30 → следующий день сб (шаббат) → A3+ сдвигается вперёд (вс), а e1 = вс → вс ≥ 12:00, не 10:00
  const s = setup({}, '2026-12-04T17:20:00Z');
  await visit(s, '2026-12-04T17:30:00Z'); // пт 19:30 (уже шаббат)
  const a3 = job(s, 'A3');
  assert.equal(a3.status, 'skipped', 'окно (сб 19:00) кончается раньше вс 12:00');
  // прямая проверка правила через slotFor: два дня с поздним началом
  assert.equal(slotFor(Z('2026-12-06T08:00:00Z'), { tz: 'Asia/Jerusalem', e1: [{ ymd: '2026-12-05', notBefore: '12:00' }, { ymd: '2026-12-06', notBefore: '12:00' }] }).at, Z('2026-12-06T10:00:00Z'));
  const meta = JSON.parse(a3.meta);
  const days = Object.fromEntries(meta.e1.map((x) => [x.ymd, x.notBefore]));
  assert.equal(days['2026-12-05'], '12:00', 'следующий день (сб) ≥ 12:00'); assert.equal(days['2026-12-06'], '12:00', 'настоящий e1 (вс) ≥ 12:00');
});

test('Р3-6: пятница — граница A3 по умолчанию T_reg + 35 мин', async () => {
  assert.equal(loadConfig({}).MC.spot.a3FriMin, 35);
  const s = setup({}, '2026-12-04T10:00:00Z');
  await visit(s, '2026-12-04T11:20:00Z'); // пт 13:20 → граница 13:55 → 13:59 ✓
  assert.equal(job(s, 'A3').send_at, '2026-12-04T11:59:00.000Z');
  const t = setup({}, '2026-12-04T10:00:00Z');
  await visit(t, '2026-12-04T11:26:00Z'); // пт 13:26 → граница 14:01 > 13:59 → A3+ на след. день
  assert.notEqual(job(t, 'A3').send_at, '2026-12-04T11:59:00.000Z');
});

test('Р3-7: проверка восстановления через 90 мин после нажатия, даже когда A1n/A2n уже не висят', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  s.now.set('2026-12-06T09:02:00Z'); s.service.handleSpotClick(m());
  assert.equal(job(s, 'REC').send_at, '2026-12-06T10:32:00.000Z');
  await at(s, '2026-12-06T09:32:00Z'); // A2n — mc-status ещё «не зарегистрирован»
  assert.equal(job(s, 'A2n').status, 'sent');
  s.S.st[ID] = { registered: true, eventId: 'ev-0612', regAt: '2026-12-06T09:40:00Z', name: 'Dana', lang: 'he', galleryUrl: 'https://spot.anivea.com/spot/g/ev-0612?t=x', closesAt: '2026-12-13T22:00:00Z' };
  await at(s, '2026-12-06T10:32:00Z');
  assert.equal(job(s, 'REC').status, 'done');
  assert.equal(job(s, 'A3').status, 'scheduled'); assert.equal(job(s, 'A3').send_at, '2026-12-06T13:40:00.000Z');
  // если /registered пришёл — REC отменён
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visit(t, '2026-12-06T10:00:00Z');
  assert.equal(job(t, 'REC').status, 'cancelled');
});

test('Р3-8: простой сервиса — просроченный A3 не пропускается, а перепланируется на остаток окна', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z'); // A3 вс 16:00
  await at(s, '2026-12-06T16:30:00Z'); // вс 18:30 — 2,5 ч просрочки
  assert.equal(job(s, 'A3').status, 'scheduled');
  assert.ok(Date.parse(job(s, 'A3').send_at) >= Z('2026-12-06T16:30:00Z'));
  await s.service.processSpotDue();
  assert.equal(job(s, 'A3').status, 'sent');
});

test('Р3-9: B3 не раньше email + 6 ч — иначе пропуск', async () => {
  const s = setup({ MC_COINS: 'on' }, '2026-12-06T20:00:00Z'); // вс 22:00 → окно до пн 21:30, 20 ч → пн 18:00 ✓
  s.service.handleMcFollow(m({ first_name: 'Аня' }));
  await say(s, 'anya@mail.com');
  assert.equal(job(s, 'B3').status, 'scheduled');
  const t = setup({ MC_COINS: 'on', MC_B3_HOURS: '1' }, '2026-12-06T10:00:00Z'); // желаемо +1 ч, граница +6 ч → 18:00
  t.service.handleMcFollow(m({ first_name: 'Аня' }));
  await say(t, 'anya@mail.com');
  assert.equal(job(t, 'B3').send_at, '2026-12-06T16:00:00.000Z');
});

test('Р3-10: принудительный черновик снимается передачей диалога и истекает через 24 ч', async () => {
  let action = 'handoff';
  const ai = { configured: () => true, async decide() { return action === 'handoff' ? { action: 'handoff', reason: 'x', urgency: 'normal', reply: '' } : { action: 'reply', reply: 'בשמחה' }; } };
  const s = setup({ MC_AI: 'auto' }, '2026-12-06T09:00:00Z', { ai });
  const k = `mcforcedraft:mc:${ID}`;
  s.store.q.kvSet.run(k, '2026-12-07T09:00:00.000Z');
  await say(s, 'שאלה');
  s.now.set('2026-12-06T09:01:00Z'); await s.service.processAiDue();
  assert.equal(s.store.q.kvGet.get(k).v, '', 'передача Владу снимает флаг');
  // истечение: флаг в прошлом → обычный auto
  action = 'reply';
  const t = setup({ MC_AI: 'auto' }, '2026-12-07T10:00:00Z', { ai });
  t.store.q.kvSet.run(k, '2026-12-07T09:00:00.000Z');
  await say(t, 'שאלה');
  t.now.set('2026-12-07T10:01:00Z'); await t.service.processAiDue();
  assert.equal(t.N.drafts.length, 0); assert.equal(t.MC.sends().length, 1, 'через 24 ч — автоответ');
});

test('Р3-11: гость писал < 30 мин назад — A3 через 30 мин после его сообщения', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z'); // A3 16:00
  s.now.set('2026-12-06T13:50:00Z'); await say(s, 'תודה');
  await at(s, '2026-12-06T14:00:00Z');
  assert.equal(job(s, 'A3').status, 'scheduled'); assert.equal(job(s, 'A3').send_at, '2026-12-06T14:20:00.000Z');
  await at(s, '2026-12-06T14:20:00Z');
  assert.equal(job(s, 'A3').status, 'sent');
});

test('Р3-12: после закрытия галереи сообщение гостя не перепланирует A3/A4', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z', { closesAt: '2026-12-06T12:00:00Z' });
  s.S.st[ID] = { closesAt: '2026-12-06T12:00:00Z' };
  await at(s, '2026-12-06T14:00:00Z');
  assert.match(job(s, 'A3').reason, /gallery already closed/);
  const before = job(s, 'A4').updated_at;
  s.now.set('2026-12-06T15:00:00Z'); await say(s, 'hi');
  assert.equal(job(s, 'A4').updated_at, before, 'A4 не трогали');
});

test('Р3-14 / Р3-13: firstName — заглавная для любого алфавита, кроме иврита; новый визит отменяет A3/A4 прошлого события сразу', async () => {
  assert.equal(firstName('аня'), 'Аня'); assert.equal(firstName('éva'), 'Éva'); assert.equal(firstName('דנה'), 'דנה');
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T17:30:00Z'); // A3+ пн 12:00
  s.now.set('2026-12-07T08:00:00Z'); // пн 10:00 — новый визит
  s.service.handleSpotScan(m());
  const old = s.store.db.prepare('SELECT * FROM mc_jobs WHERE key=?').get(`spot:${ID}:ev-0612:A3`);
  assert.equal(old.status, 'cancelled'); assert.match(old.reason, /superseded by a new visit/);
  // повторный скан в тот же день регистрации — A3 не отменяется
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visit(t, '2026-12-06T10:00:00Z');
  t.now.set('2026-12-06T10:30:00Z'); t.service.handleSpotScan(m());
  assert.equal(job(t, 'A3').status, 'scheduled');
});

// ---------- раунд 4 ----------
test('Р4-1: mc-status с регистрацией ДО этого визита — не восстановление: A1n уходит, A3 не ставится; REC — тоже', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  s.S.st[ID] = { registered: true, eventId: 'ev-old', regAt: '2026-11-20T10:00:00Z', name: 'Dana', lang: 'he', closesAt: '2026-11-27T22:00:00Z' };
  await at(s, '2026-12-06T09:15:00Z');
  assert.equal(job(s, 'A1n').status, 'sent');
  assert.equal(job(s, 'A3'), undefined);
  await at(s, '2026-12-06T10:30:00Z');
  assert.equal(job(s, 'REC').status, 'skipped'); assert.equal(job(s, 'A3'), undefined);
  // регистрация в пределах визита (−5 мин от скана — запас часов) — восстанавливается
  const t = setup({}, '2026-12-06T09:00:00Z');
  t.service.handleSpotScan(m());
  t.S.st[ID] = { registered: true, eventId: 'ev-0612', regAt: '2026-12-06T08:55:00Z', name: 'Dana', lang: 'he', closesAt: '2026-12-13T22:00:00Z' };
  await at(t, '2026-12-06T09:15:00Z');
  assert.equal(job(t, 'A1n').status, 'cancelled'); assert.equal(job(t, 'A3').status, 'scheduled');
});

test('Р4-решение: A3/A3+ иначе пропускается — последняя попытка A3+ в день e1 не раньше e1 + 60 мин', async () => {
  const s = setup({}, '2026-12-04T16:50:00Z');
  await visit(s, '2026-12-04T17:00:00Z'); // пт 19:00 (шаббат), окно до сб 18:27 → A3 пропуск
  assert.equal(job(s, 'A3').status, 'skipped');
  s.now.set('2026-12-05T09:45:00Z'); // сб 11:45 гость пишет → окно до вс 11:15; e1 = вс 10:00
  await say(s, 'שבת שלום');
  const a3 = job(s, 'A3');
  assert.equal(a3.status, 'scheduled'); assert.equal(a3.send_at, '2026-12-06T09:00:00.000Z', 'вс 11:00 = e1 + 60 мин');
  assert.equal(a3.reason, 'A3+ on e1 day (last attempt)'); assert.equal(JSON.parse(a3.meta).plus, true);
});

test('Р4-3 / Р5-1: A3+ после e1 — регистрация 23:50 → e1 пн 11:50 → A3+ 12:35 (e1 + 15 + 30 позже, чем e1 + 30)', async () => {
  assert.equal(e1AtFor(Z('2026-12-06T21:50:00Z')), Z('2026-12-07T09:50:00Z'));
  const s = setup({}, '2026-12-06T21:40:00Z');
  await visit(s, '2026-12-06T21:50:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-07T10:35:00.000Z');
});

test('Р4-4: между серверными сообщениями одного контакта ≥ 3 ч (B3 и A3 разных воронок вместе)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z'); // A3 14:00
  s.store.q.jobAdd.run({ key: `follow:${ID}:B3`, mc: ID, step: 'B3', status: 'scheduled', send_at: '2026-12-06T13:00:00.000Z', desired_at: '2026-12-06T13:00:00.000Z', reason: 'test', meta: null, now: '2026-12-06T09:00:00.000Z' });
  const b3 = s.store.q.jobGet.get(`follow:${ID}:B3`);
  s.store.q.jobDone.run('sent', null, null, '2026-12-06T13:00:00.000Z', '2026-12-06T13:00:00.000Z', b3.id);
  await at(s, '2026-12-06T14:00:00Z');
  assert.equal(job(s, 'A3').status, 'scheduled'); assert.equal(job(s, 'A3').send_at, '2026-12-06T16:00:00.000Z');
  await at(s, '2026-12-06T16:00:00Z');
  assert.equal(job(s, 'A3').status, 'sent');
});

test('Р4-5: день события из eventId (YYYY-MM-DD-точка), иначе день регистрации', () => {
  assert.equal(eventDayOf('2026-12-06-cafe-amira'), '2026-12-06'); assert.equal(eventDayOf('ev-0612'), null);
  const reg = Z('2026-12-06T22:30:00Z'); // пн 00:30 — событие было в воскресенье
  assert.equal(e1DayFor(reg, { eventDay: '2026-12-06' }), '2026-12-07', 'max(пн 10:00, рег + 12 ч = пн 12:30) → пн');
  assert.equal(e1DayFor(reg), '2026-12-08', 'по дню регистрации (пн) → вт 10:00');
});

test('Р4-6: в on A4 требует реально отправленного A3; в dry ответ гостя — без Telegram и без принудительного черновика', async () => {
  const s = setup({ MC_SPOT: 'dry' }, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T14:00:00Z');
  assert.equal(job(s, 'A3').status, 'dry');
  s.cfg.MC.spot.mode = 'on'; // переключили на on между A3 и A4
  await at(s, '2026-12-07T08:45:00Z');
  assert.equal(job(s, 'A4').status, 'skipped'); assert.match(job(s, 'A4').reason, /A3 not sent \(dry\)/);

  const d = setup({ MC_SPOT: 'dry' }, '2026-12-06T09:00:00Z');
  await visit(d, '2026-12-06T10:00:00Z');
  await at(d, '2026-12-06T14:00:00Z');
  await at(d, '2026-12-07T08:45:00Z');
  assert.equal(job(d, 'A4').status, 'dry');
  d.now.set('2026-12-07T09:00:00Z');
  await say(d, 'כן');
  assert.ok(!d.N.tg.some((x) => /Spot guest replied/.test(x)));
  assert.ok(!(d.store.q.kvGet.get(`mcforcedraft:mc:${ID}`) || {}).v);
});

// ---------- раунд 5 ----------
test('Р5-1: оценка писем цепочки (как spotChain due) и границы DM = письмо + 15 + 30 мин; день e3', () => {
  // событие вс 6.12, регистрация 12:00, галерея до пн 14.12 00:00
  const t = spotChainTimes({ regMs: Z('2026-12-06T10:00:00Z'), eventDay: '2026-12-06', closesAt: '2026-12-13T22:00:00Z' });
  assert.equal(t.e1, Z('2026-12-07T08:00:00Z'), 'e1 пн 10:00');
  assert.equal(t.e2, Z('2026-12-09T08:00:00Z'), 'e2 ср 10:00 (день 3, ≥ e1 + 40 ч)');
  assert.equal(t.e3, Z('2026-12-13T08:00:00Z'), 'e3: ≥ сб 12.12 00:00 → шаббат → вс 13.12 10:00');
  assert.deepEqual(chainBounds(t), [{ ymd: '2026-12-07', notBefore: '10:45' }, { ymd: '2026-12-09', notBefore: '10:45' }, { ymd: '2026-12-13', notBefore: '10:45' }]);
  // отказ от писем — e2 нет; отдельный минимум позже — побеждает
  const o = spotChainTimes({ regMs: Z('2026-12-06T10:00:00Z'), eventDay: '2026-12-06', closesAt: '2026-12-13T22:00:00Z', optOut: true });
  assert.equal(o.e2, null);
  assert.deepEqual(chainBounds(t, { extra: [{ ymd: '2026-12-07', notBefore: '12:00' }] })[0], { ymd: '2026-12-07', notBefore: '12:00' });
  // в день e3 DM до 10:45 нельзя: A4 желаемо вс 13.12 10:30 → раньше (сб 20:00+ вне часов) → пт 13:59
  assert.equal(slotFor(Z('2026-12-13T08:30:00Z'), { tz: 'Asia/Jerusalem', dir: 'back', e1: chainBounds(t) }).at, Z('2026-12-11T11:59:00Z'));
});

test('Р5-1: регистрация пн 00:20 на событие вс → A3 не раньше e1 + 45 (e1 = пн 12:20 → A3 13:05)', async () => {
  const s = setup({}, '2026-12-06T22:00:00Z');
  await visit(s, '2026-12-06T22:20:00Z', { eventId: '2026-12-06-cafe' });
  assert.equal(job(s, 'A3').send_at, '2026-12-07T11:05:00.000Z');
});

test('Р5-1: A4, перенесённый сообщениями гостя на день e2, — не раньше e2 + 45', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z'); // e1 пн 10:00, e2 ср 10:00
  await at(s, '2026-12-06T14:00:00Z'); // A3 отправлен
  s.now.set('2026-12-06T15:00:00Z'); await say(s, 'תודה');
  s.now.set('2026-12-07T10:00:00Z'); await say(s, 'עוד שאלה');
  s.now.set('2026-12-08T09:45:00Z'); await say(s, 'ואחרונה'); // вт 11:45 → окно до ср 11:15 → желаемо ср 10:30 < 10:45
  assert.equal(job(s, 'A4').send_at, '2026-12-08T17:59:00.000Z', 'ср 10:30 нельзя (e2 + 45 = 10:45) → вт 19:59');
  s.now.set('2026-12-08T10:10:00Z'); await say(s, 'ok'); // вт 12:10 → желаемо ср 10:55 ≥ 10:45
  assert.equal(job(s, 'A4').send_at, '2026-12-09T08:55:00.000Z');
});

test('Р5-1: d0 — A3 не ближе 30 мин после письма d0 (T_reg + 5 мин): во всех сценариях ≥ T_reg + 35 мин', async () => {
  for (const [start, reg] of [['2026-12-04T10:00:00Z', '2026-12-04T11:20:00Z'], ['2026-12-06T09:00:00Z', '2026-12-06T15:00:00Z'], ['2026-12-06T09:00:00Z', '2026-12-06T10:00:00Z']]) {
    const s = setup({}, start);
    await visit(s, reg);
    assert.ok(Date.parse(job(s, 'A3').send_at) - Z(reg) >= 35 * M, `${reg}: ${job(s, 'A3').send_at}`);
  }
});

test('Р5-2: скан Spot отменяет B3; B3 гостю Spot (скан за 7 дней) не уходит', async () => {
  const s = setup({ MC_COINS: 'on' }, '2026-12-06T10:00:00Z');
  s.service.handleMcFollow(m({ first_name: 'Аня' }));
  await say(s, 'anya@mail.com');
  assert.equal(job(s, 'B3').status, 'scheduled');
  s.now.set('2026-12-06T12:00:00Z'); s.service.handleSpotScan(m());
  assert.equal(job(s, 'B3').status, 'cancelled');
  // скан был, B3 поставлен позже (теоретически) — runJob всё равно не шлёт
  const t = setup({ MC_COINS: 'on' }, '2026-12-06T10:00:00Z');
  t.service.handleMcFollow(m({ first_name: 'Аня' }));
  await say(t, 'anya@mail.com');
  t.store.q.spotScan.run({ mc: ID, at: '2026-12-06T11:00:00.000Z' });
  await at(t, job(t, 'B3').send_at);
  assert.equal(job(t, 'B3').status, 'cancelled'); assert.match(job(t, 'B3').reason, /SPOT50/);
});

test('Р5-3: в режиме on пауза 3 ч считает только отправленные (dry не влияет)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visit(s, '2026-12-06T10:00:00Z');
  s.store.q.jobAdd.run({ key: `follow:${ID}:B3`, mc: ID, step: 'B3', status: 'scheduled', send_at: '2026-12-06T13:00:00.000Z', desired_at: '2026-12-06T13:00:00.000Z', reason: 't', meta: null, now: '2026-12-06T09:00:00.000Z' });
  const b3 = s.store.q.jobGet.get(`follow:${ID}:B3`);
  s.store.q.jobDone.run('dry', null, null, '2026-12-06T13:00:00.000Z', '2026-12-06T13:00:00.000Z', b3.id);
  await at(s, '2026-12-06T14:00:00Z');
  assert.equal(job(s, 'A3').status, 'sent');
});

test('Р5-4: Telegram — «Draft only» только в режиме черновика; MC_AI=off → «AI off — reply manually»', async () => {
  const run = async (env) => {
    const s = setup(env, '2026-12-06T09:00:00Z');
    await visit(s, '2026-12-06T10:00:00Z');
    await at(s, '2026-12-06T14:00:00Z');
    await at(s, '2026-12-07T08:45:00Z');
    s.now.set('2026-12-07T09:00:00Z'); await say(s, 'כן');
    return s.N.tg.find((x) => /Spot guest replied/.test(x));
  };
  assert.match(await run({ MC_AI: 'off' }), /AI off — reply manually/);
  assert.match(await run({ MC_AI: 'draft' }), /Draft only \(no auto-reply\)/);
  assert.match(await run({ MC_AI: 'auto' }), /Draft only/);
});

// ---------- раунд 6: A4 никогда не в день A3, поиск в обе стороны внутри окна ----------
async function visitAt(s, scanZ, clickZ, regZ, o = {}) {
  s.now.set(scanZ); s.service.handleSpotScan(m());
  s.now.set(clickZ); s.service.handleSpotClick(m());
  s.now.set(regZ);
  return s.service.handleSpotRegistered(reg({ regAt: regZ, ...o }));
}

test('Р6: рег вс 12:00, click 11:55 → A3 вс 16:00, A4 пн 10:45 (в интервале 10:45–11:10, не вечером вс)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-06T14:00:00.000Z');
  const a4 = Date.parse(job(s, 'A4').send_at);
  assert.ok(a4 >= Z('2026-12-07T08:45:00Z') && a4 <= Z('2026-12-07T09:10:00Z'), job(s, 'A4').send_at);
  await at(s, '2026-12-06T14:00:00Z');
  assert.equal(job(s, 'A4').send_at, '2026-12-07T08:45:00.000Z', 'после фактической отправки A3 — то же');
});

test('Р6: рег вс 17:00 → A3 вс 19:59, A4 пн 15:42 (позднее ≤ windowEnd − 45)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T14:55:00Z', '2026-12-06T14:57:00Z', '2026-12-06T15:00:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-06T17:59:00.000Z');
  assert.equal(job(s, 'A4').send_at, '2026-12-07T13:42:00.000Z');
});

test('Р6: рег вс 19:30 → A3+ пн 12:00, A4 нет', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T17:25:00Z', '2026-12-06T17:27:00Z', '2026-12-06T17:30:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-07T10:00:00.000Z'); assert.equal(JSON.parse(job(s, 'A3').meta).plus, true);
  assert.equal(job(s, 'A4').status, 'skipped');
});

test('Р6: A4 не помещается в окно вне дня A3 → A3 в тот же день как A3+ (с вопросом), A4 нет', async () => {
  const s = setup({}, '2026-12-06T06:50:00Z');
  await visitAt(s, '2026-12-06T06:55:00Z', '2026-12-06T07:00:00Z', '2026-12-06T10:00:00Z'); // click вс 09:00 → окно до пн 08:30
  assert.equal(job(s, 'A3').send_at, '2026-12-06T14:00:00.000Z');
  assert.equal(JSON.parse(job(s, 'A3').meta).plus, true); assert.match(job(s, 'A3').reason, /A4 would not fit/);
  assert.match(job(s, 'A4').reason, /A3\+ carries/);
});

test('Р6: перенос A4 сообщением гостя — те же правила, не в день отправленного A3', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T14:00:00Z'); // A3 отправлен вс 16:00
  s.now.set('2026-12-06T17:00:00Z'); await say(s, 'תודה רבה'); // вс 19:00 → окно до пн 18:30 → желаемо пн 17:45
  assert.equal(job(s, 'A4').send_at, '2026-12-07T15:45:00.000Z');
  // pure: если окно позволяет только вечер дня A3 и утро до границы — A4 пропуск, а не вс 19:59
  assert.ok(T_ymd(job(s, 'A4').send_at) !== '2026-12-06');
});
function T_ymd(isoS) { return new Date(Date.parse(isoS) + 2 * H).toISOString().slice(0, 10); }
