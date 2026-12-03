// Воронка A «гость Spot через Instagram» (спецификация 2.12.2026, разделы 1–13; раунды 7–8).
//  • /mc/spot/scan   (ManyChat External Request в A1)  → spot_ig, A1i «знакомство» (скан + 60 мин), REC (+90 мин);
//  • /mc/spot/click  (External Request в A2)           → окно 24 ч, REC (+90 мин);
//  • /mc/spot/registered (ava-spot-server, Bearer)     → A3 (подарок 24 ч) и A4 (напоминание о дедлайне) по правилам времени;
//  • /mc/inbound — T_last, перенос A3/A4, STOP; передача Владу — отмена A3/A4.
// Отправка — ManyChat sendContent v2 (текст + URL-кнопки), только внутри 24-часового окна Instagram.
const T = require('./time');
const { mcKey, mcId } = require('./manychat');
const { esc } = require('./notify');

const MIN = 60e3; const HOUR = 60 * MIN; const DAY = 24 * HOUR;
const TIME_SKIP = /window|no allowed time|nothing allowed|A3 not planned|A3 not sent|less than/;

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
  if (!(winEnd >= floor)) return { skip: `window closed (window end ${fmt(winEnd)} < not-before ${fmt(floor)})` };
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
// первое разрешённое время (10:00–20:00; шаббат пт 14:00 – сб 20:00 — только при shabbat=true) ≥ max(день события + 1 в 10:00, регистрация + 12 ч).
// eventDay — день события из eventId (`YYYY-MM-DD-<точка>`, как создаёт spotDay.js), иначе день регистрации.
// e1AtFor → момент e1 (мс); e1DayFor → его день 'YYYY-MM-DD'.
const eventDayOf = (eventId) => { const m = String(eventId || '').match(/^(\d{4}-\d{2}-\d{2})/); return m ? m[1] : null; };
function e1AtFor(regMs, { tz = 'Asia/Jerusalem', blockDates = [], eventDay = null, shabbat = false } = {}) {
  const day = eventDay || T.parts(new Date(regMs), tz).ymd;
  const d1 = T.localToUtc(T.addDays(day, 1), 10, 0, tz).getTime();
  const r = slotFor(Math.max(d1, regMs + 12 * HOUR), { tz, blockDates, hours: '10:00-20:00', shabbat });
  return r.at != null ? r.at : d1;
}
function e1DayFor(regMs, opts = {}) { return T.parts(new Date(e1AtFor(regMs, opts)), opts.tz || 'Asia/Jerusalem').ymd; }

