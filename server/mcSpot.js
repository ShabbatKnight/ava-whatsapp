// Воронка A «гость Spot через Instagram» и B3 (спецификация 2.12.2026, разделы 1–4).
//  • /mc/spot/scan   (ManyChat External Request в A1)  → spot_ig, A1n через 15 мин (если не нажал кнопку);
//  • /mc/spot/click  (External Request в A2)           → отмена A1n, A2n через 30 мин (если не зарегистрировался);
//  • /mc/spot/registered (ava-spot-server, Bearer)     → отмена A1n/A2n, A3 (T_reg + 4 ч) и A4 (T_last + 21 ч) по правилам времени;
//  • /mc/inbound — T_last, перенос A4, STOP; передача Владу — отмена A3/A4;
//  • B3 (воронка B): email + 20 ч, только если Wix Members подтвердил, что человек не участник сайта.
// Отправка — ManyChat sendContent v2 (текст + URL-кнопки), только внутри 24-часового окна Instagram.
const T = require('./time');
const { mcKey, mcId } = require('./manychat');
const { esc } = require('./notify');

const MIN = 60e3; const HOUR = 60 * MIN; const DAY = 24 * HOUR;
const A_STEPS = ['A1n', 'A2n', 'A3', 'A4'];
const TIME_SKIP = /window|no allowed time|A3 not planned|A3 not sent|less than/;

// ---------- правила времени (чистая функция) ----------
const range = (s) => { const [a, b] = String(s).split('-'); return [T.hm(a), T.hm(b)]; };
// шаббат для воронки: пт 14:00 — сб 20:00 (как в цепочке писем Spot)
const isSpotShabbat = (p) => (p.dow === 5 && p.min >= 14 * 60) || (p.dow === 6 && p.min < 20 * 60);

/**
 * Когда отправить сообщение воронки.
 * desiredMs — желаемый момент. o: { windowEndMs, floorMs (не раньше: now, T_reg+1 ч, A3+3 ч), hours '10:00-20:00',
 *   shabbat true|false, e1: {ymd, notBefore '14:00'} | null, tz, blockDates }.
 * Желаемое вне разрешённого → ближайшее разрешённое ПОЗЖЕ; оно позже windowEnd → последнее разрешённое РАНЬШЕ windowEnd;
 * оно раньше floor → { skip }.
 * o.dir: 'both' (по умолчанию, как выше) | 'forward' (только позже, в пределах окна) | 'back' (только раньше: последнее
 *   разрешённое ≤ min(desired, windowEnd) и ≥ floor — для A4 «как можно позже в окне»).
 * → { at: ms, how: 'desired'|'later'|'earlier' } | { skip: причина }
 */
function slotFor(desiredMs, o = {}) {
  const tz = o.tz || 'Asia/Jerusalem';
  const [start, end] = range(o.hours || '10:00-20:00');
  const shabbat = o.shabbat !== false;
  const floor = o.floorMs == null ? -Infinity : o.floorMs;
  const winEnd = o.windowEndMs == null ? Infinity : o.windowEndMs;
  // e1: {ymd, notBefore} или массив таких (несколько дней с поздним началом)
  const e1s = (Array.isArray(o.e1) ? o.e1 : [o.e1]).filter((x) => x && x.ymd).map((x) => ({ ymd: x.ymd, min: T.hm(x.notBefore || '00:00') }));
  const e1At = (ymd) => e1s.find((x) => x.ymd === ymd);
  const block = o.blockDates || [];
  const at = (ymd, min) => T.localToUtc(ymd, Math.floor(min / 60), min % 60, tz).getTime();

  function forward(t) {
    let cur = t;
    for (let i = 0; i < 80; i++) {
      const p = T.parts(new Date(cur), tz);
      if (T.isBlocked(p, block)) { cur = at(T.addDays(p.ymd, 1), start); continue; }
      if (p.min < start) { cur = at(p.ymd, start); continue; }
      if (p.min >= end) { cur = at(T.addDays(p.ymd, 1), start); continue; }
      if (shabbat && isSpotShabbat(p)) { cur = at(p.dow === 5 ? T.addDays(p.ymd, 1) : p.ymd, 20 * 60); continue; }
      const e1 = e1At(p.ymd);
      if (e1 && p.min < e1.min) { cur = at(p.ymd, e1.min); continue; }
      return cur;
    }
    return null;
  }
  function backward(t) {
    let cur = t;
    for (let i = 0; i < 80; i++) {
      const p = T.parts(new Date(cur), tz);
      if (T.isBlocked(p, block)) { cur = at(block.includes(p.ymd) ? T.addDays(p.ymd, -1) : p.ymd, 16 * 60) - MIN; continue; }
      if (p.min >= end) { cur = at(p.ymd, end) - MIN; continue; }
      if (p.min < start) { cur = at(T.addDays(p.ymd, -1), end) - MIN; continue; }
      if (shabbat && isSpotShabbat(p)) { cur = at(p.dow === 5 ? p.ymd : T.addDays(p.ymd, -1), 14 * 60) - MIN; continue; }
      const e1 = e1At(p.ymd);
      if (e1 && p.min < e1.min) { cur = at(T.addDays(p.ymd, -1), end) - MIN; continue; }
      return cur;
    }
    return null;
  }

  const fmt = (t) => (Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16) : String(t));
  if (!(winEnd > floor)) return { skip: `window closed (window end ${fmt(winEnd)} ≤ not-before ${fmt(floor)})` };
  const dir = o.dir || 'both';
  if (dir === 'back') {
    const b = backward(Math.min(desiredMs, winEnd));
    if (b != null && b >= floor) return { at: b, how: b === desiredMs ? 'desired' : 'earlier' };
    return { skip: `no allowed time between ${fmt(floor)} and ${fmt(Math.min(desiredMs, winEnd))}` };
  }
  const want = Math.max(desiredMs, floor);
  const f = forward(want);
  if (dir === 'forward') return f != null && f <= winEnd ? { at: f, how: f === desiredMs ? 'desired' : 'later' } : { skip: `no allowed time between ${fmt(want)} and window end ${fmt(winEnd)}` };
  if (f != null && f <= winEnd) return { at: f, how: f === desiredMs ? 'desired' : 'later' };
  const b = backward(winEnd);
  if (b != null && b >= floor) return { at: b, how: 'earlier' };
  return { skip: `no allowed time between ${fmt(floor)} and window end ${fmt(winEnd)}` };
}

