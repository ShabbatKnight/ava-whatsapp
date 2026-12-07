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
const { slotFor, pickSlot, createSpotApi, closeDate, firstName, rtlLines, eventDayOf, spotChainTimes } = require('../server/mcSpot');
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

test('slotFor: окно, нижняя граница, направления', () => {
  const d = Z('2026-12-06T19:30:00Z');
  const o = { ...TZ, shabbat: false };
  assert.deepEqual(slotFor(d, { ...o, windowEndMs: Z('2026-12-07T07:00:00Z') }), { at: Z('2026-12-06T17:59:00Z'), how: 'earlier' });
  assert.ok(/no allowed time/.test(slotFor(d, { ...o, windowEndMs: Z('2026-12-07T07:00:00Z'), floorMs: Z('2026-12-06T18:30:00Z') }).skip));
  assert.ok(slotFor(d, { ...o, dir: 'forward', windowEndMs: Z('2026-12-07T07:00:00Z') }).skip, 'только вперёд — не помещается');
  assert.equal(slotFor(Z('2026-12-07T07:30:00Z'), { ...o, dir: 'back' }).at, Z('2026-12-06T17:59:00Z'));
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
});

test('config: MC_SPOT off; A1i 60 мин незарегистрированным; пять правил: часы, окно − 15, 30 мин; удалённые частные минимумы', () => {
  const c = loadConfig({}).MC.spot;
  assert.equal(c.mode, 'off');
  assert.deepEqual([c.introMin, c.introUrl, c.introFor, c.giftHours, c.a3Hours, c.a4BeforeDeadlineMin, c.a4DeadlineMarginMin, c.hours, c.visitHours, c.marginMin, c.gapMin, c.chainBatchMin, c.recoverMin],
    [60, 'https://www.instagram.com/reel/DdUUeIlAeRx/', 'unregistered', 24, 4, 75, 30, '10:00-20:00', '09:00-22:00', 15, 30, 15, 90]);
  assert.equal(loadConfig({ MC_SPOT_INTRO_FOR: 'all' }).MC.spot.introFor, 'all');
  for (const k of ['a3MinHours', 'a3FriMin', 'a3AfterInMin', 'a3AfterVisitMin', 'introGapMin', 'a4EndMarginMin', 'a4gBeforeEndMin', 'gapHours', 'msgGapHours', 'e1A3', 'e1GapMin', 'e1LastMin', 'chainGapMin', 'windowSafetyMin']) assert.equal(c[k], undefined, `${k} удалён`);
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

test('A1i «знакомство»: скан + 60 мин, только незарегистрированным (раздел 20), без кнопки — ссылка последней строкой, раз на визит', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  s.now.set('2026-12-06T09:02:00Z'); s.service.handleSpotClick(m());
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

test('сценарий: рег вс 19:30 → A3 пн 10:45 (e1 10:00 + 15 + 30; дедлайн сегодня 19:30 — «до сегодня»), A4 нет (окно до пн 19:12, следующий день после A3 — вне окна)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T17:25:00Z', '2026-12-06T17:27:00Z', '2026-12-06T17:30:00Z');
  assert.equal(job(s, 'A3').send_at, '2026-12-07T08:45:00.000Z');
  assert.equal(job(s, 'A4').status, 'skipped');
  await at(s, '2026-12-07T08:45:00Z');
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
  // giftDeadline пн 18:00 → A4 желаемо 16:45, окно до пн 11:40 (нажатие 11:55 + 24 ч − 15) → ближайшее — 11:40 (e1 10:00 + 15 + 30 = 10:45 раньше) → 6 ч 20 мин → «6»
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z', { giftDeadline: '2026-12-07T16:00:00Z' });
  assert.equal(job(s, 'A4').send_at, '2026-12-07T09:40:00.000Z');
  await at(s, '2026-12-06T14:00:00Z');
  assert.match(s.MC.texts().at(-1), /עד מחר ב-18:00/);
  await at(s, '2026-12-07T09:40:00Z');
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

test('перенос A3: правило 3 (сообщение гостя), mc-status недоступен, правило 4 (другое сообщение), простой — пересчёт той же процедурой, дедлайн тот же', async () => {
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
  // правило 4: другое серверное сообщение ушло в 15:45 → A3 16:00 переносится на 16:15
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(t, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  t.store.q.jobAdd.run({ key: `follow:${ID}:B3`, mc: ID, step: 'B3', status: 'scheduled', send_at: '2026-12-06T13:45:00.000Z', desired_at: '2026-12-06T13:45:00.000Z', reason: 't', meta: null, now: '2026-12-06T09:00:00.000Z' });
  t.store.q.jobDone.run('sent', null, null, '2026-12-06T13:45:00.000Z', '2026-12-06T13:45:00.000Z', t.store.q.jobGet.get(`follow:${ID}:B3`).id);
  await at(t, '2026-12-06T14:00:00Z');
  assert.equal(job(t, 'A3').send_at, '2026-12-06T14:15:00.000Z'); assert.equal(job(t, 'A3').status, 'scheduled');
  // простой: A3 просрочен на 2,5 ч, сейчас (18:30) пять правил выполняются — уходит сразу (ближайшее разрешённое)
  const u = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(u, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(u, '2026-12-06T16:30:00Z');
  assert.equal(job(u, 'A3').status, 'sent'); assert.equal(job(u, 'A3').sent_at, '2026-12-06T16:30:00.000Z');
  // простой до 21:00 (вне часов) → пн, ближайшее разрешённое на следующий день
  const w = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(w, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(w, '2026-12-06T19:00:00Z');
  assert.equal(job(w, 'A3').status, 'scheduled'); assert.equal(job(w, 'A3').send_at, '2026-12-07T08:45:00.000Z', 'пн 10:45 (e1 10:00 + 15 + 30)');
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
  assert.deepEqual(['A1i', 'A3', 'A4'].map((x) => job(d, x).status), ['cancelled', 'dry', 'dry'], 'A1i — только незарегистрированным');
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
  assert.equal(h.version, require('../package.json').version); assert.equal(h.mcSpot.mode, 'on'); assert.equal(h.mcSpot.introUrl, true);
  assert.equal(h.mcSpot.last30d.scans, 1); assert.equal(h.mcSpot.last30d.registered, 1); assert.equal(h.mcSpot.last30d.jobs.A1i.cancelled, 1, 'зарегистрирован — A1i отменён'); assert.equal(h.mcSpot.introFor, 'unregistered');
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

test('A4g: напоминание о дедлайне не помещается → слот A4g (как можно позже в окне); при отправке claimed → A4g, не claimed после дедлайна → пропуск', async () => {
  const mk = async () => {
    const s = setup({}, '2026-12-06T09:00:00Z');
    await visitAt(s, '2026-12-06T17:25:00Z', '2026-12-06T17:27:00Z', '2026-12-06T17:30:00Z'); // вс 19:30 → A3 пн, дедлайн пн 19:30
    assert.equal(job(s, 'A4').status, 'skipped', 'до сообщения гостя окно кончается в пн');
    await at(s, '2026-12-07T10:00:00Z');
    s.now.set('2026-12-07T13:00:00Z'); await say(s, 'תודה'); // пн 15:00 → окно до вт 14:30
    assert.equal(job(s, 'A4').status, 'scheduled'); assert.equal(job(s, 'A4').send_at, '2026-12-08T12:45:00.000Z', 'вт 14:45 = как можно позже в окне (windowEnd)');
    assert.match(job(s, 'A4').reason, /A4g slot/);
    return s;
  };
  const c = await mk(); c.S.st[ID] = { claimed: true };
  await at(c, '2026-12-08T12:45:00Z');
  assert.equal(job(c, 'A4').status, 'sent'); assert.equal(job(c, 'A4').variant, 'a4g:claimed');
  const n = await mk();
  await at(n, '2026-12-08T12:45:00Z');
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
test('Р11-1: простой 15:00–20:30 и mc-status недоступен 12:10–22:10 — A3 всё равно уходит (пн 10:45)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z'); // A3 вс 16:00
  await at2(s, '2026-12-06T18:30:00Z'); // сервис не работал до 20:30 → пн 10:45 (e1 10:00 + 15 + 30; окно до 11:40)
  assert.equal(job(s, 'A3').send_at, '2026-12-07T08:45:00.000Z');
  await at2(s, '2026-12-07T08:45:00Z');
  assert.equal(job(s, 'A3').status, 'sent');
  const u = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(u, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  u.S.fail = true;
  let guard = 0;
  while (job(u, 'A3').status === 'scheduled' && Date.parse(job(u, 'A3').send_at) < Z('2026-12-06T20:10:00Z') && guard++ < 100) await at2(u, job(u, 'A3').send_at);
  assert.equal(job(u, 'A3').send_at, '2026-12-07T08:45:00.000Z', 'повторы до 20:00, затем пн 10:45');
  u.S.fail = false;
  await at2(u, '2026-12-07T08:45:00Z');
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

test('Р11-5: MC_COINS=off — сторис: спасибо без вопроса о почте, Telegram ⏸', async () => {
  const s = setup({ MC_COINS: 'off' }, '2026-12-06T09:00:00Z');
  await s.service.handleMcStory(m({ first_name: 'Аня' }));
  assert.equal(s.MC.texts().at(-1), 'Спасибо, что отметили AVA в сторис! 🤍\nAVA');
  assert.ok(s.N.tg.some((x) => /NOT awarded<\/b> \(MC_COINS=off\)/.test(x)));
});

// ---------- раунд 12 ----------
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
test('A1i: регистрации нет — сначала mc-status (REC): восстановлена → A1i не уходит (только незарегистрированным); при INTRO_FOR=all — правило 4 к d0', async () => {
  // нажал 20:35, уведомление о регистрации 20:50 потерялось → A1i 21:31 восстанавливает регистрацию и не уходит
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.now.set('2026-12-06T18:31:00Z'); s.service.handleSpotScan(m());
  s.now.set('2026-12-06T18:35:00Z'); s.service.handleSpotClick(m());
  s.S.st[ID] = { registered: true, eventId: 'ev-0612', regAt: '2026-12-06T18:50:00Z', name: 'Dana', lang: 'he', galleryUrl: 'https://spot.anivea.com/spot/g/ev-0612?t=x', closesAt: '2026-12-13T22:00:00Z' };
  await at(s, '2026-12-06T19:31:00Z');
  assert.equal(job(s, 'A1i').status, 'skipped'); assert.match(job(s, 'A1i').reason, /only for unregistered/); assert.equal(job(s, 'A3').status, 'scheduled');
  assert.equal(job(s, 'REC').status, 'cancelled', 'REC уже не нужен');
  assert.equal(s.MC.sends().length, 0);
  // INTRO_FOR=all, без нажатия: регистрация 09:58 потерялась, A1i 10:00 → mc-status → d0 10:03 ближе 30 мин → перенос на 10:33
  const t = setup({ MC_SPOT_INTRO_FOR: 'all' }, '2026-12-06T07:00:00Z');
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
test('Р14-3: /mc/spot/registered отдаёт lastDmAt (A1i ушёл 16:31, рег 16:40); A1i у зарегистрированного отменяется; при INTRO_FOR=all — ≥ d0 + 30', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.now.set('2026-12-06T13:31:00Z'); s.service.handleSpotScan(m()); // 15:31
  await at(s, '2026-12-06T14:31:00Z'); // A1i 16:31
  assert.equal(job(s, 'A1i').status, 'sent');
  s.now.set('2026-12-06T14:40:00Z');
  const r = s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T14:40:00Z' }));
  assert.equal(r.json.lastDmAt, '2026-12-06T14:31:00.000Z');
  const d = setup({}, '2026-12-06T09:00:00Z');
  d.now.set('2026-12-06T10:00:00Z'); d.service.handleSpotScan(m());
  d.now.set('2026-12-06T10:45:00Z'); d.service.handleSpotRegistered(reg({ regAt: '2026-12-06T10:45:00Z' }));
  assert.equal(job(d, 'A1i').status, 'cancelled');
  const t = setup({ MC_SPOT_INTRO_FOR: 'all' }, '2026-12-06T09:00:00Z');
  t.now.set('2026-12-06T10:00:00Z'); t.service.handleSpotScan(m()); // A1i 13:00
  t.now.set('2026-12-06T10:45:00Z');
  const r2 = t.service.handleSpotRegistered(reg({ regAt: '2026-12-06T10:45:00Z' })); // d0 12:50 → A1i 13:00 ближе 30 мин → при отправке 13:20
  assert.equal(r2.json.lastDmAt, null);
  await at(t, '2026-12-06T11:00:00Z');
  assert.equal(job(t, 'A1i').status, 'scheduled'); assert.equal(job(t, 'A1i').send_at, '2026-12-06T11:20:00.000Z');
  await at(t, '2026-12-06T11:20:00Z');
  assert.equal(job(t, 'A1i').status, 'sent');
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

// ---------- раунд 15: пять правил (раздел 20) ----------
test('pickSlot: ближайшее в обе стороны (при равенстве — позднее), вперёд; по минутам', () => {
  const iv = [[Z('2026-12-06T08:00:00Z'), Z('2026-12-06T09:00:00Z')], [Z('2026-12-06T11:00:00Z'), Z('2026-12-06T12:00:00Z')]];
  assert.deepEqual(pickSlot(iv, Z('2026-12-06T08:30:00Z')), { at: Z('2026-12-06T08:30:00Z'), how: 'desired' });
  assert.deepEqual(pickSlot(iv, Z('2026-12-06T09:40:00Z')), { at: Z('2026-12-06T09:00:00Z'), how: 'earlier' });
  assert.deepEqual(pickSlot(iv, Z('2026-12-06T10:00:00Z')), { at: Z('2026-12-06T11:00:00Z'), how: 'later' }, 'равенство — позднее');
  assert.deepEqual(pickSlot(iv, Z('2026-12-06T09:40:00Z'), 'forward'), { at: Z('2026-12-06T11:00:00Z'), how: 'later' });
  assert.equal(pickSlot(iv, Z('2026-12-06T12:30:00Z'), 'forward'), null);
  assert.equal(pickSlot([], 0), null);
  assert.equal(pickSlot(iv, Z('2026-12-06T08:30:20Z')).at, Z('2026-12-06T08:31:00Z'), 'секунды — вверх до минуты');
});

test('пять правил: 1) часы, 2) окно 24 ч − 15 мин, 3) ≥ 30 мин после действия, 4) ≥ 30 мин к письмам и DM, 5) A3 и A4 в разные дни', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z'); // вс, нажатие 11:55, рег 12:00
  const A = s.service.spotInspect();
  s.now.set('2026-12-06T10:00:00Z');
  const ivs = A.allowed(ID, 'A3', { exceptId: job(s, 'A3').id });
  const ok = (t) => ivs.some(([a, b]) => Z(t) >= a && Z(t) <= b);
  assert.ok(ok('2026-12-06T14:00:00Z'), 'вс 16:00 — да');
  assert.ok(!ok('2026-12-06T18:00:00Z'), '1) вс 20:00 — вне часов'); assert.ok(ok('2026-12-06T17:59:00Z'));
  assert.ok(!ok('2026-12-07T09:41:00Z'), '2) пн 11:41 > нажатие + 24 ч − 15 мин'); assert.ok(ok('2026-12-07T09:40:00Z'));
  assert.ok(!ok('2026-12-06T10:24:00Z'), '3) нажатие 11:55 + 30 = 12:25'); assert.ok(ok('2026-12-06T10:35:00Z'));
  assert.ok(!ok('2026-12-06T10:34:00Z'), '4) d0 12:05 + 30 = 12:35');
  assert.ok(!ok('2026-12-07T08:44:00Z'), '4) e1 пн 10:00 + 15 + 30 = 10:45'); assert.ok(ok('2026-12-07T08:45:00Z'));
  await at(s, '2026-12-06T14:00:00Z'); // A3 ушёл вс 16:00
  const iv4 = A.allowed(ID, 'A4', { exceptId: job(s, 'A4').id, a3At: Z('2026-12-06T14:00:00Z') });
  assert.ok(iv4.every(([a]) => a >= Z('2026-12-06T22:00:00Z')), '5) A4 — только со следующего дня');
  assert.deepEqual(A.messages(ID, 'A4', job(s, 'A4').id).map((x) => x[2]).sort(), ['A3', 'd0', 'e1', 'e2', 'e3']);
});

test('A1i: только если к отправке нет регистрации этого визита; MC_SPOT_INTRO_FOR=all — всем, с правилом 4', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  s.now.set('2026-12-06T09:30:00Z'); s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T09:30:00Z' }));
  assert.equal(job(s, 'A1i').status, 'cancelled');
  const t = setup({ MC_SPOT_INTRO_FOR: 'all' }, '2026-12-06T09:00:00Z');
  t.service.handleSpotScan(m());
  t.now.set('2026-12-06T09:30:00Z'); t.service.handleSpotRegistered(reg({ regAt: '2026-12-06T09:30:00Z' })); // d0 11:35
  await at(t, '2026-12-06T10:00:00Z'); // A1i 12:00, d0 11:35 — ближе 30 мин → 12:05
  assert.equal(job(t, 'A1i').status, 'scheduled'); assert.equal(job(t, 'A1i').send_at, '2026-12-06T10:05:00.000Z');
  await at(t, '2026-12-06T10:05:00Z');
  assert.equal(job(t, 'A1i').status, 'sent');
});

// Сетка: все дни недели × время регистрации × задержка скан → регистрация; для каждого отправленного DM — проверка пяти правил.
async function simulate(scanMs, delayMin, env = {}) {
  const s = setup(env, iso0(scanMs));
  const closesAt = iso0(scanMs + 7 * 24 * H);
  s.S.st[ID] = { closesAt };
  const evDay = new Date(scanMs + 2 * H).toISOString().slice(0, 10); // по Израилю (UTC+2) — день скана
  const ymdIL = (t) => new Date(t + 2 * H).toISOString().slice(0, 10);
  s.service.handleSpotScan(m());
  s.now.set(iso0(scanMs + 2 * M)); s.service.handleSpotClick(m());
  const regMs = delayMin == null ? null : scanMs + delayMin * M;
  let regDone = regMs == null;
  let lastDmAt = null;
  for (let i = 0; i < 300; i++) {
    const next = s.store.db.prepare("SELECT MIN(send_at) t FROM mc_jobs WHERE status='scheduled'").get().t;
    const t = next ? Z(next) : Infinity;
    if (!regDone && regMs <= t) {
      s.now.set(iso0(Math.max(regMs, s.now())));
      const rr = s.service.handleSpotRegistered(reg({ eventId: `${ymdIL(scanMs)}-cafe`, regAt: iso0(regMs), closesAt }));
      lastDmAt = rr.json.lastDmAt; if (rr.done) await rr.done; // A2r (MC_SPOT_CONFIRM=on) — сразу
      regDone = true; continue;
    }
    if (!Number.isFinite(t)) break;
    s.now.set(iso0(Math.max(t, s.now()))); await s.service.processSpotDue();
  }
  void evDay;
  const sent = s.store.db.prepare("SELECT step, sent_at FROM mc_jobs WHERE status='sent' ORDER BY sent_at").all().map((j) => ({ step: j.step, at: Z(j.sent_at) }));
  return { s, sent, scanMs, clickMs: scanMs + 2 * M, regMs, lastDmAt, closesAt, ymdIL };
}
const iso0 = (t) => new Date(t).toISOString();
function checkFiveRules(r) {
  const errs = [];
  const local = (t) => { const d = new Date(t + 2 * H); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
  const actions = [r.scanMs, r.clickMs];
  const others = [];
  if (r.regMs != null) {
    const dmBefore = r.sent.filter((x) => x.at <= r.regMs && x.step !== 'A2r').map((x) => x.at); // A2r d0 не сдвигает
    const d0 = Math.max(r.regMs + 5 * M, dmBefore.length ? Math.max(...dmBefore) + 30 * M : 0);
    others.push(['d0', d0, d0]);
    const c = spotChainTimes({ regMs: r.regMs, eventDay: r.ymdIL(r.scanMs), closesAt: r.closesAt, tz: 'Asia/Jerusalem' });
    for (const k of ['e1', 'e2', 'e3']) if (c[k] != null) others.push([k, c[k], c[k] + 15 * M]);
  }
  for (const x of r.sent) {
    const tag = `${x.step} ${iso0(x.at)}`;
    const lm = local(x.at);
    if (x.step === 'A2r') { // мгновенный ответ: только окно 24 ч (правило 2) и «сразу после регистрации»
      const last = Math.max(...actions.filter((a) => a <= x.at));
      if (x.at > last + 24 * H - 5 * M) errs.push(`${tag}: 2) окно`);
      if (r.regMs == null || x.at < r.regMs || x.at > r.regMs + M) errs.push(`${tag}: не сразу после регистрации`);
      continue;
    }
    if (x.step === 'A1i') { if (lm < 9 * 60 || lm >= 22 * 60 || r.ymdIL(x.at) !== r.ymdIL(r.scanMs)) errs.push(`${tag}: 1) часы/день визита`); } else if (lm < 10 * 60 || lm >= 20 * 60) errs.push(`${tag}: 1) часы`);
    const last = Math.max(...actions.filter((a) => a <= x.at));
    if (x.at > last + 24 * H - 15 * M) errs.push(`${tag}: 2) окно`);
    if (x.at < last + 30 * M) errs.push(`${tag}: 3) < 30 мин после действия`);
    // в том числе A2r, уже отправленный к этому моменту (A2r позже — мгновенный ответ, правило 4 к нему не применяется)
    for (const y of r.sent) if (y !== x && !(y.step === 'A2r' && y.at > x.at) && Math.abs(y.at - x.at) < 30 * M) errs.push(`${tag}: 4) рядом ${y.step}`);
    for (const [k, a, b] of others) if (x.at > a - 30 * M && x.at < b + 30 * M) errs.push(`${tag}: 4) рядом ${k} ${iso0(a)}`);
  }
  const a3 = r.sent.find((x) => x.step === 'A3'); const a4 = r.sent.find((x) => x.step === 'A4');
  if (a3 && a4 && r.ymdIL(a3.at) >= r.ymdIL(a4.at)) errs.push('5) A3 и A4 в один день / A4 раньше');
  return errs;
}

test('сетка: 7 дней × 10 времён регистрации × 4 задержки (и без регистрации) — каждое отправленное DM соблюдает пять правил', async () => {
  const times = ['08:30', '10:00', '11:30', '12:00', '14:30', '17:00', '19:00', '19:30', '21:00', '23:50'];
  const delays = [3, 20, 70, null];
  let n = 0; const stat = { A1i: 0, A3: 0, A4: 0, reg: 0 };
  for (let d = 0; d < 7; d++) {
    for (const hm of times) {
      for (const delay of delays) {
        const [h, mm] = hm.split(':').map(Number);
        const regLocal = Z(`2026-12-${String(6 + d).padStart(2, '0')}T00:00:00Z`) - 2 * H + (h * 60 + mm) * M; // время регистрации по Израилю
        const scanMs = regLocal - (delay == null ? 5 : delay) * M;
        const r = await simulate(scanMs, delay);
        const errs = checkFiveRules(r);
        assert.deepEqual(errs, [], `день ${d} ${hm} задержка ${delay}: ${errs.join('; ')}`);
        n++; if (delay != null) stat.reg++;
        for (const x of r.sent) stat[x.step]++;
        r.s.store.close();
      }
    }
  }
  assert.equal(n, 280);
  assert.ok(stat.A3 >= stat.reg * 0.8, `A3 ушёл у ${stat.A3} из ${stat.reg}`);
  assert.ok(stat.A1i > 0 && stat.A4 > 0, JSON.stringify(stat));
  if (process.env.GRID_STATS) console.log('grid', JSON.stringify(stat));
});

// ---------- раунд 16 ----------
test('Р16-1: пара — согласия второй почты не сливаются с первой; решает mc-status; её e2 — по её согласию; prev_marketing — от первой', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z'); // первая: marketing, без отказа
  s.now.set('2026-12-06T10:20:00Z');
  s.service.handleSpotRegistered(reg({ name: 'Rina', regAt: '2026-12-06T10:20:00Z', emailOptOut: true, marketing: false })); // вторая: отказ
  let row = s.store.q.spotGet.get(ID);
  assert.equal(row.email_opt_out, 0); assert.equal(row.marketing, 1, 'согласия первой регистрации');
  assert.equal(row.last_opt, 1); assert.equal(row.last_marketing, 0);
  assert.equal(job(s, 'A4').status, 'scheduled', 'A4 по первой регистрации');
  // правило 4: письма второй почты — без e2 (отказ), первой — с e2
  const msgs = s.service.spotInspect().messages(ID, 'A4', job(s, 'A4').id).map((x) => x[2]);
  assert.equal(msgs.filter((x) => x === 'e2').length, 1, 'e2 только у первой почты');
  assert.equal(msgs.filter((x) => x === 'e1').length, 2);
  // при отправке решает mc-status (Spot отвечает по владельцу mc): отказ → A3 без подарка
  s.S.st[ID] = { emailOptOut: true };
  await at(s, '2026-12-06T14:00:00Z');
  assert.doesNotMatch(s.MC.texts().at(-1), /₪50/); assert.match(job(s, 'A3').variant, /optout/);
  // mc-status: emailOptOut=false перекрывает сохранённый отказ
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(t, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  t.store.db.prepare('UPDATE mc_spot SET email_opt_out=1 WHERE mc=?').run(ID);
  t.S.st[ID] = { emailOptOut: false, marketing: true };
  await at(t, '2026-12-06T14:00:00Z');
  assert.match(t.MC.texts().at(-1), /₪50/);
  // новый визит: prev_marketing — от первой регистрации прошлого события
  s.now.set('2026-12-11T08:00:00Z'); s.service.handleSpotScan(m());
  s.service.handleSpotRegistered(reg({ eventId: 'ev-1112', regAt: '2026-12-11T08:05:00Z', closesAt: '2026-12-18T22:00:00Z' }));
  row = s.store.q.spotGet.get(ID);
  assert.equal(row.prev_marketing, 1); assert.equal(row.prev_opt, 0);
});

test('Р16-2: правило 4 — наши обычные исходящие в чат (ответ ИИ / сторис / коины) тоже «другие сообщения»: A3 переносится', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z'); // A3 16:00
  s.store.q.msgAdd.run(`mc:${ID}`, '2026-12-06T13:50:00.000Z', 'out', 'ai', 'ответ ИИ'); // 15:50 — ответ бота (не spot)
  await at(s, '2026-12-06T14:00:00Z');
  assert.equal(job(s, 'A3').status, 'scheduled'); assert.equal(job(s, 'A3').send_at, '2026-12-06T14:20:00.000Z', '15:50 + 30 = 16:20');
  await at(s, '2026-12-06T14:20:00Z');
  assert.equal(job(s, 'A3').status, 'sent');
  // сообщения самой воронки (source='spot') — не дублируются из таблицы messages
  const kinds = s.service.spotInspect().messages(ID, 'A4', job(s, 'A4').id).map((x) => x[2]);
  assert.ok(kinds.includes('A3')); assert.ok(kinds.includes('chat:ai')); assert.ok(!kinds.some((k) => k === 'chat:spot'));
});

test('Р16-3: bot_off (Влад ведёт диалог сам) → A1i, A3, A4 отменяются', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  assert.equal(job(s, 'A1i').status, 'scheduled');
  s.now.set('2026-12-06T09:20:00Z'); await say(s, 'шалом');
  const r = s.service.handleMcInbound(m({ text: 'привет', bot_off: 'true' })); if (r && r.done) await r.done;
  assert.equal(job(s, 'A1i').status, 'cancelled'); assert.match(job(s, 'A1i').reason, /handoff/);
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(t, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  t.now.set('2026-12-06T11:00:00Z');
  const r2 = t.service.handleMcInbound(m({ text: 'вопрос', bot_off: 'yes' })); if (r2 && r2.done) await r2.done;
  assert.equal(job(t, 'A3').status, 'cancelled'); assert.equal(job(t, 'A4').status, 'cancelled');
});

test('Р16-4: при отправке имя, дедлайн и ссылки — из mc-status (владелец mc), иначе сохранённые', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  s.S.st[ID] = { name: 'Noa Cohen', giftDeadline: '2026-12-07T13:00:00Z', giftUrl: 'https://spot.anivea.com/spot/go/ev-0612/gift?t=owner' };
  await at(s, '2026-12-06T14:00:00Z');
  const card = s.MC.sends().at(-1).data.content.messages[0];
  assert.match(card.text, /^‏?Noa, /); assert.match(card.text, /עד מחר ב-15:00/);
  assert.match(card.buttons[1].url, /t=owner/);
  // поле giftDeadline: null в mc-status — дедлайна нет («небольшой подарок»)
  const t = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(t, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  t.S.st[ID] = { giftDeadline: null };
  await at(t, '2026-12-06T14:00:00Z');
  assert.match(t.MC.texts().at(-1), /ומתנה קטנה/);
  // mc-status без полей — сохранённые (Dana, ссылка tok1)
  const u = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(u, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(u, '2026-12-06T14:00:00Z');
  const c2 = u.MC.sends().at(-1).data.content.messages[0];
  assert.match(c2.text, /^‏?Dana, /); assert.match(c2.buttons[1].url, /t=tok1/);
});

// ---------- 0.8.1: A2r «вы зарегистрированы» + ссылка на галерею (MC_SPOT_CONFIRM) ----------
const A2R_RE = /^נרשמתם! 🎉[\s\S]*👇\n\nYou're in! 🎉 Your photos will appear in the gallery right after you shoot 👇$/; // 7.12: пустая строка между ивритом и английским
const a2rSends = (s) => s.MC.sends().filter((b) => /^נרשמתם!/.test(b.data.content.messages[0].text));
const a2rJobs = (s) => s.store.db.prepare("SELECT * FROM mc_jobs WHERE mc=? AND step='A2r' ORDER BY id").all(ID);
async function regNow(s, o = {}) { const r = s.service.handleSpotRegistered(reg(o)); if (r.done) await r.done; return r; }

test('A2r: сразу после регистрации — один раз на (mc, событие); текст, кнопка ≤ 20 → galleryUrl + c=dm-a2r; повтор уведомления — без второго', async () => {
  const s = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m()); s.now.set('2026-12-06T09:02:00Z'); s.service.handleSpotClick(m());
  s.now.set('2026-12-06T09:05:00Z');
  const r = await regNow(s, { regAt: '2026-12-06T09:05:00Z' });
  assert.equal(r.status, 200); assert.equal(r.json.A3.status, 'scheduled');
  const sent = a2rSends(s);
  assert.equal(sent.length, 1);
  const card = sent[0].data.content.messages[0];
  assert.match(card.text, A2R_RE);
  assert.equal(card.buttons.length, 1); assert.equal(card.buttons[0].caption, 'לגלריה שלי 📸');
  assert.ok([...new Intl.Segmenter().segment(card.buttons[0].caption)].length <= 20);
  const u = new URL(card.buttons[0].url);
  assert.equal(u.searchParams.get('t'), 'tok1'); assert.equal(u.searchParams.get('c'), 'dm-a2r');
  const j = a2rJobs(s)[0];
  assert.equal(j.status, 'sent'); assert.equal(j.key, `spot:${ID}:ev-0612:A2r:tok1`); assert.equal(j.sent_at, '2026-12-06T09:05:00.000Z');
  // Spot повторил уведомление (очередь повторов) — A2r не повторяется
  s.now.set('2026-12-06T09:10:00Z'); const r2 = await regNow(s, { regAt: '2026-12-06T09:05:00Z' });
  assert.equal(r2.json.duplicate, true); assert.equal(r2.done, null);
  assert.equal(a2rSends(s).length, 1); assert.equal(a2rJobs(s).length, 1);
  // A3/A4 потом идут как обычно, A2r для них — «другое сообщение» (правило 4)
  const kinds = s.service.spotInspect().messages(ID, 'A3', job(s, 'A3').id).map((x) => x[2]);
  assert.ok(kinds.includes('A2r'));
  await at(s, '2026-12-06T13:05:00Z');
  assert.equal(job(s, 'A3').status, 'sent'); assert.equal(s.MC.sends().length, 2);
});

test('A2r: пара — у каждой регистрации свой galleryUrl и своё сообщение; повтор второй — без второго', async () => {
  const s = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
  await (await visitAt(s, '2026-12-06T09:00:00Z', '2026-12-06T09:02:00Z', '2026-12-06T09:05:00Z')).done;
  s.now.set('2026-12-06T09:07:00Z');
  await regNow(s, { name: 'Rina', regAt: '2026-12-06T09:07:00Z', galleryUrl: 'https://spot.anivea.com/spot/go/ev-0612/gallery?t=tok2&lang=he' });
  const urls = a2rSends(s).map((b) => new URL(b.data.content.messages[0].buttons[0].url).searchParams.get('t'));
  assert.deepEqual(urls, ['tok1', 'tok2']);
  s.now.set('2026-12-06T09:12:00Z');
  await regNow(s, { name: 'Rina', regAt: '2026-12-06T09:07:00Z', galleryUrl: 'https://spot.anivea.com/spot/go/ev-0612/gallery?t=tok2&lang=he' });
  assert.equal(a2rSends(s).length, 2);
  // новый визит / другое событие — снова A2r
  s.now.set('2026-12-11T08:00:00Z'); s.service.handleSpotScan(m());
  s.now.set('2026-12-11T08:05:00Z');
  await regNow(s, { eventId: 'ev-1112', regAt: '2026-12-11T08:05:00Z', closesAt: '2026-12-18T22:00:00Z', galleryUrl: 'https://spot.anivea.com/spot/go/ev-1112/gallery?t=tok1' });
  assert.equal(a2rSends(s).length, 3); assert.equal(a2rJobs(s).at(-1).key, `spot:${ID}:ev-1112:A2r:tok1`);
});

test('A2r: уведомление потерялось → регистрация найдена опросом mc-status (REC) → A2r со ссылкой из mc-status, один раз', async () => {
  const s = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m()); s.now.set('2026-12-06T09:02:00Z'); s.service.handleSpotClick(m());
  s.S.st[ID] = { registered: true, eventId: 'ev-0612', regAt: '2026-12-06T09:06:00Z', name: 'Dana', lang: 'he', closesAt: '2026-12-13T22:00:00Z',
    galleryUrl: 'https://spot.anivea.com/spot/go/ev-0612/gallery?t=tokP&lang=he', giftUrl: 'https://spot.anivea.com/spot/go/ev-0612/gift?t=tokP' };
  await at(s, '2026-12-06T10:32:00Z'); // REC: нажатие + 90 мин
  assert.equal(job(s, 'REC').status, 'done');
  const sent = a2rSends(s);
  assert.equal(sent.length, 1);
  assert.equal(new URL(sent[0].data.content.messages[0].buttons[0].url).searchParams.get('t'), 'tokP');
  // уведомление всё-таки дошло позже (тот же гость, тот же токен) — без второго A2r
  s.now.set('2026-12-06T10:40:00Z');
  await regNow(s, { regAt: '2026-12-06T09:06:00Z', galleryUrl: 'https://spot.anivea.com/spot/go/ev-0612/gallery?t=tokP&lang=he' });
  assert.equal(a2rSends(s).length, 1);
  // опрос перед A1i (MC_SPOT_INTRO_FOR=all, без REC) — тоже даёт A2r
  const t = setup({ MC_SPOT_CONFIRM: 'on', MC_SPOT_RECOVER_MIN: '600' }, '2026-12-06T09:00:00Z');
  t.service.handleSpotScan(m());
  t.S.st[ID] = { registered: true, eventId: 'ev-0612', regAt: '2026-12-06T09:20:00Z', closesAt: '2026-12-13T22:00:00Z', galleryUrl: 'https://spot.anivea.com/spot/go/ev-0612/gallery?t=tokQ' };
  await at(t, '2026-12-06T10:00:00Z');
  assert.equal(a2rSends(t).length, 1); assert.equal(job(t, 'A1i').status, 'skipped');
});

test('A2r: только окно 24 ч — правила часов и «не перебивать» не действуют; вне окна — пропуск', async () => {
  // ночь (23:30 по Израилю) и через 1 мин после нажатия — уходит
  const s = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T21:28:00Z');
  s.service.handleSpotScan(m()); s.now.set('2026-12-06T21:29:00Z'); s.service.handleSpotClick(m());
  s.now.set('2026-12-06T21:30:00Z'); await regNow(s, { regAt: '2026-12-06T21:30:00Z' });
  assert.equal(a2rSends(s).length, 1);
  // последнее действие > 24 ч назад — не уходит
  const t = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
  t.service.handleSpotScan(m());
  t.now.set('2026-12-07T09:01:00Z'); await regNow(t, { regAt: '2026-12-07T09:01:00Z' });
  assert.equal(a2rSends(t).length, 0);
  assert.equal(a2rJobs(t)[0].status, 'skipped'); assert.match(a2rJobs(t)[0].reason, /24 h window closed/);
  // не было ни скана, ни нажатия (окно неизвестно) — не уходит
  const u = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
  await regNow(u, { regAt: '2026-12-06T09:00:00Z' });
  assert.equal(a2rSends(u).length, 0); assert.match(a2rJobs(u)[0].reason, /window unknown/);
  // не уходит, если не отправлен за MC_SPOT_CONFIRM_STALE_MIN (рестарт) — подобран планировщиком позже
  const v = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
  v.service.handleSpotScan(m());
  v.store.q.spotReg.run({ mc: ID, reg_at: '2026-12-06T09:05:00.000Z', event_id: 'ev-0612', name: null, lang: 'he', gallery_url: null, gift_url: null, closes_at: null, opt: 0, marketing: 1, gift_deadline: null, no_deadline: 0, offer_url: null, now: '2026-12-06T09:05:00.000Z' });
  v.store.q.jobAdd.run({ key: `spot:${ID}:ev-0612:A2r:tokS`, mc: ID, step: 'A2r', status: 'scheduled', send_at: '2026-12-06T09:05:00.000Z', desired_at: '2026-12-06T09:05:00.000Z', reason: 'x', meta: '{"url":"https://spot.anivea.com/g?t=tokS"}', now: '2026-12-06T09:05:00.000Z' });
  await at(v, '2026-12-06T09:50:00Z');
  assert.equal(a2rJobs(v)[0].status, 'skipped'); assert.match(a2rJobs(v)[0].reason, /stale/); assert.equal(a2rSends(v).length, 0);
});

test('A2r не сдвигает d0: lastDmAt в ответе Spot без A2r (до и после отправки); d0 в правиле 4 = регистрация + 5 мин', async () => {
  const s = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m()); s.now.set('2026-12-06T09:02:00Z'); s.service.handleSpotClick(m());
  s.now.set('2026-12-06T09:05:00Z');
  const r = s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T09:05:00Z' }));
  assert.equal(r.json.lastDmAt, null, 'ответ сформирован до отправки A2r');
  await r.done; assert.equal(a2rJobs(s)[0].status, 'sent');
  // Spot повторил уведомление уже после отправки A2r — всё равно null
  s.now.set('2026-12-06T09:06:00Z');
  const r2 = s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T09:05:00Z' }));
  assert.equal(r2.json.lastDmAt, null, 'ответ после отправки A2r');
  // пара: вторая регистрация после A2r первой — тоже null
  const r3 = await regNow(s, { regAt: '2026-12-06T09:06:00Z', galleryUrl: 'https://spot.anivea.com/spot/go/ev-0612/gallery?t=tok2' });
  assert.equal(r3.json.lastDmAt, null);
  const msgs = s.service.spotInspect().messages(ID, 'A3', job(s, 'A3').id);
  const d0 = msgs.filter((x) => x[2] === 'd0').map((x) => new Date(x[0]).toISOString()).sort();
  assert.deepEqual(d0, ['2026-12-06T09:10:00.000Z', '2026-12-06T09:11:00.000Z'], 'd0 = регистрация + 5 мин, без +30 от A2r');
  // а настоящий DM (A1i) по-прежнему попадает в lastDmAt
  const t = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
  t.service.handleSpotScan(m());
  await at(t, '2026-12-06T10:00:00Z'); assert.equal(job(t, 'A1i').status, 'sent');
  t.now.set('2026-12-06T10:10:00Z');
  const rt = await regNow(t, { regAt: '2026-12-06T10:10:00Z' });
  assert.equal(rt.json.lastDmAt, '2026-12-06T10:00:00.000Z');
  assert.equal(a2rSends(t).length, 1);
});

test('A2r: режимы MC_SPOT_CONFIRM off / dry / on и MC_SPOT off / dry; /health', async () => {
  const visit = async (s) => { s.service.handleSpotScan(m()); s.now.set('2026-12-06T09:02:00Z'); s.service.handleSpotClick(m()); s.now.set('2026-12-06T09:05:00Z'); return regNow(s, { regAt: '2026-12-06T09:05:00Z' }); };
  // по умолчанию off — A2r нет вовсе (0.8.0 без изменений)
  const a = setup({}, '2026-12-06T09:00:00Z'); await visit(a);
  assert.equal(a2rJobs(a).length, 0); assert.equal(a.MC.sends().length, 0); assert.equal(a.service.spotCounts().confirm, 'off');
  // dry — записано, не отправлено
  const b = setup({ MC_SPOT_CONFIRM: 'dry' }, '2026-12-06T09:00:00Z'); await visit(b);
  assert.equal(a2rJobs(b)[0].status, 'dry'); assert.equal(b.MC.sends().length, 0); assert.equal(b.service.spotCounts().confirm, 'dry');
  // MC_SPOT=dry + CONFIRM=on — A2r уходит по-настоящему, остальная воронка в dry
  const c = setup({ MC_SPOT: 'dry', MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z'); await visit(c);
  assert.equal(a2rSends(c).length, 1); assert.equal(a2rJobs(c)[0].status, 'sent');
  await at(c, '2026-12-06T13:05:00Z');
  assert.equal(job(c, 'A3').status, 'dry'); assert.equal(c.MC.sends().length, 1, 'A3 в dry не отправлен');
  // MC_SPOT=off + CONFIRM=on — вход /registered ничего не делает, A2r нет
  const d = setup({ MC_SPOT: 'off', MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
  const rd = await visit(d);
  assert.equal(rd.json.skipped, 'MC_SPOT=off'); assert.equal(a2rJobs(d).length, 0); assert.equal(d.MC.sends().length, 0);
  assert.equal(d.service.spotCounts().confirm, 'on (inactive: MC_SPOT=off)');
  // неизвестное значение — off
  const e = setup({ MC_SPOT_CONFIRM: 'yes' }, '2026-12-06T09:00:00Z'); assert.equal(e.cfg.MC.spot.confirm, 'off');
  // /health
  const app = createApp({ cfg: c.cfg, service: c.service, store: c.store, provider: fakeProvider().api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const h = await (await fetch(`http://127.0.0.1:${srv.address().port}/health`)).json();
  srv.close();
  assert.equal(h.mcSpot.mode, 'dry'); assert.equal(h.mcSpot.confirm, 'on'); assert.equal(h.mcSpot.last30d.jobs.A2r.sent, 1);
});

test('A2r: STOP и bot_off — не слать', async () => {
  const s = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m()); s.now.set('2026-12-06T09:02:00Z'); await say(s, 'STOP');
  s.now.set('2026-12-06T09:05:00Z'); await regNow(s, { regAt: '2026-12-06T09:05:00Z' });
  assert.equal(a2rSends(s).length, 0);
  const t = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
  t.service.handleSpotScan(m()); t.now.set('2026-12-06T09:02:00Z');
  const r = t.service.handleMcInbound(m({ text: 'вопрос', bot_off: 'true' })); if (r && r.done) await r.done;
  t.now.set('2026-12-06T09:05:00Z'); await regNow(t, { regAt: '2026-12-06T09:05:00Z' });
  assert.equal(a2rSends(t).length, 0); assert.equal(a2rJobs(t)[0].status, 'cancelled'); assert.match(a2rJobs(t)[0].reason, /handoff/);
});

test('сетка с MC_SPOT_CONFIRM=on: A2r сразу у каждого зарегистрированного; остальные DM — пять правил и ≥ 30 мин к A2r; lastDmAt без A2r', async () => {
  const times = ['08:30', '11:30', '14:30', '19:30', '23:50'];
  const delays = [3, 20, 70, null];
  let n = 0; const stat = { A2r: 0, A1i: 0, A3: 0, A4: 0, reg: 0 };
  for (let d = 0; d < 7; d++) {
    for (const hm of times) {
      for (const delay of delays) {
        const [h, mm] = hm.split(':').map(Number);
        const regLocal = Z(`2026-12-${String(6 + d).padStart(2, '0')}T00:00:00Z`) - 2 * H + (h * 60 + mm) * M;
        const scanMs = regLocal - (delay == null ? 5 : delay) * M;
        const r = await simulate(scanMs, delay, { MC_SPOT_CONFIRM: 'on' });
        const errs = checkFiveRules(r);
        assert.deepEqual(errs, [], `день ${d} ${hm} задержка ${delay}: ${errs.join('; ')}`);
        const a2r = r.sent.filter((x) => x.step === 'A2r');
        assert.equal(a2r.length, delay == null ? 0 : 1, `день ${d} ${hm} задержка ${delay}: A2r`);
        if (r.lastDmAt) assert.ok(!a2r.some((x) => x.at === Z(r.lastDmAt)), 'lastDmAt не от A2r');
        n++; if (delay != null) stat.reg++;
        for (const x of r.sent) stat[x.step]++;
        r.s.store.close();
      }
    }
  }
  assert.equal(n, 140);
  assert.equal(stat.A2r, stat.reg);
  assert.ok(stat.A3 >= stat.reg * 0.8, `A3 ушёл у ${stat.A3} из ${stat.reg}`);
  if (process.env.GRID_STATS) console.log('grid confirm', JSON.stringify(stat));
});

// ---------- 0.8.3: та же воронка из Messenger (fb) и TikTok (tt) ----------
const { contentFor, sendPayload, shortChannel, normChannel } = require('../server/manychat');
const { funnelChannelAllowed, parseSrc } = require('../server/mcSpot');
const spotRow = (s) => s.store.q.spotGet.get(ID);

test('0.8.3 каналы: parseInbound fb/tt/ig (поле channel; нет поля — ig); shortChannel; src из Spot', () => {
  assert.equal(parseInbound({ id: ID }).channel, 'instagram'); assert.equal(parseInbound({ id: ID }).ch, 'ig');
  for (const v of ['fb', 'facebook', 'Messenger', 'FB']) assert.equal(parseInbound({ id: ID, channel: v }).ch, 'fb', v);
  for (const v of ['tt', 'tiktok', 'TikTok']) { const p = parseInbound({ id: ID, channel: v }); assert.equal(p.ch, 'tt', v); assert.equal(p.channel, 'tiktok'); }
  for (const v of ['ig', 'instagram', '', '{{channel}}', 'whatever']) assert.equal(parseInbound({ id: ID, channel: v }).ch, 'ig', v);
  assert.equal(shortChannel('tt'), 'tt'); assert.equal(shortChannel('facebook'), 'fb'); assert.equal(shortChannel(undefined), 'ig'); assert.equal(normChannel('tt'), 'tiktok');
  assert.equal(parseSrc('FB'), 'fb'); assert.equal(parseSrc('tt'), 'tt'); assert.equal(parseSrc('sign'), null); assert.equal(parseSrc(null), null);
});

test('0.8.3 sendContent по каналу: Instagram type=instagram, Messenger без type, TikTok type=tiktok (не проверено, за выключателем)', async () => {
  const msgs = [{ type: 'text', text: 'hi', buttons: [{ type: 'url', caption: 'Go', url: 'https://x.test' }] }];
  assert.deepEqual(contentFor('ig', msgs), { type: 'instagram', messages: msgs, actions: [], quick_replies: [] });
  assert.deepEqual(contentFor('instagram', msgs), contentFor('ig', msgs));
  assert.deepEqual(contentFor('fb', msgs), { messages: msgs, actions: [], quick_replies: [] }, 'Messenger: формат Facebook по умолчанию, без type');
  assert.equal(contentFor('facebook', msgs).type, undefined);
  assert.equal(contentFor('tt', msgs).type, 'tiktok'); assert.equal(contentFor('tiktok', msgs).type, 'tiktok');
  assert.deepEqual(sendPayload(42, 'fb', msgs), { subscriber_id: 42, data: { version: 'v2', content: { messages: msgs, actions: [], quick_replies: [] } } });
  // клиент ManyChat строит payload тем же способом
  const M2 = mcApi(); const mc = createManychat({ apiToken: 't', base: 'https://mc.test' }, M2.fetch);
  await mc.sendCard('5', 'facebook', 'txt', [{ caption: 'A', url: 'https://a.test' }]); await mc.sendText('5', 'tiktok', 'txt'); await mc.sendText('5', 'instagram', 'txt');
  assert.deepEqual(M2.sends().map((b) => b.data.content.type), [undefined, 'tiktok', 'instagram']);
});

test('0.8.3 MC_SPOT_CHANNELS: по умолчанию только ig; список через запятую; мусор отбрасывается', () => {
  assert.deepEqual(loadConfig({}).MC.spot.channels, ['ig']);
  assert.deepEqual(loadConfig({ MC_SPOT_CHANNELS: 'ig,fb' }).MC.spot.channels, ['ig', 'fb']);
  assert.deepEqual(loadConfig({ MC_SPOT_CHANNELS: ' FB; tt , xx,fb' }).MC.spot.channels, ['fb', 'tt']);
  assert.equal(funnelChannelAllowed(['ig'], 'ig'), true); assert.equal(funnelChannelAllowed(['ig'], undefined), true, 'старые записи без канала = ig');
  assert.equal(funnelChannelAllowed(['ig'], 'fb'), false); assert.equal(funnelChannelAllowed(['ig'], 'tt'), false); assert.equal(funnelChannelAllowed(['ig', 'tt'], 'tt'), true);
});

for (const ch of ['fb', 'tt']) {
  test(`0.8.3 визит из ${ch}: канал хранится; A1i/A3/A4/A2r — «skip: channel ${ch}», в ManyChat ничего не уходит; скан и регистрация считаются`, async () => {
    const s = setup({ MC_SPOT_CONFIRM: 'on' }, '2026-12-06T09:00:00Z');
    s.service.handleSpotScan(m({ channel: ch }));
    assert.equal(spotRow(s).channel, ch);
    assert.equal(job(s, 'A1i').status, 'skipped'); assert.match(job(s, 'A1i').reason, new RegExp(`^skip: channel ${ch}`));
    assert.equal(job(s, 'REC').status, 'scheduled', 'REC (проверка регистрации без сообщения) — как обычно');
    s.now.set('2026-12-06T09:02:00Z'); s.service.handleSpotClick(m({ channel: ch }));
    s.now.set('2026-12-06T09:05:00Z');
    const r = s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T09:05:00Z' })); if (r.done) await r.done;
    assert.equal(r.status, 200);
    assert.equal(job(s, 'A3').status, 'skipped'); assert.match(job(s, 'A3').reason, /^skip: channel/);
    assert.equal(job(s, 'A4').status, 'skipped'); assert.match(job(s, 'A4').reason, /^skip: channel/);
    assert.equal(a2rJobs(s).length, 0, 'A2r не создаётся');
    for (const t of ['2026-12-06T10:00:00Z', '2026-12-06T13:05:00Z', '2026-12-07T08:00:00Z', '2026-12-07T09:00:00Z']) await at(s, t);
    assert.equal(s.MC.sends().length, 0, 'ни одного sendContent');
    // сообщение человека в том же канале — продлевает окно, но сообщений воронки нет
    s.now.set('2026-12-07T09:10:00Z'); await say(s, 'שאלה'); // say() — без channel → ig: другой канал, окно визита не трогаем
    assert.equal(spotRow(s).last_at, '2026-12-06T09:02:00.000Z');
    const c = s.service.spotCounts();
    assert.deepEqual(c.channels, ['ig']);
    assert.equal(c.last30d.byChannel[ch].scans, 1); assert.equal(c.last30d.byChannel[ch].registered, 1); assert.equal(c.last30d.byChannel.ig, undefined);
  });
}

test('0.8.3 MC_SPOT_CHANNELS=ig,fb: визит из Messenger — A3 уходит в формате Facebook (без type) в канал визита, а не в канал последнего входящего', async () => {
  const s = setup({ MC_SPOT_CHANNELS: 'ig,fb' }, '2026-12-06T09:00:00Z');
  s.now.set('2026-12-06T09:54:00Z'); s.service.handleSpotScan(m({ channel: 'fb' }));
  s.now.set('2026-12-06T09:55:00Z'); s.service.handleSpotClick(m({ channel: 'fb' }));
  s.now.set('2026-12-06T10:00:00Z'); s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T10:00:00Z', src: 'fb' }));
  assert.equal(job(s, 'A3').status, 'scheduled');
  s.now.set('2026-12-06T10:30:00Z'); await say(s, 'hi from instagram'); // mcmeta.channel → instagram
  assert.equal(s.service.mcMeta(`mc:${ID}`).channel, 'instagram');
  await at(s, '2026-12-06T14:00:00Z');
  const a3 = s.MC.sends().find((b) => /AVA Spot/.test(b.data.content.messages[0].text));
  assert.ok(a3, 'A3 ушёл'); assert.equal(a3.data.content.type, undefined, 'Messenger — без type');
});

test('0.8.3 src из Spot подтверждает канал: скан ig, форма src=tt → канал tt, A3/A4 skip; канал сменился после планирования — skip при отправке', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m()); assert.equal(spotRow(s).channel, 'ig');
  s.now.set('2026-12-06T09:05:00Z'); s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T09:05:00Z', src: 'tt' }));
  assert.equal(spotRow(s).channel, 'tt'); assert.match(job(s, 'A3').reason, /^skip: channel tt/);
  // src мусор — канал не меняется
  const u = setup({}, '2026-12-06T09:00:00Z');
  u.service.handleSpotScan(m()); u.now.set('2026-12-06T09:05:00Z'); u.service.handleSpotRegistered(reg({ regAt: '2026-12-06T09:05:00Z', src: 'sign' }));
  assert.equal(spotRow(u).channel, 'ig'); assert.equal(job(u, 'A3').status, 'scheduled');
  // A3 запланирован для ig, потом канал визита стал fb (напр. src из mc-status) → при отправке пропуск
  u.store.q.spotSetCh.run('fb', '2026-12-06T10:00:00.000Z', ID);
  await at(u, job(u, 'A3').send_at);
  assert.equal(job(u, 'A3').status, 'skipped'); assert.match(job(u, 'A3').reason, /^skip: channel fb/); assert.equal(u.MC.sends().length, 0);
});

test('0.8.3 записи до миграции (channel NULL) считаются ig; /health: mcSpot.channels и last30d.byChannel', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  s.store.db.prepare('UPDATE mc_spot SET channel=NULL WHERE mc=?').run(ID);
  s.now.set('2026-12-06T09:05:00Z'); s.service.handleSpotRegistered(reg({ regAt: '2026-12-06T09:05:00Z' }));
  assert.equal(job(s, 'A3').status, 'scheduled');
  s.service.handleSpotScan({ ...m({ channel: 'tt' }), id: '111', key: 'mc:111' });
  const app = createApp({ cfg: s.cfg, service: s.service, store: s.store, provider: fakeProvider().api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const h = await (await fetch(`http://127.0.0.1:${srv.address().port}/health`)).json();
  srv.close();
  assert.deepEqual(h.mcSpot.channels, ['ig']);
  assert.equal(h.mcSpot.last30d.byChannel.ig.scans, 1); assert.equal(h.mcSpot.last30d.byChannel.tt.scans, 1);
  assert.equal(h.mcSpot.last30d.scans, 2, 'общие счётчики — как раньше');
});

test('0.8.3 HTTP: /mc/spot/scan и /mc/spot/click принимают { id, channel: fb|tt }; без channel — ig', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  const app = createApp({ cfg: s.cfg, service: s.service, store: s.store, provider: fakeProvider().api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AVA-Key': 'mc-sec' }, body: JSON.stringify(body) });
  assert.equal((await post('/mc/spot/scan', { id: '201', channel: 'fb' })).status, 200);
  assert.equal((await post('/mc/spot/scan', { id: '202', channel: 'tt' })).status, 200);
  assert.equal((await post('/mc/spot/scan', { id: '203' })).status, 200);
  assert.equal((await post('/mc/spot/click', { id: '202', channel: 'tt' })).status, 200);
  srv.close();
  assert.equal(s.store.q.spotGet.get('201').channel, 'fb'); assert.equal(s.store.q.spotGet.get('202').channel, 'tt'); assert.equal(s.store.q.spotGet.get('203').channel, 'ig');
  assert.ok(s.store.q.spotGet.get('202').click_at);
});

test('resetMcContact (админка): тестовый контакт снова получает приветствие после скана Spot', () => {
  const s = setup({ MC_SPOT: 'off' }, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  assert.deepEqual(s.service.handleMcFollow(m()), { welcome: '', skip: true }, 'гость Spot — подавлено');
  const r = s.service.resetMcContact(`mc:${ID}`);
  assert.equal(r.ok, true); assert.equal(r.spot, 1); assert.equal(r.suppressed, 1);
  assert.equal(s.store.q.spotGet.get(ID), undefined);
  const f = s.service.handleMcFollow(m());
  assert.equal(f.skip, false); assert.ok(f.welcome.length > 0, 'после сброса — приветствие');
  assert.equal(s.service.handleMcFollow(m()).skip, true, 'повторно — снова пропуск');
  assert.equal(s.service.resetMcContact(ID).welcome, 1, 'сброс убирает и отправленное приветствие');
  assert.equal(s.service.resetMcContact('abc').ok, false);
});

// ---------- 0.11.2: цикл «not allowed now → пересчёт на now+1m» (гость mc:402612271, 7.12) ----------
// Планировщик processDue работает не в начале минуты (09:35:24). Раньше allowed() ставил lo = now(), norm() округлял начало
// вверх до 09:36 → allowedNow ложь → пересчёт на 09:36 → в 09:36:15 то же самое, бесконечно.
const evs = (s, re) => s.store.db.prepare('SELECT msg FROM events ORDER BY id').all().map((e) => e.msg).filter((x) => re.test(x));

test('0.11.2: A3 в середине минуты (16:30:24) уходит сразу, без пересчёта', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  await at(s, '2026-12-06T16:30:24.392Z');
  assert.equal(job(s, 'A3').status, 'sent');
  assert.equal(evs(s, /A3: not allowed now/).length, 0, 'нет «not allowed now»');
});

test('0.11.2: A3 «next day» (регистрация вчера вечером) в 11:35:24 следующего дня — отправлено, не крутится', async () => {
  const s = setup({}, '2026-12-06T17:40:00Z');
  await visitAt(s, '2026-12-06T17:40:00Z', '2026-12-06T17:41:00Z', '2026-12-06T17:45:00Z'); // вс 19:45, правило 3 → после 20:11 → A3 на пн
  assert.equal(job(s, 'A3').status, 'scheduled'); assert.match(job(s, 'A3').reason, /next day/);
  const due = Date.parse(job(s, 'A3').send_at);
  await at(s, new Date(due + 24.392e3).toISOString());
  assert.equal(job(s, 'A3').status, 'sent');
  assert.equal(evs(s, /A3: not allowed now/).length, 0);
});

test('0.11.2: A1i в середине минуты уходит сразу (тот же цикл был у mc:629045687 6.12 до 20:00 → skipped)', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  s.service.handleSpotScan(m());
  assert.equal(job(s, 'A1i').send_at, '2026-12-06T10:00:00.000Z');
  await at(s, '2026-12-06T10:00:30.648Z');
  assert.equal(job(s, 'A1i').status, 'sent');
  assert.equal(evs(s, /A1i: not allowed now/).length, 0);
});

test('0.11.2: защита — 3 пересчёта подряд «почти на сейчас» по одной причине → skipped с причиной, одна строка', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  // искусственно рассинхронизируем проверку и планирование: при проверке «сейчас» есть наше исходящее (правило 4),
  // при планировании — нет (как было с округлением). Вызовы чередуются: проверка, план, проверка, план…
  const orig = s.store.q.msgOutSince; let k = 0;
  s.store.q.msgOutSince = { all: (...a) => (k++ % 2 === 0 ? [{ at: new Date(s.now()).toISOString(), source: 'ai' }] : orig.all(...a)) };
  const t0 = Date.parse('2026-12-06T14:00:10Z');
  for (let i = 0; i < 6; i++) await at(s, new Date(t0 + i * 60e3).toISOString());
  const a3 = job(s, 'A3');
  assert.equal(a3.status, 'skipped');
  assert.match(a3.reason, /replan loop guard: 3× «not allowed now \(five rules\)»/);
  assert.equal(evs(s, /A3: replan loop guard/).length, 1, 'одна строка про остановку');
  assert.equal(evs(s, /A3: not allowed now/).length, 2, 'два обычных пересчёта до остановки');
  assert.equal(evs(s, /^A3: на /).length, 1, 'пересчёт не дублирует строку «A3: на …» (только исходное планирование)');
  assert.equal(s.MC.sends().filter((b) => /A3|24/.test(JSON.stringify(b))).length, 0);
});

test('0.11.2: пересчёт на реальное позднее время (правило 3) счётчик не накручивает и сбрасывает', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z'); // A3 16:00
  // гость пишет за минуту до A3, но last_at не обновился (сообщение видно только в mcLastIn) → при запуске правило 3 блокирует,
  // пересчёт ставит на сообщение + 30 мин — это не «почти сейчас», счётчика нет
  const origLi = s.store.q.mcLastIn;
  s.store.q.mcLastIn = { get: () => ({ at: '2026-12-06T13:59:00.000Z' }) };
  await at(s, '2026-12-06T14:00:12Z');
  const a3 = job(s, 'A3');
  assert.equal(a3.status, 'scheduled'); assert.equal(a3.send_at, '2026-12-06T14:29:00.000Z');
  assert.equal(JSON.parse(a3.meta || '{}').replan, undefined);
  s.store.q.mcLastIn = origLi;
  await at(s, '2026-12-06T14:29:40Z');
  assert.equal(job(s, 'A3').status, 'sent');
});

test('0.11.2: окно Instagram 24 ч закрыто к моменту A3 — skipped одной записью, без пересчётов', async () => {
  const s = setup({}, '2026-12-06T09:00:00Z');
  await visitAt(s, '2026-12-06T09:54:00Z', '2026-12-06T09:55:00Z', '2026-12-06T10:00:00Z');
  // сервис простоял до следующего дня после закрытия окна (последнее действие 09:55 + 24 ч)
  s.store.db.prepare("UPDATE mc_jobs SET send_at='2026-12-07T09:58:00.000Z' WHERE step='A3'").run();
  await at(s, '2026-12-07T10:00:05Z');
  const a3 = job(s, 'A3');
  assert.equal(a3.status, 'skipped'); assert.match(a3.reason, /24 h window closed/);
  assert.equal(evs(s, /A3: not allowed now/).length, 0);
  await at(s, '2026-12-07T10:01:05Z');
  assert.equal(evs(s, /^A3: skipped/).length, 1, 'одна строка');
});