// Оценка писем цепочки Spot гостю (spotChain.js due(): часы 10–20, шаббат — только при shabbat=true, пауза между письмами 40 ч):
//   e1 — первое разрешённое ≥ max(день события + 1 в 10:00, T_reg + 12 ч), если раньше closesAt − 1 день;
//   e2 — первое разрешённое ≥ max(день события + 3 в 10:00, e1 + 40 ч), если раньше closesAt − 1 день; только при marketing && !optOut;
//   e3 — первое разрешённое ≥ max(closesAt − 2 дня, последнее письмо + 40 ч), если раньше closesAt − 3 ч.
// → { e1, e2, e3 } в мс (null — письма не будет / неизвестно)
const CHAIN_GAP = 40 * HOUR;
// shabbat — учитывать ли паузу пт 14:00 – сб 20:00 у писем (Spot: SPOT_CHAIN_SHABBAT; с 2.12 off; здесь MC_SPOT_CHAIN_SHABBAT=on)
function spotChainTimes({ regMs, eventDay = null, closesAt = null, optOut = false, marketing = true, tz = 'Asia/Jerusalem', shabbat = false }) {
  const day = eventDay || T.parts(new Date(regMs), tz).ymd;
  const ok = (t) => slotFor(t, { tz, hours: '10:00-20:00', shabbat }).at;
  const d10 = (k) => T.localToUtc(T.addDays(day, k), 10, 0, tz).getTime();
  const close = Date.parse(closesAt || '');
  const before = (t, lim) => (t != null && (!Number.isFinite(close) || t < lim) ? t : null);
  const e1 = before(ok(Math.max(d10(1), regMs + 12 * HOUR)), close - DAY);
  const e2 = optOut || !marketing || e1 == null ? null : before(ok(Math.max(d10(3), e1 + CHAIN_GAP)), close - DAY);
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

// ---------- тексты (спецификация: раздел 3 и раунд 7, дословно) ----------
// A1i «знакомство»: ~60 мин после скана, всем сканировавшим, раз на визит; без кнопки — ссылка MC_SPOT_INTRO_URL последней строкой
const A1I = 'תודה שעצרתם בעמדת AVA Spot 🤍 רוצים להכיר אותנו קצת יותר? ככה זה נראה בסטודיו שלנו 👇\n\nThanks for stopping by AVA Spot 🤍 Want to get to know us a little better? Here\'s what our studio looks like 👇';
const withName = (n, rest, sep = ', ') => (n ? `${n}${sep}${rest}` : rest.charAt(0).toUpperCase() + rest.slice(1));
// HH:MM дедлайна; «завтра», если дедлайн не в день отправки
const until = (lang, hhmm, tomorrow) => (tomorrow ? ({ he: `מחר ב-${hhmm}`, en: `tomorrow ${hhmm}`, ru: `завтра ${hhmm}` }[lang]) : hhmm);
// A3, вторая строка (раунд 13): дедлайн завтра — «24 часа, до завтра HH:MM»; дедлайн сегодня (A3 на следующий день) — «до сегодня HH:MM» без «24 часа»
const A3 = {
  he: { l2small: 'ומתנה קטנה: ₪50 לצילום בסטודיו שלנו. הקוד כבר בקישור 👇', l1: (n, d) => withName(n, `התמונות מעמדת AVA Spot מחכות לכם בגלריה עד ${d} — שמרו את האהובות 📥`), l2: (hm, tmr) => `ומתנה: ₪50 לצילום בסטודיו שלנו — ההצעה בתוקף ${tmr ? `24 שעות, עד מחר ב-${hm}` : `עד היום ב-${hm}`}. הקוד כבר בקישור 👇`, gallery: 'לגלריה 📥', gift: 'לקבל ₪50 🎁' },
  en: { l2small: 'And a small gift: ₪50 toward a session at our studio. The code is already in the link 👇', l1: (n, d) => withName(n, `your AVA Spot photos are in the gallery until ${d} — save your favorites 📥`), l2: (hm, tmr) => `And a gift: ₪50 toward a session at our studio — ${tmr ? `valid for 24 hours, until tomorrow ${hm}` : `valid until today ${hm}`}. The code is already in the link 👇`, gallery: 'Gallery 📥', gift: 'Claim ₪50 🎁' },
  ru: { l2small: 'И небольшой подарок: ₪50 на съёмку в нашей студии. Код уже в ссылке 👇', l1: (n, d) => withName(n, `фото со Spot ждут вас в галерее до ${d} — сохраните любимые 📥`), l2: (hm, tmr) => `И подарок: ₪50 на съёмку в нашей студии — предложение действует ${tmr ? `24 часа, до завтра ${hm}` : `до сегодня ${hm}`}. Код уже в ссылке 👇`, gallery: 'Галерея 📥', gift: 'Забрать ₪50 🎁' },
};
// A4 — последнее напоминание о дедлайне. N часов — вниз; < 1 ч — «меньше часа»; ровно 1 ч — единственное число.
const A4 = {
  he: (n, h, u) => withName(n, `תזכורת קטנה: ה-₪50 שלכם לסטודיו בתוקף עוד ${h < 1 ? 'פחות משעה' : h === 1 ? 'כשעה' : `כ-${h} שעות`} (עד ${u}). אחרי זה ההצעה נעלמת גם מהגלריה 👇`),
  en: (n, h, u) => withName(n, `a quick reminder: your ₪50 for the studio is valid for ${h < 1 ? 'less than an hour' : `about ${h} more hour${h === 1 ? '' : 's'}`} (until ${u}). After that the offer disappears from the gallery too 👇`),
  ru: (n, h, u) => withName(n, `небольшое напоминание: ваши ₪50 на студию действуют ещё ${h < 1 ? 'меньше часа' : `около ${h} ч`} (до ${u}). Потом предложение исчезнет и из галереи 👇`),
  btn: { he: 'לקבל ₪50 🎁', en: 'Claim ₪50 🎁', ru: 'Забрать ₪50 🎁' },
};
// A4g — сертификат (раунд 9): гостю, который уже забрал ₪50 (claimed) или записался (booked); кнопка → offerUrl
const A4G = {
  he: (n) => withName(n, 'שמחים שנהניתם 🤍 רוצים לפנק גם מישהו קרוב? שובר מתנה לצילום באווא מגיע למייל תוך דקה 👇'),
  en: (n) => withName(n, 'glad you enjoyed it 🤍 Want to treat someone close too? An AVA photo session gift card arrives by email in a minute 👇'),
  ru: (n) => withName(n, 'рады, что вам понравилось 🤍 Хотите порадовать кого-то близкого? Сертификат на съёмку в AVA придёт на почту за минуту 👇'),
  btn: { he: 'לשובר מתנה 🎁', en: 'Gift card 🎁', ru: 'Сертификат 🎁' },
};
const OFFER_FALLBACK = 'https://www.anivea.com/gift?utm_source=instagram&utm_medium=instagram&utm_campaign=spot-dm&utm_content=dm-a4g';
const GIFT_FALLBACK = (c) => `https://www.anivea.com/account/my-account?promo=SPOT50&utm_source=ava-spot&utm_medium=instagram&utm_campaign=spot-${c}`;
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
// GET ${SPOT_URL}/api/spot/mc-status?mc= (Bearer WA_INTERNAL_TOKEN) →
//   { ok, registered, eventId, claimed, booked, unsub, closesAt, emailOptOut, marketing, giftDeadline, name, lang, galleryUrl, giftUrl, regAt }
const tri = (v) => (v === true ? true : v === false ? false : null);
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
      return { registered: Boolean(j.registered), eventId: j.eventId || null, claimed: tri(j.claimed), unsub: Boolean(j.unsub), closesAt: j.closesAt || null,
        booked: tri(j.booked), emailOptOut: j.emailOptOut === true, marketing: j.marketing === false ? false : null,
        giftDeadline: Object.prototype.hasOwnProperty.call(j, 'giftDeadline') ? (j.giftDeadline || null) : undefined, // null — дедлайна нет; undefined — поля нет
        offerUrl: j.offerUrl || null,
        // для восстановления, если /mc/spot/registered не дошёл
        name: j.name || null, lang: j.lang || null, galleryUrl: j.galleryUrl || null, giftUrl: j.giftUrl || null, regAt: j.regAt || null };
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('mc-status: таймаут');
      throw e;
    } finally { clearTimeout(timer); }
  }
  // Сторис гостя Spot (раунд 8): POST ${SPOT_URL}/api/spot/mc-story {mc} (Bearer) → { ok, awarded, amount, lang, name, reason }.
  // Spot начисляет 5 коинов по почте гостя (раз в 30 дней на почту, idempotencyKey).
  async function story(mc) {
    if (!configured()) throw new Error('SPOT_URL или WA_INTERNAL_TOKEN не задан');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(`${url}/api/spot/mc-story`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ mc: String(mc) }), signal: ctrl.signal });
      let j = null; try { j = await r.json(); } catch { /* не JSON */ }
      if (j && /not.?found/i.test(String(j.reason || ''))) return { ok: false, notFound: true, awarded: false, amount: null, lang: j.lang || null, name: null, reason: String(j.reason) };
      if (!r.ok || !j || j.ok === false) throw new Error(`mc-story ${r.status}${j && j.reason ? `: ${j.reason}` : ''}`);
      return { ok: true, awarded: j.awarded === true, amount: Number(j.amount) || null, lang: j.lang || null, name: j.name || null, reason: j.reason || null };
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('mc-story: таймаут');
      throw e;
    } finally { clearTimeout(timer); }
  }
  return { configured, status, story };
}