// День письма e1 цепочки spotChain (ava-spot-server; формула повторена здесь — другой репозиторий):
// первое разрешённое время (10:00–20:00, без шаббата пт 14:00 – сб 20:00) ≥ max(день события + 1 в 10:00, регистрация + 12 ч).
// День события = день регистрации (по Израилю). → 'YYYY-MM-DD'
// eventDay — день события из eventId (`YYYY-MM-DD-<точка>`, как создаёт spotDay.js), иначе день регистрации.
// e1AtFor → момент e1 (мс); e1DayFor → его день 'YYYY-MM-DD'.
const eventDayOf = (eventId) => { const m = String(eventId || '').match(/^(\d{4}-\d{2}-\d{2})/); return m ? m[1] : null; };
function e1AtFor(regMs, { tz = 'Asia/Jerusalem', blockDates = [], eventDay = null } = {}) {
  const day = eventDay || T.parts(new Date(regMs), tz).ymd;
  const d1 = T.localToUtc(T.addDays(day, 1), 10, 0, tz).getTime();
  const r = slotFor(Math.max(d1, regMs + 12 * HOUR), { tz, blockDates, hours: '10:00-20:00', shabbat: true });
  return r.at != null ? r.at : d1;
}
function e1DayFor(regMs, opts = {}) { return T.parts(new Date(e1AtFor(regMs, opts)), opts.tz || 'Asia/Jerusalem').ymd; }

// Оценка писем цепочки Spot гостю (spotChain.js due(): часы 10–20, шаббат пт 14:00 – сб 20:00, пауза между письмами 40 ч):
//   e1 — первое разрешённое ≥ max(день события + 1 в 10:00, T_reg + 12 ч), если раньше closesAt − 1 день;
//   e2 — первое разрешённое ≥ max(день события + 3 в 10:00, e1 + 40 ч), если раньше closesAt − 1 день (при «не присылать письма» — нет);
//   e3 — первое разрешённое ≥ max(closesAt − 2 дня, последнее письмо + 40 ч), если раньше closesAt − 3 ч.
// → { e1, e2, e3 } в мс (null — письма не будет / неизвестно)
const CHAIN_GAP = 40 * HOUR;
function spotChainTimes({ regMs, eventDay = null, closesAt = null, optOut = false, tz = 'Asia/Jerusalem' }) {
  const day = eventDay || T.parts(new Date(regMs), tz).ymd;
  const ok = (t) => slotFor(t, { tz, hours: '10:00-20:00', shabbat: true }).at;
  const d10 = (k) => T.localToUtc(T.addDays(day, k), 10, 0, tz).getTime();
  const close = Date.parse(closesAt || '');
  const before = (t, lim) => (t != null && (!Number.isFinite(close) || t < lim) ? t : null);
  const e1 = before(ok(Math.max(d10(1), regMs + 12 * HOUR)), close - DAY);
  const e2 = optOut || e1 == null ? null : before(ok(Math.max(d10(3), e1 + CHAIN_GAP)), close - DAY);
  const prev = e2 || e1;
  const e3 = Number.isFinite(close) && prev != null ? before(ok(Math.max(close - 2 * DAY, prev + CHAIN_GAP)), close - 3 * HOUR) : null;
  return { e1, e2, e3 };
}
// Нижние границы DM по дням писем: в день письма не раньше оценка + 15 мин (рассылка пачками) + 30 мин.
// extra — отдельные минимумы ({ymd, notBefore}); на один день берётся более поздний. → [{ymd, notBefore 'HH:MM'}]
function chainBounds(times, { tz = 'Asia/Jerusalem', batchMin = 15, gapMin = 30, extra = [] } = {}) {
  const m = new Map();
  const put = (ymd, hm) => { if (!m.has(ymd) || T.hm(hm) > T.hm(m.get(ymd))) m.set(ymd, hm); };
  for (const t of [times.e1, times.e2, times.e3]) {
    if (t == null) continue;
    const b = Math.ceil((t + (batchMin + gapMin) * MIN) / MIN) * MIN;
    put(T.parts(new Date(t), tz).ymd, T.timeHM(new Date(b).toISOString(), tz));
  }
  for (const x of extra.filter(Boolean)) put(x.ymd, x.notBefore);
  return [...m.entries()].map(([ymd, notBefore]) => ({ ymd, notBefore }));
}

// ---------- тексты (раздел 3, дословно) ----------
const A1N = 'התמונות שלכם מחכות 🙂 לחצו כדי להיכנס לגלריה 👇\n\nYour photos are waiting — tap to open the gallery 👇';
const A2N = 'רק עוד צעד קטן — אחרי הרשמה קצרה הגלריה נפתחת 🙂 👇\n\nOne small step left — the gallery opens right after a quick sign-up 👇';
const GALLERY_BTN = 'לגלריה 📸';
const withName = (n, rest, sep = ', ') => (n ? `${n}${sep}${rest}` : rest.charAt(0).toUpperCase() + rest.slice(1));
const A3 = {
  he: { l1: (n, d) => withName(n, `התמונות מעמדת AVA Spot מחכות לכם בגלריה עד ${d} — שמרו את האהובות 📥`), l2: 'ומתנה קטנה: ₪50 לצילום בסטודיו שלנו. הקוד כבר בקישור 👇', gallery: 'לגלריה 📥', gift: 'לקבל ₪50 🎁' },
  en: { l1: (n, d) => withName(n, `your AVA Spot photos are in the gallery until ${d} — save your favorites 📥`), l2: 'And a small gift: ₪50 toward a session at our studio. The code is already in the link 👇', gallery: 'Gallery 📥', gift: 'Claim ₪50 🎁' },
  ru: { l1: (n, d) => withName(n, `фото со Spot ждут вас в галерее до ${d} — сохраните любимые 📥`), l2: 'И небольшой подарок: ₪50 на съёмку в нашей студии. Код уже в ссылке 👇', gallery: 'Галерея 📥', gift: 'Забрать ₪50 🎁' },
};
const A4 = {
  notClaimed: {
    he: (n) => `היי ${n ? `${n} ` : ''}🙂 ה-₪50 שלכם לסטודיו עדיין מחכים. רוצים שנמצא לכם זמן נוח השבוע? ענו "כן" ונחזור אליכם עם שעות פנויות.`,
    en: (n) => `Hi ${n ? `${n} ` : ''}🙂 Your ₪50 for the studio is still waiting. Want us to find you a good time this week? Reply "yes" and we'll get back to you with available slots.`,
    ru: (n) => `Привет${n ? `, ${n}` : ''} 🙂 Ваши ₪50 на студию всё ещё ждут. Подобрать вам удобное время на этой неделе? Ответьте «да» — вернёмся со свободными слотами.`,
  },
  claimed: {
    he: (n) => `היי ${n ? `${n} ` : ''}🙂 ה-₪50 כבר בחשבון שלכם 🎉 רוצים שנמצא לכם זמן נוח בסטודיו השבוע? ענו "כן" ונחזור אליכם עם שעות פנויות.`,
    en: (n) => `Hi ${n ? `${n} ` : ''}🙂 Your ₪50 is already in your account 🎉 Want us to find you a good time at the studio this week? Reply "yes" and we'll get back to you with available slots.`,
    ru: (n) => `Привет${n ? `, ${n}` : ''} 🙂 ₪50 уже на вашем счету 🎉 Подобрать удобное время в студии на этой неделе? Ответьте «да» — вернёмся со свободными слотами.`,
  },
};
const MON_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MON_RU = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
// DATE — последний день, когда галерея открыта (closesAt − 1 мин: закрытие в 00:00 — это «до» предыдущего дня)
function closeDate(closesAt, lang, tz) {
  const t = Date.parse(closesAt || '');
  if (!Number.isFinite(t)) return null;
  const p = T.parts(new Date(t - MIN), tz);
  if (lang === 'en') return `${MON_EN[p.m - 1]} ${p.d}`;
  if (lang === 'ru') return `${p.d} ${MON_RU[p.m - 1]}`;
  return `${p.d}.${p.m}`;
}
// имя из формы: первое слово; пусто или похоже на email — без имени; первая буква заглавная (кроме иврита)
function firstName(name) {
  const s = String(name || '').trim();
  if (!s || s.includes('@') || /^\d+$/.test(s)) return '';
  const w = s.split(/\s+/)[0].slice(0, 30);
  const c = [...w][0];
  return /\p{Script=Hebrew}/u.test(c) ? w : c.toLocaleUpperCase() + w.slice(c.length);
}
// иврит: строка, у которой первая буква не еврейская (имя, латиница), начинается с U+200F (RLM), чтобы строка шла справа налево
function rtlLines(text) {
  return String(text).split('\n').map((l) => {
    const m = l.match(/\p{L}/u);
    return m && !/\p{Script=Hebrew}/u.test(m[0]) && !l.startsWith('\u200F') ? `\u200F${l}` : l;
  }).join('\n');
}
function withParam(url, k, v) {
  try { const u = new URL(url); u.searchParams.set(k, v); return u.toString(); } catch { return null; }
}
const validMc = (v) => /^\d{1,20}$/.test(String(v == null ? '' : v));