// ---------- воронка ----------
// deps: send(key, text, buttons, why) — отправка карточки через ManyChat (окно 24 ч проверяет сама);
//       humanActive(key), isStop(text), mcMeta(key)
function createMcSpot({ cfg, q, now, log, notifier, spotApi, send, humanActive, isStop, mcMeta }) {
  const S = cfg.MC.spot;
  const C = cfg.MC.coins;
  const tz = cfg.TIMEZONE;
  const iso = (t = now()) => new Date(t).toISOString();
  const mode = () => S.mode;
  const ymd = (t) => T.parts(new Date(t), tz).ymd;
  // шаббат для DM снят (раунд 7: Spot работает и в шаббат); часы остаются; Йом Кипур — как везде
  const base = (visit) => ({ tz, blockDates: cfg.BLOCK_DATES, hours: visit ? S.visitHours : S.hours, shabbat: false });
  const winEnd = (lastIso) => Date.parse(lastIso) + DAY - S.marginMin * MIN;
  const ctx = (mc) => ({ kind: 'spot', phone: mcKey(mc) });
  const langOf = (l) => (['he', 'en', 'ru'].includes(l) ? l : 'he');
  const parseMeta = (j) => { try { return JSON.parse((j && j.meta) || '{}'); } catch { return {}; } };
  const noMail = (row) => Boolean(row.email_opt_out); // «не присылать письма»: A3 только с галереей, без A4

  // Ключи «раз на гостя»: A1i и REC — на визит (день скана по Израилю), A3/A4 — на событие Spot.
  const VISIT = new Set(['A1i']);
  const BY_VISIT = new Set(['A1i', 'REC']); // REC — проверка регистрации через mc-status (без сообщения)
  const visitTag = (row) => ymd(Date.parse(row.scan_at || row.click_at || iso()));
  const eventTag = (row) => String(row.event_id || 'noevent').replace(/:/g, '_');
  const keyFor = (row, step) => `spot:${row.mc}:${BY_VISIT.has(step) ? visitTag(row) : eventTag(row)}:${step}`;
  const sibling = (j, step) => j.key.replace(/:[^:]+$/, `:${step}`); // A3 того же события, что этот A4
  // зарегистрирован в этот визит (регистрация не раньше скана; 10 мин — запас на расхождение часов серверов)
  // последняя регистрация того же события (повтор формы / вторая почта пары): d0 = она + 5 мин (раунд 13)
  const lastRegMs = (row) => Math.max(Date.parse(row.reg_at || '') || 0, Date.parse(row.last_reg_at || '') || 0);
  const regThisVisit = (row) => {
    if (!row.reg_at) return false;
    const v = Date.parse(row.scan_at || row.click_at || '');
    return !Number.isFinite(v) || lastRegMs(row) > v - 10 * MIN;
  };
  const noMarketing = (row) => row.marketing === 0; // marketing=false: в директе подарка нет (как в d0) — A3 без строки подарка, без A4/A4g
  // A1i: только в день визита до конца «часов визита» (22:00) и в окне — через ночь не переносим
  const visitOpts = (row, lastIso) => {
    const endMin = T.hm(S.visitHours.split('-')[1]);
    const dayEnd = T.localToUtc(visitTag(row), Math.floor(endMin / 60), endMin % 60, tz).getTime();
    return { ...base(true), dir: 'forward', windowEndMs: Math.min(winEnd(lastIso), dayEnd) };
  };
  // дедлайн подарка ₪50 для гостя из Instagram: giftDeadline из Spot или T_reg + 24 ч
  // дедлайн подарка: giftDeadline из Spot; поле было и равно null → дедлайна нет (гость обычного QR) → null;
  // поля не было вовсе → T_reg + 24 ч
  const deadlineOf = (row) => {
    if (row.no_deadline) return null;
    const d = Date.parse(row.gift_deadline || '');
    return Number.isFinite(d) ? d : Date.parse(row.reg_at) + S.giftHours * HOUR;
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
    const row = q.spotGet.get(m.id);
    if (row.stopped_at) { log('info', 'Spot scan: гость писал STOP — без сообщений', ctx(m.id)); return { skipped: 'stopped' }; }
    if (mode() === 'off') { log('info', 'Spot scan: записан (MC_SPOT=off — без сообщений)', ctx(m.id)); return { skipped: 'MC_SPOT=off' }; }
    let a1i = null;
    if (!S.introUrl) log('info', 'A1i: MC_SPOT_INTRO_URL не задан — знакомство не планируем', ctx(m.id));
    else {
      const desired = t + S.introMin * MIN;
      a1i = plan(keyFor(row, 'A1i'), m.id, 'A1i', desired, slotFor(desired, { ...visitOpts(row, iso(t)), floorMs: t, ...(row.reg_at ? { e1: bounds(row) } : {}) }), { onlyNew: true });
    }
    planRec(row, t);
    // повторный скан в тот же день (раунд 13): запланированный A3 — не раньше этого скана + 1 ч
    if (before && before.reg_at && prev && ymd(Date.parse(prev)) === ymd(t)) {
      const a3 = q.jobGet.get(keyFor(row, 'A3'));
      if (a3 && a3.status === 'scheduled') planA3(row);
    }
    log('info', 'Spot scan: spot_ig записан', ctx(m.id));
    return { ok: true, a1i: a1i && a1i.status };
  }

  // REC: через 90 мин после скана/нажатия — если /mc/spot/registered не пришёл, спросить mc-status (восстановление)
  function planRec(row, t) {
    const at = t + S.recoverMin * MIN;
    return plan(keyFor(row, 'REC'), row.mc, 'REC', at, { at, how: 'recovery check' });
  }

  // Только регистрация ЭТОГО визита: regAt не раньше скана/нажатия − 10 мин (как regThisVisit). Иначе — не восстанавливаем.
  function recoverFrom(st, row, why) {
    if (!st.registered || !st.eventId || !st.regAt) return false;
    if (row.reg_at && st.eventId === row.event_id) return false; // уже знаем
    const v = Date.parse(row.scan_at || row.click_at || '');
    const r = Date.parse(st.regAt);
    if (!Number.isFinite(r) || (Number.isFinite(v) && r <= v - 10 * MIN)) return false;
    log('warn', `${why}: регистрация найдена только через mc-status — восстанавливаем`, ctx(row.mc));
    onRegistered({ mc: row.mc, eventId: st.eventId, name: st.name, lang: st.lang, galleryUrl: st.galleryUrl, giftUrl: st.giftUrl, closesAt: st.closesAt, regAt: st.regAt,
      emailOptOut: Boolean(st.emailOptOut || st.unsub), marketing: st.marketing, offerUrl: st.offerUrl,
      ...(st.giftDeadline !== undefined ? { giftDeadline: st.giftDeadline } : {}) });
    return true;
  }

  function onClick(m) {
    if (mode() === 'off') { log('info', 'Spot click: MC_SPOT=off — ничего не делаем', ctx(m.id)); return { skipped: 'MC_SPOT=off' }; }
    const t = now();
    q.spotClick.run({ mc: m.id, at: iso(t) });
    const row = q.spotGet.get(m.id);
    if (row.stopped_at) return { skipped: 'stopped' };
    if (regThisVisit(row)) {
      // повторное нажатие у зарегистрированного: запланированный A3 — не раньше этого нажатия + 1 ч (как повторный скан)
      const a3 = q.jobGet.get(keyFor(row, 'A3'));
      if (a3 && a3.status === 'scheduled') planA3(row);
      return { ok: true, registered: true };
    }
    planRec(row, t);
    // нажал, но не зарегистрировался — знакомство не раньше REC (нажатие + 90 мин); регистрация пересчитает (fitA1iToD0)
    const a1i = q.jobGet.get(keyFor(row, 'A1i'));
    const recAt = t + S.recoverMin * MIN;
    // REC не помещается в день визита (нажатие после ~20:30) — A1i остаётся на месте: решает runJob (REC → регистрация → d0 + 30)
    if (a1i && a1i.status === 'scheduled' && Date.parse(a1i.send_at) < recAt) {
      const r = slotFor(recAt, { ...visitOpts(row, iso(t)), floorMs: recAt, ...(row.reg_at ? { e1: bounds(row) } : {}) });
      if (r.at != null) plan(a1i.key, row.mc, 'A1i', recAt, { ...r, how: 'after REC (clicked, not registered)' });
      else log('info', `A1i: после REC слота нет (${r.skip}) — оставляем, решит отправка`, ctx(row.mc));
    }
    return { ok: true };
  }

  // body: { mc, eventId, name, lang, galleryUrl, giftUrl, closesAt, regAt, emailOptOut, marketing, giftDeadline, offerUrl }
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
      closes_at: isoOr(b.closesAt, null), opt: b.emailOptOut ? 1 : 0, marketing: b.marketing === false ? 0 : 1,
      gift_deadline: isoOr(b.giftDeadline, null), no_deadline: Object.prototype.hasOwnProperty.call(b, 'giftDeadline') && b.giftDeadline === null ? 1 : 0,
      offer_url: url(b.offerUrl), now: iso(),
    });
    const dup = Boolean(before && before.reg_at && (before.event_id || null) === eventId);
    const row = q.spotGet.get(mc);
    cancel(row, ['REC'], 'registered');
    let a3; let a4;
    if (dup) {
      // повтор того же события: данные первой регистрации не меняются, но d0 = последняя регистрация + 5 мин —
      // A1i (≥ d0 + 30) и запланированный A3 (≥ последняя регистрация + 1 ч / пт 35 мин) пересчитываются
      log('info', 'Spot registered: повтор того же события — данные первой регистрации, границы по последней', ctx(mc));
      fitA1iToD0(row, { dup: true });
      const ex3 = q.jobGet.get(keyFor(row, 'A3'));
      a3 = ex3 && ex3.status === 'scheduled' ? planA3(row) : ex3;
      const ex4 = q.jobGet.get(keyFor(row, 'A4'));
      a4 = ex4 && ex4.status === 'scheduled' && a3 && a3.status === 'scheduled' ? planA4(q.spotGet.get(mc)) : ex4;
    } else {
      fitA1iToD0(row);
      a3 = planA3(row, { onlyNew: true });
      a4 = planA4(row);
    }
    const out = (j) => (j ? { status: j.status, at: j.send_at, reason: j.reason } : null);
    const dl = deadlineOf(row);
    // lastDmAt — последнее отправленное серверное DM (A1i/A3/A4): Spot ставит d0 не раньше lastDmAt + 30 мин (раунд 14)
    const lastDm = (q.jobLastDm.get(mc) || {}).at || null;
    return { status: 200, json: { ok: true, duplicate: dup, deadline: dl == null ? null : iso(dl), lastDmAt: lastDm ? iso(Date.parse(lastDm)) : null, A3: out(a3), A4: out(a4) } };
  }

  // A1i не ближе 30 мин к письму d0 (T_reg + 5 мин): перенос на d0 + 30 (в день визита до 22:00 и в окне), иначе пропуск
  // После регистрации A1i — на скан + 60 мин (или сейчас, если прошло), если его отложило нажатие; затем правило d0
  // dup — повтор того же события: только правило d0 (по последней регистрации)
  function fitA1iToD0(row, { dup = false } = {}) {
    let j = q.jobGet.get(keyFor(row, 'A1i'));
    if (!j || j.status !== 'scheduled' || !row.reg_at) return;
    const base0 = Math.max(Date.parse(row.scan_at || row.reg_at) + S.introMin * MIN, now());
    if (!dup && Date.parse(j.send_at) > base0) {
      const r0 = slotFor(base0, { ...visitOpts(row, row.last_at || iso()), floorMs: base0 });
      j = plan(j.key, row.mc, 'A1i', base0, r0.at != null ? { ...r0, how: 'registered — back to scan + 60 min' } : { skip: r0.skip });
      if (!j || j.status !== 'scheduled') return;
    }
    const d0 = lastRegMs(row) + 5 * MIN;
    const at = Date.parse(j.send_at);
    if (Math.abs(at - d0) >= S.introGapMin * MIN) return;
    const want = d0 + S.introGapMin * MIN;
    const r = slotFor(want, { ...visitOpts(row, row.last_at || iso()), floorMs: Math.max(now(), want) });
    plan(j.key, row.mc, 'A1i', want, r.at != null ? { ...r, how: 'moved: ≥ 30 min after d0' } : { skip: `too close to d0 and no slot after d0 + ${S.introGapMin} min: ${r.skip}` });
  }

  const e1Opts = (row) => ({ tz, blockDates: cfg.BLOCK_DATES, eventDay: eventDayOf(row.event_id), shabbat: S.chainShabbat });
  const e1Day = (row) => e1DayFor(Date.parse(row.reg_at), e1Opts(row));
  const e1At = (row) => e1AtFor(Date.parse(row.reg_at), e1Opts(row));
  // границы DM по письмам цепочки (e1/e2/e3 + 15 + 30 мин) с отдельными минимумами extra
  // Границы по письмам цепочки текущей регистрации и прошлой (повторный визит: письма первого события ещё идут)
  const chainOf = (regAt, eventId, closesAt, optOut, marketing) => (regAt ? spotChainTimes({ regMs: Date.parse(regAt), eventDay: eventDayOf(eventId), closesAt,
    optOut: Boolean(optOut), marketing: marketing !== 0, tz, shabbat: S.chainShabbat }) : {});
  const bounds = (row, extra = []) => {
    const o = { tz, batchMin: S.chainBatchMin, gapMin: S.chainGapMin };
    const prev = row.prev_reg_at ? chainBounds(chainOf(row.prev_reg_at, row.prev_event_id, row.prev_closes_at, row.prev_opt, row.prev_marketing), o) : [];
    // пара / повтор формы: вторая почта получает свою цепочку (e1 от её регистрации) — границы и по ней (раунд 14)
    const lastReg = row.last_reg_at && Date.parse(row.last_reg_at) !== Date.parse(row.reg_at)
      ? chainBounds(chainOf(row.last_reg_at, row.event_id, row.closes_at, noMail(row), row.marketing), o) : [];
    return chainBounds(chainOf(row.reg_at, row.event_id, row.closes_at, noMail(row), row.marketing), { ...o, extra: [...prev, ...lastReg, ...extra] });
  };
  // нижняя граница A3: T_reg + 1 ч; в пятницу (по Израилю) — T_reg + 35 мин
  const a3Floor = (reg) => reg + (T.parts(new Date(reg), tz).dow === 5 ? S.a3FriMin * MIN : S.a3MinHours * HOUR);
  const lastSentAt = (mc, exceptId) => { const x = (q.jobLastSent.get(mc, exceptId == null ? -1 : exceptId, mode() === 'dry' ? 'dry' : 'sent') || {}).at; return x ? Date.parse(x) : 0; };
  const lastA1iAt = (mc) => { const x = (q.jobLastA1i.get(mc, mode() === 'dry' ? 'dry' : 'sent') || {}).at; return x ? Date.parse(x) : 0; };
  // визит = последний скан или последнее нажатие (повторное нажатие тоже «у стойки», раунд 14)
  const visitAt = (row) => Math.max(Date.parse(row.scan_at || '') || 0, Date.parse(row.click_at || '') || 0, Date.parse(row.last_click_at || '') || 0);
  const lastInAt = (row) => { const li = q.mcLastIn.get(mcKey(row.mc)); const t = li ? Date.parse(li.at) : NaN; return Number.isFinite(t) ? t : 0; };

  // A3: T_reg + 4 ч в тот же календарный день (позже, иначе раньше), не раньше нижних границ:
  // T_reg + 1 ч (пт — 35 мин), прошлое серверное сообщение + 3 ч, сообщение гостя + 30 мин, minAt (повтор).
  // В тот же день не выходит — следующий день (≥ 12:00 в день e1, ≥ e1 + 30 мин, границы писем); иначе — день e1 ≥ e1 + 60 мин; иначе пропуск.
  // Дедлайн подарка не меняется (deadlineOf): A3 после дедлайна уходит без строки подарка.
  function planA3(row, { onlyNew = false, minAt = 0 } = {}) {
    if (row.stopped_at) return null;
    const key = keyFor(row, 'A3');
    const reg = Date.parse(row.reg_at);
    const desired = reg + S.a3Hours * HOUR;
    if (!row.last_at) return plan(key, row.mc, 'A3', desired, { skip: 'no known chat activity (no scan/click/message) — window unknown' }, { onlyNew });
    const ex = q.jobGet.get(key);
    // повтор формы / пара: ≥ последняя регистрация + 1 ч (пт 35 мин = d0 + 30)
    const floor = Math.max(now(), a3Floor(reg), a3Floor(lastRegMs(row)), minAt, lastSentAt(row.mc, ex && ex.id) + (lastSentAt(row.mc, ex && ex.id) ? S.msgGapHours * HOUR : 0),
      lastInAt(row) ? lastInAt(row) + S.a3AfterInMin * MIN : 0,
      lastA1iAt(row.mc) ? lastA1iAt(row.mc) + S.introGapMin * MIN : 0, // A1i ↔ A3 ≥ 30 мин
      visitAt(row) ? visitAt(row) + S.a3AfterVisitMin * MIN : 0); // не у стойки: ≥ скан/нажатие этого визита + 1 ч
    const e1 = { ymd: e1Day(row), notBefore: S.e1A3 };
    const o = { ...base(false), floorMs: floor, windowEndMs: winEnd(row.last_at) - S.windowSafetyMin * MIN, e1: bounds(row, [e1]) }; // запас 5 мин: слот не в момент закрытия окна
    // границы дня (e1), которыми выбран слот, сохраняются в meta: проверка при отправке берёт их же
    const P = (d, x, b) => plan(key, row.mc, 'A3', d, x, { onlyNew, meta: { e1: b } });
    const regDay = ymd(reg);
    for (const dir of ['forward', 'back']) {
      const x = slotFor(desired, { ...o, dir });
      if (x.at != null && ymd(x.at) === regDay) return P(desired, x, o.e1);
    }
    const nextDay = T.addDays(regDay, 1);
    const want = T.localToUtc(nextDay, ...S.e1A3.split(':').map(Number), tz).getTime();
    const e1t = e1At(row);
    const bNext = bounds(row, [{ ymd: nextDay, notBefore: S.e1A3 }, e1]);
    let r = slotFor(want, { ...o, e1: bNext, floorMs: Math.max(floor, e1t + S.e1GapMin * MIN) });
    if (r.at != null) return P(want, { ...r, how: `next day (${r.how})` }, bNext);
    const w2 = e1t + S.e1LastMin * MIN;
    const bLast = bounds(row, [{ ymd: e1.ymd, notBefore: T.timeHM(iso(w2), tz) }]); // день e1 — с e1 + 60 мин (без «≥ 12:00»)
    const r2 = slotFor(w2, { ...o, dir: 'forward', e1: bLast, floorMs: Math.max(floor, w2) });
    if (r2.at != null && ymd(r2.at) === e1.ymd) return P(w2, { ...r2, how: 'e1 day (last attempt)' }, bLast);
    r = { skip: `${r.skip}; last attempt on e1 day (≥ e1 + ${S.e1LastMin} min) does not fit either` };
    return plan(key, row.mc, 'A3', desired, r, { onlyNew });
  }

  // A4 — последнее напоминание: желаемо дедлайн − 75 мин; допустимо
  // [max(now, A3 + 3 ч, письмо цепочки + 45 мин, 10:00, следующий день после A3), min(дедлайн − 30 мин, windowEnd − 15 мин)];
  // ближайшее к желаемому в обе стороны (при равенстве — позднее); не помещается → пропуск.
  // byDeadline=false — слот A4g (сертификат): желаемо windowEnd − 45 мин, конец интервала windowEnd − 15 мин (без дедлайна подарка)
  function a4Slot(row, a3At, byDeadline = true) {
    const deadline = deadlineOf(row);
    const wEnd = winEnd(row.last_at);
    const desired = byDeadline ? deadline - S.a4BeforeDeadlineMin * MIN : wEnd - S.a4gBeforeEndMin * MIN;
    const li = lastInAt(row);
    const o = { ...base(false), floorMs: Math.max(now(), a3At + S.gapHours * HOUR, lastSentAt(row.mc, (q.jobGet.get(keyFor(row, 'A4')) || {}).id) + S.msgGapHours * HOUR,
      li ? li + S.a3AfterInMin * MIN : 0), // гость писал — A4 не раньше его сообщения + 30 мин
      windowEndMs: Math.min(byDeadline ? Math.min(deadline - S.a4DeadlineMarginMin * MIN, wEnd - S.a4EndMarginMin * MIN) : wEnd - S.a4EndMarginMin * MIN, wEnd - S.windowSafetyMin * MIN),
      e1: bounds(row, [{ ymd: ymd(a3At), notBefore: '23:59' }]) }; // '23:59' — весь день A3 закрыт
    const back = slotFor(desired, { ...o, dir: 'back' });
    const fwd = slotFor(desired, { ...o, dir: 'forward' });
    const cands = [back, fwd].filter((x) => x.at != null).sort((a, b) => Math.abs(a.at - desired) - Math.abs(b.at - desired) || b.at - a.at);
    if (cands.length) return { desired, res: { at: cands[0].at, how: cands[0].at === desired ? 'desired' : cands[0].at < desired ? 'earlier' : 'later' } };
    return { desired, res: { skip: `nothing allowed in [A3 + ${S.gapHours} h / chain bounds / next day, ${byDeadline ? `min(deadline − ${S.a4DeadlineMarginMin} min, ` : '('}windowEnd − ${S.a4EndMarginMin} min)]` } };
  }
  function planA4(row) {
    if (row.stopped_at || !row.reg_at) return null;
    const key = keyFor(row, 'A4');
    if (!row.last_at) return plan(key, row.mc, 'A4', now(), { skip: 'no known chat activity — window unknown' });
    if (noMail(row)) return plan(key, row.mc, 'A4', now(), { skip: 'email opt-out in Spot form — no A4' });
    if (noMarketing(row)) return plan(key, row.mc, 'A4', now(), { skip: 'marketing=false — no gift messages (as d0), no A4' });
    const a3 = q.jobGet.get(keyFor(row, 'A3'));
    if (!a3 || !['scheduled', 'sending', 'sent', ...(mode() === 'dry' ? ['dry'] : [])].includes(a3.status)) return plan(key, row.mc, 'A4', now(), { skip: `A3 not planned (${a3 ? a3.status : 'none'})` });
    const a3At = Date.parse(a3.sent_at || a3.send_at);
    if (deadlineOf(row) == null) { // нет дедлайна (обычный QR) — только A4g, если гость окажется claimed/booked
      const g0 = a4Slot(row, a3At, false);
      if (g0.res.at != null) g0.res.how = `A4g slot (${g0.res.how}; no gift deadline)`;
      return plan(key, row.mc, 'A4', g0.desired, g0.res);
    }
    const d = a4Slot(row, a3At, true);
    if (d.res.at != null) return plan(key, row.mc, 'A4', d.desired, d.res);
    // напоминание о дедлайне не помещается — слот по правилам A4g (гость может забрать подарок или записаться);
    // вариант выбирается при отправке: не claimed/booked после дедлайна → пропуск
    const g = a4Slot(row, a3At, false);
    if (g.res.at != null) g.res.how = `A4g slot (${g.res.how}; deadline reminder does not fit)`;
    else g.res.skip = `${d.res.skip}; A4g: ${g.res.skip}`;
    return plan(key, row.mc, 'A4', g.desired, g.res);
  }

  // /mc/inbound: T_last, STOP, перенос A4 (и A3, если он был пропущен из-за окна). Ответ гостя — обычный ИИ.
  // ответ на A4/A4g (раунд 13): входящее сообщение в течение 24 ч после фактической отправки A4 этого события → replied_a4_at
  function markReplied(row) {
    if (!row || !row.reg_at || row.replied_a4_at) return;
    const a4 = q.jobGet.get(keyFor(row, 'A4'));
    if (!a4 || a4.status !== 'sent' || !a4.sent_at) return;
    const t = now() - Date.parse(a4.sent_at);
    if (t >= 0 && t <= S.repliedWindowHours * HOUR && q.spotReplied.run(iso(), iso(), row.mc).changes) log('info', `A4: гость ответил (${a4.variant || 'A4'})`, ctx(row.mc));
  }

  function onInbound(key, text) {
    const mc = mcId(key);
    markReplied(q.spotGet.get(mc));
    if (isStop(text)) {
      const r0 = q.spotGet.get(mc);
      q.spotStopAny.run(mc, iso(), 'STOP', iso()); // навсегда, в том числе до первого скана
      if (r0) { q.spotLast.run(iso(), iso(), mc); cancel(r0, ['A1i', 'A3', 'A4', 'REC'], 'STOP'); }
      return { stop: true };
    }
    const row = q.spotGet.get(mc);
    if (!row) return null;
    q.spotLast.run(iso(), iso(), mc);
    const fresh = q.spotGet.get(mc);
    if (fresh.reg_at && !fresh.stopped_at && !(fresh.closes_at && Date.parse(fresh.closes_at) <= now())) {
      // перепланируем только пропуски из-за времени/окна; пропуск по mc-status (не зарегистрирован, отписан, бронь) — окончательный
      const replannable = (j) => !j || j.status === 'scheduled' || (j.status === 'skipped' && TIME_SKIP.test(j.reason || ''));
      const a3 = q.jobGet.get(keyFor(fresh, 'A3'));
      if (a3 && (a3.status === 'scheduled' || (a3.status === 'skipped' && replannable(a3)))) planA3(fresh); // свежее сообщение — A3 ≥ +30 мин
      const a4 = q.jobGet.get(keyFor(fresh, 'A4'));
      if (replannable(a4)) planA4(fresh);
    }
    return {};
  }

  function onHandoff(key) {
    const mc = mcId(key);
    const row = q.spotGet.get(mc);
    if (row) cancel(row, ['A3', 'A4'], 'handoff to Vlad');
  }

  // гость Spot за последние MC_SPOT_IG_DAYS — приветствие B1 не для него (его подарок — SPOT50); сторис ему начисляет Spot
  function recentScan(key) {
    const row = q.spotGet.get(mcId(key));
    return Boolean(row && row.scan_at && now() - Date.parse(row.scan_at) < S.igDays * DAY);
  }

  // ---------- отправка ----------
  async function deliver(j, key, text, buttons, why) {
    const dry = mode() === 'dry';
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
    // сильно просроченное (сервис стоял): A1i — не досылаем; A3/A4 — перепланируем по правилам (ниже)
    const late = now() - Date.parse(j.send_at);
    const stale = j.step !== 'REC' && late > (VISIT.has(j.step) ? 30 * MIN : 2 * HOUR);
    if (stale && !['A3', 'A4'].includes(j.step)) return done(j, 'skipped', `stale: ${Math.round(late / MIN)} min overdue`);
    // сейчас разрешённое время? нет — перенос вперёд в пределах окна (A3 — через planA3 с тем же дедлайном)
    const toScheduled = (why) => q.jobRetry.run(j.send_at, why.slice(0, 300), iso(), j.id);
    const replanA3 = (row, why, minAt = 0) => {
      toScheduled(why);
      const nj = planA3(row, { minAt });
      log('info', `A3: ${why} — пересчёт через planA3 → ${nj ? `${nj.status} ${nj.send_at || nj.reason}` : 'нет'}`, ctx(j.mc));
      return nj && nj.status === 'scheduled' ? 'deferred' : 'skipped';
    };
    const gate = (o) => {
      const r = slotFor(now(), { ...o, dir: 'forward', floorMs: now() });
      if (r.skip) return done(j, 'skipped', `no allowed time left in window: ${r.skip}`);
      if (r.at > now() + MIN) { q.jobRetry.run(iso(r.at), 'deferred to allowed time', iso(), j.id); log('info', `${j.step}: перенос на ${iso(r.at)} (сейчас нельзя)`, ctx(j.mc)); return 'deferred'; }
      return null;
    };
    const msgGap = (o) => {
      const last = lastSentAt(j.mc, j.id);
      const free = last ? last + S.msgGapHours * HOUR : 0;
      if (!last || free <= now()) return null;
      const r = slotFor(free, { ...o, dir: 'forward', floorMs: free });
      if (r.skip) return done(j, 'skipped', `less than ${S.msgGapHours} h after previous message; ${r.skip}`);
      q.jobRetry.run(iso(r.at), `gap ${S.msgGapHours} h after previous message`, iso(), j.id);
      log('info', `${j.step}: ${S.msgGapHours} ч после прошлого сообщения — перенос на ${iso(r.at)}`, ctx(j.mc));
      return 'deferred';
    };

    if (mode() === 'off') { q.jobRetry.run(j.send_at, 'MC_SPOT=off — paused', iso(), j.id); return 'paused'; }
    const row = q.spotGet.get(j.mc);
    if (!row) return done(j, 'skipped', 'no spot record');
    if (row.stopped_at) return done(j, 'cancelled', `stopped (${row.stop_reason || 'STOP'})`);
    if (j.key !== keyFor(row, j.step)) return done(j, 'skipped', 'superseded by a newer visit / event');

    if (j.step === 'REC') {
      if (regThisVisit(row)) return done(j, 'skipped', 'not needed: registration received');
      if (!spotApi || !spotApi.configured()) return done(j, 'skipped', 'mc-status not configured');
      let st;
      try { st = await spotApi.status(j.mc); } catch (e) {
        const retry = now() + S.statusRetryMin * MIN;
        if (row.last_at && retry < winEnd(row.last_at)) { q.jobRetry.run(iso(retry), `mc-status unavailable: ${e.message}`.slice(0, 300), iso(), j.id); log('warn', `REC: mc-status недоступен — повтор в ${iso(retry)}`, ctx(j.mc)); return 'retry'; }
        return done(j, 'skipped', `mc-status unavailable: ${e.message}`);
      }
      if (recoverFrom(st, row, 'REC')) return done(j, 'done', 'registration recovered from mc-status');
      return done(j, 'skipped', 'not registered in this visit (mc-status)');
    }
    if (stale) {
      if (j.step === 'A3') return replanA3(row, `stale (${Math.round(late / MIN)} min overdue)`);
      toScheduled(`stale (${Math.round(late / MIN)} min overdue) — replanning`);
      const nj = planA4(row);
      return nj ? `replanned:${nj.status}` : 'replanned';
    }
    if (!row.last_at || winEnd(row.last_at) <= now()) return done(j, 'skipped', 'Instagram 24 h window closed');
    const wEnd = winEnd(row.last_at);

    if (j.step === 'A1i') {
      if (!S.introUrl) return done(j, 'skipped', 'MC_SPOT_INTRO_URL not set');
      if (humanActive(key)) return done(j, 'cancelled', 'handoff / Vlad is handling this chat');
      // регистрации этого визита нет — сначала REC (mc-status): уведомление могло потеряться (раунд 13)
      if (!regThisVisit(row) && spotApi && spotApi.configured()) {
        try { const st = await spotApi.status(j.mc); if (recoverFrom(st, row, 'A1i')) log('info', 'A1i: регистрация восстановлена перед отправкой', ctx(j.mc)); } catch (e) { log('warn', `A1i: mc-status недоступен — ${e.message}`, ctx(j.mc)); }
      }
      return runA1i(j, key, q.spotGet.get(j.mc), gate);
    }
    return runA3A4(j, key, row, meta, wEnd, replanA3, gate, msgGap);
  }

  // A1i «знакомство» (row — свежая запись после REC)
  async function runA1i(j, key, row, gate) {
    const ck = Date.parse(row.click_at || '');
    if (Number.isFinite(ck) && !regThisVisit(row) && now() < ck + S.recoverMin * MIN) {
      const r = slotFor(ck + S.recoverMin * MIN, { ...visitOpts(row, row.last_at), floorMs: ck + S.recoverMin * MIN });
      if (r.skip) return done(j, 'skipped', `clicked, not registered; ${r.skip}`);
      q.jobRetry.run(iso(r.at), 'clicked, not registered — after REC', iso(), j.id); return 'deferred';
    }
    const vo = { ...visitOpts(row, row.last_at), ...(row.reg_at ? { e1: bounds(row) } : {}) }; // письма цепочки прошлой регистрации — +45 мин
    const g = gate(vo); if (g) return g;
    // A3 уже ушёл или стоит ближе 30 мин — знакомство не шлём
    const a3 = row.reg_at ? q.jobGet.get(keyFor(row, 'A3')) : null;
    if (a3 && ['sent', 'dry', 'sending'].includes(a3.status)) return done(j, 'skipped', 'A3 already sent');
    if (a3 && a3.status === 'scheduled' && Math.abs(Date.parse(a3.send_at) - now()) < S.introGapMin * MIN) return done(j, 'skipped', `A3 within ${S.introGapMin} min`);
    // не ближе 30 мин к письму d0 (последняя регистрация + 5 мин) — в том числе после восстановления через REC
    if (row.reg_at) {
      const d0 = lastRegMs(row) + 5 * MIN;
      if (Math.abs(now() - d0) < S.introGapMin * MIN) {
        const want = d0 + S.introGapMin * MIN;
        const r = slotFor(want, { ...vo, floorMs: want });
        if (r.skip) return done(j, 'skipped', `too close to d0 and no slot after d0 + ${S.introGapMin} min: ${r.skip}`);
        q.jobRetry.run(iso(r.at), `moved: ≥ ${S.introGapMin} min after d0`, iso(), j.id); log('info', `A1i: ≥ 30 мин после d0 — перенос на ${iso(r.at)}`, ctx(j.mc)); return 'deferred';
      }
    }
    // гость писал < 30 мин назад — перенос на его сообщение + 30 мин (в день визита), иначе пропуск
    const li = lastInAt(row);
    if (li && now() - li < S.a3AfterInMin * MIN) {
      const r = slotFor(li + S.a3AfterInMin * MIN, { ...vo, floorMs: now() });
      if (r.skip) return done(j, 'skipped', `guest wrote recently; ${r.skip}`);
      q.jobRetry.run(iso(r.at), 'guest wrote < 30 min ago', iso(), j.id); return 'deferred';
    }
    return deliver(j, key, `${A1I}\n${S.introUrl}`, [], 'spot intro');
  }

  async function runA3A4(j, key, row, meta, wEnd, replanA3, gate, msgGap) {
    // A3 / A4
    if (humanActive(key)) return done(j, 'cancelled', 'handoff / Vlad is handling this chat');
    const deadline = deadlineOf(row);
    let a3 = null; let o;
    if (j.step === 'A3') {
      o = { ...base(false), windowEndMs: wEnd, e1: Array.isArray(meta.e1) ? meta.e1 : bounds(row, [{ ymd: e1Day(row), notBefore: S.e1A3 }]) }; // те же границы, что выбрал planA3
      // любой перенос A3 — через planA3 (тот же дедлайн): сейчас нельзя, пауза 3 ч, гость писал < 30 мин назад
      const now0 = slotFor(now(), { ...o, dir: 'forward', floorMs: now() });
      if (now0.skip || now0.at > now() + MIN) return replanA3(row, 'not an allowed time now');
      const last = lastSentAt(j.mc, j.id);
      if (last && last + S.msgGapHours * HOUR > now()) return replanA3(row, `less than ${S.msgGapHours} h after previous message`);
      const li = lastInAt(row);
      if (li && now() - li < S.a3AfterInMin * MIN) return replanA3(row, 'guest wrote < 30 min ago');
      const la = lastA1iAt(j.mc);
      if (la && now() - la < S.introGapMin * MIN) return replanA3(row, `A1i less than ${S.introGapMin} min ago`);
      const va = visitAt(row); // повторный скан в тот же день — не у стойки (раунд 13)
      if (va && now() < va + S.a3AfterVisitMin * MIN) return replanA3(row, `less than ${S.a3AfterVisitMin} min after scan/click of this visit`);
      if (lastRegMs(row) && now() < a3Floor(lastRegMs(row))) return replanA3(row, 'too soon after the last registration (d0)');
    } else {
      a3 = q.jobGet.get(sibling(j, 'A3'));
      // в режиме on A3 должен быть реально отправлен (dry не считается)
      if (!a3 || !(a3.status === 'sent' || (mode() === 'dry' && a3.status === 'dry'))) return done(j, 'skipped', `A3 not sent (${a3 ? a3.status : 'none'})`);
      if (noMail(row)) return done(j, 'skipped', 'email opt-out — no A4');
      if (ymd(Date.parse(a3.sent_at)) === ymd(now())) return done(j, 'skipped', 'same day as A3');
      if (Date.parse(a3.sent_at) + S.gapHours * HOUR > now()) return done(j, 'skipped', `less than ${S.gapHours} h after A3`);
      o = { ...base(false), windowEndMs: wEnd - S.a4EndMarginMin * MIN, e1: bounds(row, [{ ymd: ymd(Date.parse(a3.sent_at)), notBefore: '23:59' }]) };
      const li = lastInAt(row);
      if (li && now() - li < S.a3AfterInMin * MIN) {
        const r = slotFor(li + S.a3AfterInMin * MIN, { ...o, dir: 'forward', floorMs: now() });
        if (r.skip) return done(j, 'skipped', `guest wrote recently; ${r.skip}`);
        q.jobRetry.run(iso(r.at), 'guest wrote < 30 min ago', iso(), j.id); log('info', `A4: гость писал недавно — перенос на ${iso(r.at)}`, ctx(j.mc)); return 'deferred';
      }
      const g = gate(o); if (g) return g;
      const gp = msgGap(o); if (gp) return gp;
    }
    let st;
    try { st = await spotApi.status(j.mc); } catch (e) {
      const why = `mc-status unavailable: ${e.message}`;
      if (j.step === 'A3') return replanA3(row, why, now() + S.statusRetryMin * MIN);
      const r = slotFor(now() + S.statusRetryMin * MIN, { ...o, dir: 'forward', floorMs: now() });
      if (r.at != null) { q.jobRetry.run(iso(r.at), why.slice(0, 300), iso(), j.id); log('warn', `${j.step}: ${why} — повтор в ${iso(r.at)}`, ctx(j.mc)); return 'retry'; }
      return done(j, 'skipped', `${why}; no allowed time left in window`);
    }
    if (!st.registered) return done(j, 'skipped', 'not registered (mc-status)');
    const optOut = noMail(row) || st.unsub || st.emailOptOut; // отписан от писем — только галерея, без подарка и A4
    const noMkt = noMarketing(row) || st.marketing === false; // marketing=false — подарка нет (как в d0): A3 без строки подарка, без A4/A4g
    const lang = langOf(row.lang);
    const name = row.name_conflict ? '' : firstName(row.name);
    const closes = st.closesAt || row.closes_at;
    const galleryClosed = closes && Date.parse(closes) <= now();
    const fmt = (t) => T.timeHM(iso(t), tz);
    const tomorrow = deadline != null && ymd(deadline) !== ymd(now());
    j.variant = st.claimed === true ? 'claimed' : st.claimed === false ? 'not_claimed' : 'claimed_unknown';

    if (j.step === 'A3') {
      if (galleryClosed) return done(j, 'skipped', 'gallery already closed');
      const date = closeDate(closes, lang, tz);
      if (!date) return done(j, 'skipped', 'no gallery close date');
      const t = A3[lang];
      const btns = [];
      const gal = row.gallery_url && withParam(row.gallery_url, 'c', 'dm-a3');
      if (gal) btns.push({ caption: t.gallery, url: gal });
      const pastDeadline = deadline != null && now() >= deadline;
      const gift = st.claimed !== true && !optOut && !noMkt && !pastDeadline;
      if (gift) btns.push({ caption: t.gift, url: (row.gift_url && withParam(row.gift_url, 'c', 'dm-a3')) || GIFT_FALLBACK('dm-a3') });
      if (!btns.length) return done(j, 'skipped', 'no links (no galleryUrl, gift not offered)');
      if (optOut) j.variant += '+optout'; else if (noMkt) j.variant += '+no_marketing'; else if (pastDeadline) j.variant += '+past_deadline';
      // без дедлайна (обычный QR) — вторая строка без «24 ч» (раздел 3 спецификации)
      let text = gift ? `${t.l1(name, date)}\n${deadline == null ? t.l2small : t.l2(fmt(deadline), tomorrow)}` : t.l1(name, date);
      if (lang === 'he') text = rtlLines(text);
      const r = await deliver(j, key, text, btns, gift ? (deadline == null ? 'spot gallery + gift' : 'spot gallery + gift (24 h)') : 'spot gallery');
      if ((r === 'sent' || r === 'dry') && !optOut && !noMkt) planA4(q.spotGet.get(j.mc)); // A4 / A4g — от фактического A3
      return r;
    }

    // A4: вариант выбирается сейчас. Отказ от писем — ничего; claimed или booked — A4g (сертификат); иначе — напоминание о дедлайне
    if (optOut) return done(j, 'skipped', 'unsubscribed / email opt-out (mc-status) — no A4');
    if (noMkt) return done(j, 'skipped', 'marketing=false — no gift messages (as d0), no A4/A4g');
    if (st.claimed === true || st.booked === true) {
      j.variant = `a4g:${st.claimed === true ? 'claimed' : 'booked'}`;
      let gtext = A4G[lang](name);
      if (lang === 'he') gtext = rtlLines(gtext);
      const offer = st.offerUrl || row.offer_url;
      return deliver(j, key, gtext, [{ caption: A4G.btn[lang], url: (offer && withParam(offer, 'c', 'dm-a4g')) || OFFER_FALLBACK }], 'gift card offer (A4g)');
    }
    if (deadline == null) return done(j, 'skipped', 'no gift deadline (regular QR) and not claimed/booked — no A4');
    if (now() > deadline - S.a4DeadlineMarginMin * MIN) return done(j, 'skipped', 'gift deadline passed / too close and not claimed — no A4');
    if (galleryClosed) return done(j, 'skipped', 'gallery already closed');
    if (st.booked == null) log('info', 'A4: бронь — not checked (mc-status booked=null)', ctx(j.mc));
    const hours = Math.floor((deadline - now()) / HOUR);
    let text = A4[lang](name, hours, until(lang, fmt(deadline), tomorrow));
    if (lang === 'he') text = rtlLines(text);
    return deliver(j, key, text, [{ caption: A4.btn[lang], url: (row.gift_url && withParam(row.gift_url, 'c', 'dm-a4')) || GIFT_FALLBACK('dm-a4') }], 'gift deadline reminder');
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
        if (mode() === 'off') continue;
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
    return { mode: mode(), statusApi: Boolean(spotApi && spotApi.configured()), introUrl: Boolean(S.introUrl), last30d: { ...q.spotCounts.get(since), jobs } };
  }

  return { onScan, onClick, onRegistered, onInbound, onHandoff, recentScan, processDue, counts, runJob };
}

module.exports = { slotFor, createMcSpot, createSpotApi, closeDate, firstName, withParam, validMc, isSpotShabbat, A1I, A3, A4, A4G, rtlLines, e1DayFor, e1AtFor, eventDayOf, spotChainTimes, chainBounds };