// ---------- запрос статуса гостя у ava-spot-server ----------
// GET ${SPOT_URL}/api/spot/mc-status?mc= (Bearer WA_INTERNAL_TOKEN) → { ok, registered, eventId, claimed, unsub, closesAt, booked }
function createSpotApi({ url, token, timeoutMs = 5000 }, fetchImpl = (...a) => fetch(...a)) {
  const configured = () => Boolean(url && token);
  async function status(mc) {
    if (!configured()) throw new Error('SPOT_URL или WA_INTERNAL_TOKEN не задан');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(`${url}/api/spot/mc-status?mc=${encodeURIComponent(mc)}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: ctrl.signal });
      let j = null; try { j = await r.json(); } catch { /* не JSON */ }
      if (!r.ok || !j || j.ok === false) throw new Error(`mc-status ${r.status}`);
      return { registered: Boolean(j.registered), eventId: j.eventId || null, claimed: j.claimed === true ? true : j.claimed === false ? false : null, unsub: Boolean(j.unsub), closesAt: j.closesAt || null,
        booked: j.booked === true ? true : j.booked === false ? false : null,
        // для восстановления, если /mc/spot/registered не дошёл
        emailOptOut: j.emailOptOut === true,
        name: j.name || null, lang: j.lang || null, galleryUrl: j.galleryUrl || null, giftUrl: j.giftUrl || null, regAt: j.regAt || null };
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('mc-status: таймаут');
      throw e;
    } finally { clearTimeout(timer); }
  }
  return { configured, status };
}

// ---------- воронка ----------
// Вопрос о времени (из A4, без приветствия) — для A3+ (A3 переносится на следующий день и несёт вопрос; A4 тогда нет)
const Q = {
  he: 'רוצים שנמצא לכם זמן נוח בסטודיו השבוע? ענו "כן" ונחזור אליכם עם שעות פנויות.',
  en: 'Want us to find you a good time at the studio this week? Reply "yes" and we\'ll get back to you with available slots.',
  ru: 'Подобрать удобное время в студии на этой неделе? Ответьте «да» — вернёмся со свободными слотами.',
};

// deps: send(key, text, buttons, why) — отправка карточки через ManyChat (окно 24 ч проверяет сама);
//       humanActive(key), isStop(text), mcMeta(key), signupLink(lang), loyalty (isMember)
function createMcSpot({ cfg, q, now, log, notifier, spotApi, loyalty, send, humanActive, isStop, mcMeta, signupLink, aiMode = null }) {
  const S = cfg.MC.spot;
  const C = cfg.MC.coins;
  const tz = cfg.TIMEZONE;
  const iso = (t = now()) => new Date(t).toISOString();
  const mode = () => S.mode;
  const ymd = (t) => T.parts(new Date(t), tz).ymd;
  const base = (visit) => ({ tz, blockDates: cfg.BLOCK_DATES, hours: visit ? S.visitHours : S.hours, shabbat: !visit });
  const winEnd = (lastIso) => Date.parse(lastIso) + DAY - S.marginMin * MIN;
  const signUrl = (mc) => `${S.signBase}/s/${encodeURIComponent(S.signCode)}?mc=${mc}&src=ig`;
  const ctx = (mc) => ({ kind: 'spot', phone: mcKey(mc) });
  const langOf = (l) => (['he', 'en', 'ru'].includes(l) ? l : 'he');
  const parseMeta = (j) => { try { return JSON.parse((j && j.meta) || '{}'); } catch { return {}; } };

  // Ключи «раз на гостя»: A1n/A2n — на визит (день скана по Израилю), A3/A4 — на событие Spot; B3 — раз на контакт.
  const VISIT = new Set(['A1n', 'A2n']);
  const BY_VISIT = new Set(['A1n', 'A2n', 'REC']); // REC — проверка регистрации через mc-status (без сообщения)
  const visitTag = (row) => ymd(Date.parse(row.scan_at || row.click_at || iso()));
  const eventTag = (row) => String(row.event_id || 'noevent').replace(/:/g, '_');
  const keyFor = (row, step) => (step === 'B3' ? `follow:${row.mc}:B3` : `spot:${row.mc}:${BY_VISIT.has(step) ? visitTag(row) : eventTag(row)}:${step}`);
  // A1n/A2n: только в день визита до конца «часов визита» (22:00) и в окне — через ночь не переносим
  // (кнопка ведёт на форму текущего события, утром это уже другой день / форма закрыта)
  const visitOpts = (row, lastIso) => {
    const endMin = T.hm(S.visitHours.split('-')[1]);
    const dayEnd = T.localToUtc(visitTag(row), Math.floor(endMin / 60), endMin % 60, tz).getTime();
    return { ...base(true), dir: 'forward', windowEndMs: Math.min(winEnd(lastIso), dayEnd) };
  };
  const sibling = (j, step) => j.key.replace(/:[^:]+$/, `:${step}`); // A3 того же события, что этот A4
  // зарегистрирован в этот визит (регистрация не раньше скана; 10 мин — запас на расхождение часов серверов)
  const regThisVisit = (row) => {
    if (!row.reg_at) return false;
    const v = Date.parse(row.scan_at || row.click_at || '');
    return !Number.isFinite(v) || Date.parse(row.reg_at) > v - 10 * MIN;
  };

  async function tg(html) {
    if (!notifier || !notifier.send) return;
    try { await notifier.send(html); } catch (e) { log('warn', `Telegram: ${e.message}`); }
  }
  const who = (mc) => { const m = mcMeta(mcKey(mc)) || {}; return `${m.igUsername ? `<b>@${esc(m.igUsername)}</b>` : esc(m.firstName || 'no name')} · <code>mc:${esc(mc)}</code>`; };

  // поставить / перепланировать; onlyNew — не трогать уже существующий
  function plan(key, mc, step, desiredMs, res, { onlyNew = false, meta = null } = {}) {
    const status = res.at != null ? 'scheduled' : 'skipped';
    const sendAt = res.at != null ? iso(res.at) : null;
    const reason = res.at != null ? res.how : res.skip;
    const m = meta ? JSON.stringify(meta) : null;
    const ins = q.jobAdd.run({ key, mc, step, status, send_at: sendAt, desired_at: iso(desiredMs), reason, meta: m, now: iso() });
    if (!ins.changes) {
      if (onlyNew) return q.jobGet.get(key);
      const ex = q.jobGet.get(key);
      if (!ex || !['scheduled', 'skipped'].includes(ex.status)) return ex;
      q.jobPlan.run(status, sendAt, iso(desiredMs), reason, m, iso(), ex.id);
    }
    log('info', status === 'scheduled' ? `${step}: на ${sendAt} (${reason})` : `${step}: пропуск — ${reason}`, ctx(mc));
    return q.jobGet.get(key);
  }
  const cancelKey = (key, step, mc, why) => { if (q.jobCancel.run(why, iso(), key).changes) log('info', `${step}: отменено — ${why}`, ctx(mc)); };
  const cancel = (row, steps, why) => { for (const s of steps) cancelKey(keyFor(row, s), s, row.mc, why); };

  // ---------- входы ----------
  // Скан пишется в любом режиме (нужен для подавления /mc/follow); сообщения при MC_SPOT=off не планируются.
  function onScan(m) {
    const t = now();
    const before = q.spotGet.get(m.id);
    q.spotScan.run({ mc: m.id, at: iso(t) });
    // новый визит (другой день) — незавершённые A3/A4 прошлого события больше не нужны
    const prev = before && (before.scan_at || before.reg_at);
    if (before && before.reg_at && prev && ymd(Date.parse(prev)) !== ymd(t)) cancel(before, ['A3', 'A4'], 'superseded by a new visit');
    // гость Spot получает SPOT50, а не «ещё ₪20» за регистрацию из воронки подписчика
    cancelKey(`follow:${m.id}:B3`, 'B3', m.id, 'Spot guest (scan) — gets SPOT50 instead');
    const row = q.spotGet.get(m.id);
    if (row.stopped_at) { log('info', 'Spot scan: гость писал STOP — без сообщений', ctx(m.id)); return { skipped: 'stopped' }; }
    if (mode() === 'off') { log('info', 'Spot scan: записан (MC_SPOT=off — без сообщений)', ctx(m.id)); return { skipped: 'MC_SPOT=off' }; }
    const desired = t + S.a1nMin * MIN;
    const job = plan(keyFor(row, 'A1n'), m.id, 'A1n', desired, slotFor(desired, { ...visitOpts(row, iso(t)), floorMs: t }), { onlyNew: true });
    planRec(row, t);
    log('info', 'Spot scan: spot_ig записан', ctx(m.id));
    return { ok: true, a1n: job && job.status };
  }

  // REC: через 90 мин после скана/нажатия — если /mc/spot/registered не пришёл, спросить mc-status (восстановление)
  function planRec(row, t) {
    const at = t + S.recoverMin * MIN;
    return plan(keyFor(row, 'REC'), row.mc, 'REC', at, { at, how: 'recovery check' });
  }

  // регистрация видна только в mc-status (новое событие) — восстанавливаем и планируем A3/A4 как обычно
  // Только регистрация ЭТОГО визита: regAt не раньше скана/нажатия − 10 мин (как regThisVisit). Иначе (старая регистрация,
  // нет regAt/eventId) — «не зарегистрирован в этом визите»: A1n/A2n не отменяются, A3 не ставится.
  function recoverFrom(st, row, why) {
    if (!st.registered || !st.eventId || !st.regAt) return false;
    if (row.reg_at && st.eventId === row.event_id) return false; // уже знаем
    const v = Date.parse(row.scan_at || row.click_at || '');
    const r = Date.parse(st.regAt);
    if (!Number.isFinite(r) || (Number.isFinite(v) && r <= v - 10 * MIN)) return false;
    log('warn', `${why}: регистрация найдена только через mc-status — восстанавливаем`, ctx(row.mc));
    onRegistered({ mc: row.mc, eventId: st.eventId, name: st.name, lang: st.lang, galleryUrl: st.galleryUrl, giftUrl: st.giftUrl, closesAt: st.closesAt, regAt: st.regAt, emailOptOut: Boolean(st.emailOptOut || st.unsub) });
    return true;
  }

  function onClick(m) {
    if (mode() === 'off') { log('info', 'Spot click: MC_SPOT=off — ничего не делаем', ctx(m.id)); return { skipped: 'MC_SPOT=off' }; }
    const t = now();
    q.spotClick.run({ mc: m.id, at: iso(t) });
    const row = q.spotGet.get(m.id);
    cancel(row, ['A1n'], 'clicked');
    if (row.stopped_at) return { skipped: 'stopped' };
    if (regThisVisit(row)) return { ok: true, a2n: 'registered' };
    const desired = t + S.a2nMin * MIN;
    const job = plan(keyFor(row, 'A2n'), m.id, 'A2n', desired, slotFor(desired, { ...visitOpts(row, iso(t)), floorMs: t }), { onlyNew: true });
    planRec(row, t);
    return { ok: true, a2n: job && job.status };
  }

  // body: { mc, eventId, name, lang, galleryUrl, giftUrl, closesAt, regAt, emailOptOut }
  function onRegistered(body) {
    const b = body || {};
    const mc = String(b.mc == null ? '' : b.mc).trim();
    if (!validMc(mc)) return { status: 400, json: { ok: false, error: 'invalid mc' } };
    if (mode() === 'off') { log('info', 'Spot registered: MC_SPOT=off — ничего не делаем', ctx(mc)); return { status: 200, json: { ok: true, skipped: 'MC_SPOT=off' } }; }
    const url = (v) => (/^https:\/\//.test(String(v || '')) ? String(v).slice(0, 600) : null);
    const isoOr = (v, d) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? new Date(t).toISOString() : d; };
    const eventId = String(b.eventId || '').slice(0, 80) || null;
    const before = q.spotGet.get(mc);
    q.spotReg.run({
      mc, reg_at: isoOr(b.regAt, iso()), event_id: eventId, name: String(b.name || '').trim().slice(0, 80) || null,
      lang: langOf(String(b.lang || '').toLowerCase().slice(0, 2)), gallery_url: url(b.galleryUrl), gift_url: url(b.giftUrl),
      closes_at: isoOr(b.closesAt, null), opt: b.emailOptOut ? 1 : 0, now: iso(),
    });
    const dup = Boolean(before && before.reg_at && (before.event_id || null) === eventId);
    const row = q.spotGet.get(mc);
    cancel(row, ['A1n', 'A2n', 'REC'], 'registered');
    if (dup) log('info', 'Spot registered: повтор того же события — расписание не меняем', ctx(mc));
    const a3 = planA3(row, { onlyNew: true });
    const a4 = dup ? q.jobGet.get(keyFor(row, 'A4')) : planA4(row);
    const out = (j) => (j ? { status: j.status, at: j.send_at, reason: j.reason, plus: Boolean(parseMeta(j).plus) } : null);
    return { status: 200, json: { ok: true, duplicate: dup, A3: out(a3), A4: out(a4) } };
  }

  const noMail = (row) => Boolean(row.email_opt_out); // «не присылать письма» в форме Spot: A3 только с галереей, без A4 и вопроса
  const e1Opts = (row) => ({ tz, blockDates: cfg.BLOCK_DATES, eventDay: eventDayOf(row.event_id) });
  const e1Day = (row) => e1DayFor(Date.parse(row.reg_at), e1Opts(row));
  const e1At = (row) => e1AtFor(Date.parse(row.reg_at), e1Opts(row));
  // границы DM по письмам цепочки (e1/e2/e3 + 45 мин) с отдельными минимумами extra
  const bounds = (row, extra = []) => chainBounds(spotChainTimes({ regMs: Date.parse(row.reg_at), eventDay: eventDayOf(row.event_id), closesAt: row.closes_at, optOut: noMail(row), tz }),
    { tz, batchMin: S.chainBatchMin, gapMin: S.chainGapMin, extra });
  // нижняя граница A3: T_reg + 1 ч; в пятницу (по Израилю) — T_reg + 30 мин (успеть до шаббата)
  const a3Floor = (reg) => reg + (T.parts(new Date(reg), tz).dow === 5 ? S.a3FriMin * MIN : S.a3MinHours * HOUR);
  const a4Desired = (row) => winEnd(row.last_at) - S.a4BeforeEndMin * MIN;
  // A4: интервал [max(now, A3 + 3 ч, границы дней писем, 10:00), windowEnd − 15 мин], часы и шаббат; никогда не в день A3.
  // Берём самое позднее допустимое ≤ windowEnd − 45 мин, иначе — самое раннее допустимое в интервале.
  const a4Opts = (row, a3At) => ({ ...base(false), floorMs: Math.max(now(), a3At + S.gapHours * HOUR), windowEndMs: winEnd(row.last_at) - S.a4EndMarginMin * MIN,
    e1: bounds(row, [{ ymd: ymd(a3At), notBefore: '23:59' }]) }); // '23:59' — весь день A3 закрыт
  function a4Slot(row, a3At) {
    const o = a4Opts(row, a3At);
    const back = slotFor(a4Desired(row), { ...o, dir: 'back' });
    if (back.at != null) return back;
    const fwd = slotFor(o.floorMs, { ...o, dir: 'forward' });
    if (fwd.at != null) return { at: fwd.at, how: 'earliest in window (latest before windowEnd − 45 min not allowed)' };
    return { skip: `${back.skip}; nothing allowed in [A3 + ${S.gapHours} h / chain bounds, windowEnd − ${S.a4EndMarginMin} min], not on A3 day` };
  }

  // A3: T_reg + 4 ч в тот же календарный день (позже, иначе раньше, но ≥ нижней границы). Не выходит — «A3+»:
  // на следующий день не раньше 12:00, текст A3 + вопрос о времени; A4 тогда не планируется.
  // В тот же день, но A4 по правилам не поместится — тоже A3+ (вопрос в A3), A4 не планируется.
  function planA3(row, opts = {}) {
    if (row.stopped_at) return null;
    const key = keyFor(row, 'A3');
    const reg = Date.parse(row.reg_at);
    const desired = reg + S.a3Hours * HOUR;
    if (!row.last_at) return plan(key, row.mc, 'A3', desired, { skip: 'no known chat activity (no scan/click/message) — window unknown' }, { ...opts, meta: { plus: false } });
    const e1 = { ymd: e1Day(row), notBefore: S.e1A3 };
    const o = { ...base(false), floorMs: Math.max(now(), a3Floor(reg)), windowEndMs: winEnd(row.last_at), e1: bounds(row, [e1]) };
    const regDay = ymd(reg);
    let r = null; let want = desired; let plus = false; let e1Used = bounds(row, [e1]);
    for (const dir of ['forward', 'back']) {
      const x = slotFor(desired, { ...o, dir });
      if (x.at != null && ymd(x.at) === regDay) { r = x; break; }
    }
    if (r && !noMail(row) && a4Slot(row, r.at).skip) { plus = true; r.how = `${r.how}; A3+ (A4 would not fit)`; }
    if (!r) {
      const nextDay = T.addDays(regDay, 1);
      // A3+ — следующий день ≥ 12:00; если настоящий день e1 другой — и там ≥ 12:00 (A3+ не совпадает с e1)
      e1Used = bounds(row, [{ ymd: nextDay, notBefore: S.e1A3 }, e1]);
      want = T.localToUtc(nextDay, ...S.e1A3.split(':').map(Number), tz).getTime();
      const e1t = e1At(row);
      const oPlus = { ...o, e1: e1Used, floorMs: Math.max(o.floorMs, e1t + S.e1GapMin * MIN) }; // A3+ ≥ e1 + 30 мин
      r = slotFor(want, oPlus);
      if (r.at != null) r.how = `A3+ next day (${r.how})`;
      else {
        // последняя попытка (решение Влада 2.12): A3+ в настоящий день e1 не раньше e1 + 60 мин, в окне и в часах
        const w2 = e1t + S.e1LastMin * MIN;
        const lastB = bounds(row);
        const r2 = slotFor(w2, { ...o, dir: 'forward', e1: lastB, floorMs: Math.max(o.floorMs, w2) });
        if (r2.at != null && ymd(r2.at) === e1.ymd) { r = r2; r.how = 'A3+ on e1 day (last attempt)'; want = w2; e1Used = bounds(row, [{ ymd: e1.ymd, notBefore: T.timeHM(iso(w2), tz) }]); } else r = { skip: `${r.skip}; last attempt on e1 day (≥ e1 + ${S.e1LastMin} min) does not fit either` };
      }
      plus = true;
    }
    const job = plan(key, row.mc, 'A3', want, r, { ...opts, meta: { plus, e1: e1Used } });
    if (job && (parseMeta(job).plus || noMail(row))) planA4(row); // A4 — пропуск
    return job;
  }

  // A4: как можно позже в окне — windowEnd − 45 мин, ближайшее разрешённое раньше; ≥ A3 + 3 ч; в день e1 ≥ 10:30
  function planA4(row) {
    if (row.stopped_at || !row.reg_at) return null;
    const key = keyFor(row, 'A4');
    const a3 = q.jobGet.get(keyFor(row, 'A3'));
    if (!row.last_at) return plan(key, row.mc, 'A4', now(), { skip: 'no known chat activity — window unknown' });
    const desired = a4Desired(row);
    if (noMail(row)) return plan(key, row.mc, 'A4', desired, { skip: 'email opt-out in Spot form — no A4' });
    if (a3 && parseMeta(a3).plus) return plan(key, row.mc, 'A4', desired, { skip: 'A3+ carries the slot question — no A4' });
    if (!a3 || !['scheduled', 'sending', 'sent', ...(mode() === 'dry' ? ['dry'] : [])].includes(a3.status)) return plan(key, row.mc, 'A4', desired, { skip: `A3 not planned (${a3 ? a3.status : 'none'})` });
    const res = a4Slot(row, Date.parse(a3.sent_at || a3.send_at));
    if (res.skip) res.skip = `${res.skip} (A4 must be ≥ A3 + ${S.gapHours} h)`;
    return plan(key, row.mc, 'A4', desired, res);
  }

  // /mc/inbound: T_last, STOP, перенос A4 (и A3, если он был пропущен из-за окна), ответ на A4 / A3+ → Telegram
  function onInbound(key, text) {
    const mc = mcId(key);
    const stop = isStop(text);
    if (stop) {
      cancelKey(`follow:${mc}:B3`, 'B3', mc, 'STOP');
      const r0 = q.spotGet.get(mc);
      q.spotStopAny.run(mc, iso(), 'STOP', iso()); // навсегда, в том числе до первого скана
      if (r0) { q.spotLast.run(iso(), iso(), mc); cancel(r0, [...A_STEPS, 'REC'], 'STOP'); }
      return { stop: true };
    }
    const row = q.spotGet.get(mc);
    if (!row) return null;
    q.spotLast.run(iso(), iso(), mc);
    const fresh = q.spotGet.get(mc);
    const a3 = fresh.reg_at ? q.jobGet.get(keyFor(fresh, 'A3')) : null;
    const a4 = fresh.reg_at ? q.jobGet.get(keyFor(fresh, 'A4')) : null;
    // предложение времени ушло: A4 или A3 с вопросом (A3+)
    // в dry предложение реально не уходило — ни Telegram, ни принудительного черновика
    const offer = [a4, a3].find((j) => j && j.status === 'sent' && (j.step === 'A4' || /\+question/.test(j.variant || '')));
    let notify = null; let forceDraft = false;
    if (offer && !fresh.replied_a4_at && now() - Date.parse(offer.sent_at) < 7 * DAY && q.spotReplied.run(iso(), iso(), mc).changes) {
      log('info', `${offer.step === 'A4' ? 'A4' : 'A3+'}: гость ответил на предложение времени`, ctx(mc));
      const lang = langOf(fresh.lang);
      const we = winEnd(fresh.last_at);
      const wp = T.parts(new Date(we), tz);
      const left = Math.max(0, Math.round((we - now()) / MIN));
      const closes = `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][wp.dow]} ${wp.d}.${wp.m} ${T.timeHM(iso(we), tz)} (Israel) · in ${Math.floor(left / 60)}h${String(left % 60).padStart(2, '0')}m`;
      const book = `${cfg.SITE_URL}${lang === 'en' ? '' : `/${lang}`}/book-online`;
      notify = tg(`💬 <b>Spot guest replied to slot offer</b> (${offer.step === 'A4' ? 'A4' : 'A3+'})\n${who(mc)} · lang ${lang.toUpperCase()}\n«${esc(String(text || '[attachment]').slice(0, 300))}»\nWindow closes ${closes}. Booking: ${esc(book)}\n${aiMode && aiMode() === 'off' ? 'AI off — reply manually.' : 'Draft only (no auto-reply).'}`);
      forceDraft = true;
    }
    if (fresh.reg_at && !fresh.stopped_at && !(fresh.closes_at && Date.parse(fresh.closes_at) <= now())) {
      // перепланируем (пока галерея события открыта) только пропуски из-за времени/окна; пропуск по mc-status (не зарегистрирован, отписан, бронь) — окончательный
      const replannable = (j) => !j || j.status === 'scheduled' || (j.status === 'skipped' && TIME_SKIP.test(j.reason || ''));
      if (a3 && a3.status === 'skipped' && replannable(a3)) planA3(fresh);
      const a4now = q.jobGet.get(keyFor(fresh, 'A4'));
      if (replannable(a4now)) planA4(fresh);
    }
    return { done: notify, forceDraft };
  }

  function onHandoff(key) {
    const mc = mcId(key);
    cancelKey(`follow:${mc}:B3`, 'B3', mc, 'handoff to Vlad');
    const row = q.spotGet.get(mc);
    if (row) cancel(row, ['A3', 'A4'], 'handoff to Vlad');
  }

  // гость Spot за последние MC_SPOT_IG_DAYS — приветствие нового подписчика не шлём (его подарок — SPOT50)
  function recentScan(key) {
    const row = q.spotGet.get(mcId(key));
    return Boolean(row && row.scan_at && now() - Date.parse(row.scan_at) < S.igDays * DAY);
  }

  // B3: после начисления за подписку (B2). Окно — от этого сообщения с почтой.
  function planB3(key, email, lang) {
    const mc = mcId(key);
    const t = now();
    const desired = t + C.b3Hours * HOUR;
    const c = q.chatGet.get(key);
    const last = c && c.last_inbound_at ? c.last_inbound_at : iso(t);
    return plan(`follow:${mc}:B3`, mc, 'B3', desired, slotFor(desired, { ...base(false), floorMs: t + C.b3MinHours * HOUR, windowEndMs: winEnd(last) }), { onlyNew: true, meta: { email, lang: langOf(lang) } });
  }

  // ---------- отправка ----------
  async function deliver(j, key, text, buttons, why) {
    const dry = j.step !== 'B3' && mode() === 'dry';
    if (dry) {
      q.jobDone.run('dry', 'dry: not sent', j.variant || null, iso(), iso(), j.id);
      log('info', `DRY ${j.step}: ушло бы — ${text.slice(0, 100)}${buttons.length ? ` [${buttons.map((b) => b.caption).join(' | ')}]` : ''}`, ctx(j.mc));
      if (j.step === 'A3' || j.step === 'A4') await tg(`🧪 <b>[dry] Spot ${j.step}</b> would be sent now${j.variant ? ` (${esc(j.variant)})` : ''}\n${who(j.mc)}`);
      return 'dry';
    }
    try {
      await send(key, text, buttons, `${j.step} (${why})`);
      q.jobDone.run('sent', null, j.variant || null, iso(), iso(), j.id);
      log('info', `${j.step}: отправлено`, ctx(j.mc));
      return 'sent';
    } catch (e) {
      const closed = e.windowClosed || /окно закрыто/.test(e.message);
      q.jobDone.run(closed ? 'skipped' : 'failed', String(e.message).slice(0, 300), null, null, iso(), j.id);
      log(closed ? 'info' : 'error', `${j.step}: не отправлено — ${e.message}`, ctx(j.mc));
      return closed ? 'skipped' : 'failed';
    }
  }

  const done = (j, status, reason) => { q.jobDone.run(status, String(reason).slice(0, 300), null, null, iso(), j.id); log('info', `${j.step}: ${status} — ${reason}`, ctx(j.mc)); return status; };

  async function runJob(j0) {
    if (!q.jobClaim.run(iso(), j0.id, iso()).changes) return null; // отметка до отправки: второй раз не пойдёт
    const j = { ...j0 };
    const key = mcKey(j.mc);
    const meta = parseMeta(j);
    // сильно просроченное (сервис стоял, планировщик не работал): A1n/A2n/B3 — не досылаем задним числом;
    // A3/A4 — перепланируем по правилам на остаток окна (ниже, когда известна запись гостя)
    const late = now() - Date.parse(j.send_at);
    const stale = j.step !== 'REC' && late > (VISIT.has(j.step) ? 30 * MIN : 2 * HOUR);
    if (stale && !['A3', 'A4'].includes(j.step)) return done(j, 'skipped', `stale: ${Math.round(late / MIN)} min overdue`);
    // сейчас разрешённое время? (после простоя / повтора — не ночью и не в шаббат); нет — переносим вперёд в пределах окна
    const gate = (o) => {
      const r = slotFor(now(), { ...o, dir: 'forward', floorMs: now() });
      if (r.skip) return done(j, 'skipped', `no allowed time left in window: ${r.skip}`);
      if (r.at > now() + MIN) { q.jobRetry.run(iso(r.at), 'deferred to allowed time', iso(), j.id); log('info', `${j.step}: перенос на ${iso(r.at)} (сейчас нельзя)`, ctx(j.mc)); return 'deferred'; }
      return null;
    };
    // между серверными сообщениями одного контакта ≥ 3 ч (A3/A4/B3 вместе); ближе — перенос по правилам, иначе пропуск
    const msgGap = (o) => {
      const last = (q.jobLastSent.get(j.mc, j.id, mode() === 'dry' ? 'dry' : 'sent') || {}).at; // в on dry не считается
      const free = last ? Date.parse(last) + S.msgGapHours * HOUR : 0;
      if (!last || free <= now()) return null;
      const r = slotFor(free, { ...o, dir: 'forward', floorMs: free });
      if (r.skip) return done(j, 'skipped', `less than ${S.msgGapHours} h after previous message; ${r.skip}`);
      q.jobRetry.run(iso(r.at), `gap ${S.msgGapHours} h after previous message`, iso(), j.id);
      log('info', `${j.step}: ${S.msgGapHours} ч после прошлого сообщения — перенос на ${iso(r.at)}`, ctx(j.mc));
      return 'deferred';
    };
    const retryLater = (o, why) => {
      const r = slotFor(now() + S.statusRetryMin * MIN, { ...o, dir: 'forward', floorMs: now() });
      if (r.at != null) { q.jobRetry.run(iso(r.at), why.slice(0, 300), iso(), j.id); log('warn', `${j.step}: ${why} — повтор в ${iso(r.at)}`, ctx(j.mc)); return 'retry'; }
      return done(j, 'skipped', `${why}; no allowed time left in window`);
    };

    if (j.step === 'B3') {
      if (C.mode !== 'on') return done(j, 'skipped', 'MC_COINS=off');
      if (humanActive(key)) return done(j, 'cancelled', 'Vlad is handling this chat');
      if (recentScan(key)) return done(j, 'cancelled', 'Spot guest (scan within 7 days) — gets SPOT50 instead');
      const c = q.chatGet.get(key);
      if (!c || !c.last_inbound_at || winEnd(c.last_inbound_at) <= now()) return done(j, 'skipped', 'window closed');
      const ob = { ...base(false), windowEndMs: winEnd(c.last_inbound_at) };
      const g = gate(ob); if (g) return g;
      const gp = msgGap(ob); if (gp) return gp;
      if (!loyalty || !loyalty.isMember) return done(j, 'skipped', 'membership not checked (no Wix access) — B3 not sent');
      let member;
      try { member = await loyalty.isMember(meta.email); } catch (e) {
        log('warn', `B3: проверить участника Wix нельзя — не шлём: ${e.message}`, ctx(j.mc));
        return done(j, 'skipped', `membership check failed — B3 not sent: ${e.message}`);
      }
      if (member) return done(j, 'skipped', 'already a site member');
      const lang = langOf(meta.lang);
      const { B3 } = require('./mcCoins');
      const link = signupLink(lang);
      const text = B3[lang](C.signupAmount, `${link}${link.includes('?') ? '&' : '?'}utm_source=instagram&utm_medium=instagram&utm_campaign=follow-b3`);
      return deliver(j, key, lang === 'he' ? rtlLines(text) : text, [], 'follow signup reminder');
    }

    if (mode() === 'off') { q.jobRetry.run(j.send_at, 'MC_SPOT=off — paused', iso(), j.id); return 'paused'; }
    const row = q.spotGet.get(j.mc);
    if (!row) return done(j, 'skipped', 'no spot record');
    if (row.stopped_at) return done(j, 'cancelled', `stopped (${row.stop_reason || 'STOP'})`);
    if (j.key !== keyFor(row, j.step)) return done(j, 'skipped', 'superseded by a newer visit / event');

    if (j.step === 'REC') {
      if (regThisVisit(row)) return done(j, 'skipped', 'not needed: registration received');
      if (!spotApi || !spotApi.configured()) return done(j, 'skipped', 'mc-status not configured');
      let st;
      try { st = await spotApi.status(j.mc); } catch (e) { return done(j, 'skipped', `mc-status unavailable: ${e.message}`); }
      if (recoverFrom(st, row, 'REC')) return done(j, 'done', 'registration recovered from mc-status');
      return done(j, 'skipped', 'not registered (mc-status)');
    }
    if (stale) {
      q.jobRetry.run(j.send_at, `stale (${Math.round(late / MIN)} min overdue) — replanning`, iso(), j.id);
      log('warn', `${j.step}: просрочен на ${Math.round(late / MIN)} мин — перепланируем на остаток окна`, ctx(j.mc));
      const nj = j.step === 'A3' ? planA3(row) : planA4(row);
      return nj ? `replanned:${nj.status}` : 'replanned';
    }
    if (!row.last_at || winEnd(row.last_at) <= now()) return done(j, 'skipped', 'Instagram 24 h window closed');
    const wEnd = winEnd(row.last_at);

    if (j.step === 'A1n' || j.step === 'A2n') {
      if (j.step === 'A1n' && row.click_at) return done(j, 'cancelled', 'clicked');
      if (regThisVisit(row)) return done(j, 'cancelled', 'registered');
      const g = gate(visitOpts(row, row.last_at)); if (g) return g;
      if (spotApi && spotApi.configured()) {
        try {
          const st = await spotApi.status(j.mc);
          // регистрация этого визита (новое событие или у нас регистраций не было) — восстановление, A1n/A2n не нужен
          if (recoverFrom(st, row, j.step)) return done(j, 'cancelled', 'registered (mc-status)');
        } catch (e) { log('info', `${j.step}: mc-status недоступен (${e.message}) — решаем по своим данным`, ctx(j.mc)); }
      }
      return deliver(j, key, j.step === 'A1n' ? A1N : A2N, [{ caption: GALLERY_BTN, url: signUrl(j.mc) }], 'spot nudge');
    }

    // A3 / A4
    if (humanActive(key)) return done(j, 'cancelled', 'handoff / Vlad is handling this chat');
    let a3 = null; let o;
    if (j.step === 'A3') o = { ...base(false), windowEndMs: wEnd, e1: bounds(row, [].concat(meta.e1 || { ymd: e1Day(row), notBefore: S.e1A3 })) };
    else {
      a3 = q.jobGet.get(sibling(j, 'A3'));
      // в режиме on A3 должен быть реально отправлен (dry не считается)
      if (!a3 || !(a3.status === 'sent' || (mode() === 'dry' && a3.status === 'dry'))) return done(j, 'skipped', `A3 not sent (${a3 ? a3.status : 'none'})`);
      if (/\+question/.test(a3.variant || '')) return done(j, 'skipped', 'A3+ already asked the slot question');
      if (noMail(row)) return done(j, 'skipped', 'email opt-out — no A4');
      o = { ...base(false), windowEndMs: wEnd - S.a4EndMarginMin * MIN, e1: bounds(row, [{ ymd: ymd(Date.parse(a3.sent_at)), notBefore: '23:59' }]) }; // не в день A3
      if (Date.parse(a3.sent_at) + S.gapHours * HOUR > now()) return done(j, 'skipped', `less than ${S.gapHours} h after A3`);
    }
    const g = gate(o); if (g) return g;
    const gp = msgGap(o); if (gp) return gp;
    if (j.step === 'A3') {
      // гость писал < 30 мин назад — A3 через 30 мин после его сообщения (по правилам времени и окна)
      const li = q.mcLastIn.get(key);
      const liAt = li ? Date.parse(li.at) : NaN;
      if (Number.isFinite(liAt) && now() - liAt < S.a3AfterInMin * MIN) {
        const r = slotFor(liAt + S.a3AfterInMin * MIN, { ...o, dir: 'forward', floorMs: now() });
        if (r.skip) return done(j, 'skipped', `guest wrote recently; ${r.skip}`);
        q.jobRetry.run(iso(r.at), 'guest wrote < 30 min ago', iso(), j.id);
        log('info', `A3: гость писал недавно — перенос на ${iso(r.at)}`, ctx(j.mc));
        return 'deferred';
      }
    }
    let st;
    try { st = await spotApi.status(j.mc); } catch (e) { return retryLater(o, `mc-status unavailable: ${e.message}`); }
    if (!st.registered) return done(j, 'skipped', 'not registered (mc-status)');
    const optOut = noMail(row) || st.unsub || st.emailOptOut; // отписан от писем — только галерея, без подарка, A4 и вопроса
    const lang = langOf(row.lang);
    const name = row.name_conflict ? '' : firstName(row.name);
    j.variant = st.claimed === true ? 'claimed' : st.claimed === false ? 'not_claimed' : 'claimed_unknown';

    if (j.step === 'A3') {
      const closes = st.closesAt || row.closes_at;
      if (closes && Date.parse(closes) <= now()) return done(j, 'skipped', 'gallery already closed');
      const date = closeDate(closes, lang, tz);
      if (!date) return done(j, 'skipped', 'no gallery close date');
      const t = A3[lang];
      const btns = [];
      const gal = row.gallery_url && withParam(row.gallery_url, 'c', 'dm-a3');
      if (gal) btns.push({ caption: t.gallery, url: gal });
      const gift = st.claimed !== true && !optOut;
      if (gift) {
        const gUrl = (row.gift_url && withParam(row.gift_url, 'c', 'dm-a3')) || 'https://www.anivea.com/account/my-account?promo=SPOT50&utm_source=ava-spot&utm_medium=instagram&utm_campaign=spot-dm-a3';
        btns.push({ caption: t.gift, url: gUrl });
      }
      if (!btns.length) return done(j, 'skipped', 'no links (no galleryUrl, gift not offered)');
      let text = gift ? `${t.l1(name, date)}\n${t.l2}` : t.l1(name, date);
      const plus = Boolean(meta.plus);
      if (optOut) {
        j.variant += '+optout';
        log('info', 'A3: гость отказался от писем — только галерея, без подарка и вопроса', ctx(j.mc));
      } else if (plus && st.booked === true) {
        j.variant += '+booked';
        log('info', 'A3+: у гостя уже есть бронь (mc-status booked) — без вопроса о времени, как обычный A3', ctx(j.mc));
      } else if (plus) {
        j.variant += '+question';
        text = `${text}\n\n${Q[lang]}`;
      }
      if (lang === 'he') text = rtlLines(text);
      const r = await deliver(j, key, text, btns, plus ? 'spot gallery + gift + slot question (A3+)' : 'spot gallery + gift');
      if ((r === 'sent' || r === 'dry') && !plus && !optOut) planA4(q.spotGet.get(j.mc)); // A4 ≥ A3 (факт) + 3 ч
      return r;
    }

    // A4
    if (st.unsub || st.emailOptOut) return done(j, 'skipped', 'unsubscribed / email opt-out (mc-status) — no A4');
    if (st.booked === true) return done(j, 'skipped', 'guest already booked (mc-status booked)');
    if (st.booked == null) log('info', 'A4: бронь — not checked (mc-status booked=null)', ctx(j.mc));
    const tpl = st.claimed === true ? A4.claimed : A4.notClaimed;
    return deliver(j, key, lang === 'he' ? rtlLines(tpl[lang](name)) : tpl[lang](name), [], 'slot offer');
  }

  let busy = false;
  async function processDue() {
    if (busy) return 0;
    busy = true;
    let n = 0;
    try {
      // зависшие «sending» (рестарт посреди отправки) — не повторяем: могло уйти
      for (const j of q.jobsStuck.all(iso(now() - 10 * MIN))) done(j, 'failed', 'stuck in sending (restart?) — not retried');
      for (const j of q.jobsDue.all(iso())) {
        if (j.step !== 'B3' && mode() === 'off') continue;
        try { await runJob(j); n++; } catch (e) {
          log('error', `${j.step}: ${e.message}`, ctx(j.mc));
          q.jobDone.run('failed', String(e.message).slice(0, 300), null, null, iso(), j.id);
        }
      }
    } finally { busy = false; }
    return n;
  }

  function counts() {
    const since = iso(now() - 30 * DAY);
    const jobs = {};
    for (const r of q.jobCounts.all(since)) { jobs[r.step] = jobs[r.step] || {}; jobs[r.step][r.status] = r.n; }
    return { mode: mode(), statusApi: Boolean(spotApi && spotApi.configured()), last30d: { ...q.spotCounts.get(since), jobs } };
  }

  return { onScan, onClick, onRegistered, onInbound, onHandoff, recentScan, planB3, processDue, counts, runJob };
}

module.exports = { slotFor, createMcSpot, createSpotApi, closeDate, firstName, withParam, validMc, isSpotShabbat, A1N, A2N, A3, A4, Q, GALLERY_BTN, rtlLines, e1DayFor, e1AtFor, eventDayOf, spotChainTimes, chainBounds };
