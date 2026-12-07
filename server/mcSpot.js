// Воронка A «гость Spot через Instagram» (спецификация 2.12.2026; время — раздел 20: пять правил и одна процедура поиска слота).
//  • /mc/spot/scan   (ManyChat External Request в A1)  → spot_ig, A1i «знакомство» (скан + 60 мин), REC (+90 мин);
//  • /mc/spot/click  (External Request в A2)           → окно 24 ч, REC (+90 мин);
//  • /mc/spot/registered (ava-spot-server, Bearer)     → A2r «вы зарегистрированы» + ссылка на галерею (сразу, MC_SPOT_CONFIRM),
//                                                        A3 (подарок 24 ч) и A4 (напоминание о дедлайне) по правилам времени;
//  • /mc/inbound — T_last, перенос A3/A4, STOP; передача Владу — отмена A3/A4.
// Отправка — ManyChat sendContent v2 (текст + URL-кнопки), только внутри 24-часового окна Instagram.
// 0.8.3: та же воронка из Messenger (fb) и TikTok (tt) — канал визита в mc_spot.channel (скан / нажатие / src из Spot);
// серверные сообщения — только каналам из MC_SPOT_CHANNELS (по умолчанию ig), остальным — «skip: channel fb/tt».
const T = require('./time');
const { mcKey, mcId, shortChannel, CH_LONG } = require('./manychat');
const { esc } = require('./notify');

const MIN = 60e3; const HOUR = 60 * MIN; const DAY = 24 * HOUR;

// ---------- правила времени (чистая функция) ----------
const range = (s) => { const [a, b] = String(s).split('-'); return [T.hm(a), T.hm(b)]; };
// шаббат для воронки: пт 14:00 — сб 20:00 (как в цепочке писем Spot)
const isSpotShabbat = (p) => (p.dow === 5 && p.min >= 14 * 60) || (p.dow === 6 && p.min < 20 * 60);

/**
 * Ближайшее разрешённое время по часам / шаббату / Йом Кипуру (сейчас — для оценки времени писем цепочки Spot).
 * desiredMs — желаемый момент. o: { windowEndMs, floorMs, hours '10:00-20:00', shabbat true|false, tz, blockDates }.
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

// День события из eventId (`YYYY-MM-DD-<точка>`, как создаёт spotDay.js), иначе null.
const eventDayOf = (eventId) => { const m = String(eventId || '').match(/^(\d{4}-\d{2}-\d{2})/); return m ? m[1] : null; };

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
// ---------- тексты (спецификация: раздел 3 и раунд 7, дословно) ----------
// A1i «знакомство»: ~60 мин после скана, всем сканировавшим, раз на визит; без кнопки — ссылка MC_SPOT_INTRO_URL последней строкой
const A1I = 'תודה שעצרתם בעמדת AVA Spot 🤍 רוצים להכיר אותנו קצת יותר? ככה זה נראה בסטודיו שלנו 👇\n\nThanks for stopping by AVA Spot 🤍 Want to get to know us a little better? Here\'s what our studio looks like 👇';
// A2r «вы зарегистрированы» (0.8.1, тест Влада 3.12): сразу после формы Spot — ссылка на свою галерею, чтобы старая кнопка A2
// не возвращала гостя на форму. Оба языка в одном сообщении (как A1/A2), кнопка → galleryUrl этой регистрации (у пары — у каждого своя).
const A2R = { text: 'נרשמתם! 🎉 התמונות שלכם יופיעו בגלריה מיד אחרי הצילום 👇\n\nYou\'re in! 🎉 Your photos will appear in the gallery right after you shoot 👇', btn: 'לגלריה שלי 📸' };
// ключ регистрации для A2r: токен гостя из galleryUrl (?t=) — один и тот же в уведомлении и в mc-status; иначе — сам адрес
function regTag(galleryUrl) {
  let t = null;
  try { t = new URL(galleryUrl).searchParams.get('t'); } catch { /* не URL */ }
  const raw = t || String(galleryUrl || '');
  if (!raw) return 'nourl';
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, '');
  if (t && clean && clean.length <= 64) return clean;
  let h = 0; for (const ch of raw) h = (h * 31 + ch.codePointAt(0)) >>> 0; // короткий хеш для длинных/странных адресов
  return `u${h.toString(36)}`;
}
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
// Точка расширения (0.8.3): канал разрешён для серверных сообщений воронки? channels — MC_SPOT_CHANNELS (['ig'] по умолчанию).
// Включать fb/tt — только после своих текстов и проверки окна / формата sendContent канала (см. manychat.contentFor).
const funnelChannelAllowed = (channels, ch) => (channels || ['ig']).includes(ch || 'ig');
// src из Spot: 'ig' | 'fb' | 'tt', иначе null (не подтверждает канал)
const parseSrc = (v) => (['ig', 'fb', 'tt'].includes(String(v || '').trim().toLowerCase()) ? String(v).trim().toLowerCase() : null);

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
        booked: tri(j.booked), emailOptOut: tri(j.emailOptOut), marketing: tri(j.marketing), // null — поля нет (старый Spot): решает сохранённое
        giftDeadline: Object.prototype.hasOwnProperty.call(j, 'giftDeadline') ? (j.giftDeadline || null) : undefined, // null — дедлайна нет; undefined — поля нет
        offerUrl: j.offerUrl || null, src: parseSrc(j.src),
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

// ---------- пять правил времени (спецификация, раздел 20) ----------
// Разрешённые моменты — объединение отрезков [a, b] (мс, по минутам). Чистые функции над отрезками:
const ceilMin = (t) => Math.ceil(t / MIN) * MIN;
const floorMin = (t) => Math.floor(t / MIN) * MIN;
const norm = (ivs) => ivs.map(([a, b]) => [ceilMin(a), floorMin(b)]).filter(([a, b]) => a <= b).sort((x, y) => x[0] - y[0]);
// вычесть открытый интервал (a, b): остаются точки ≤ a и ≥ b
function minus(ivs, a, b) {
  const out = [];
  for (const [x, y] of ivs) {
    if (y <= a || x >= b) { out.push([x, y]); continue; }
    if (x <= a) out.push([x, a]);
    if (y >= b) out.push([b, y]);
  }
  return out;
}
const clip = (ivs, lo, hi) => ivs.map(([a, b]) => [Math.max(a, lo), Math.min(b, hi)]).filter(([a, b]) => a <= b);
/**
 * Поиск слота: желаемое время → ближайшее разрешённое (по минутам).
 * dir: 'nearest' (в обе стороны; при равенстве — позднее) | 'forward' (не раньше желаемого).
 * → { at, how: 'desired'|'earlier'|'later' } | null
 */
function pickSlot(ivs, desired, dir = 'nearest') {
  const d = ceilMin(desired);
  let best = null;
  for (const [a, b] of norm(ivs)) {
    let t;
    if (dir === 'forward') { t = Math.max(d, a); if (t > b) continue; } else t = Math.min(Math.max(d, a), b);
    if (best == null || Math.abs(t - d) < Math.abs(best - d) || (Math.abs(t - d) === Math.abs(best - d) && t > best)) best = t;
  }
  return best == null ? null : { at: best, how: best === d ? 'desired' : best < d ? 'earlier' : 'later' };
}

// ---------- воронка ----------
// deps: send(key, text, buttons, why) — отправка карточки через ManyChat (окно 24 ч проверяет сама);
//       humanActive(key), isStop(text), mcMeta(key)
function createMcSpot({ cfg, q, now, log, notifier, spotApi, send, humanActive, isStop, mcMeta }) {
  const S = cfg.MC.spot;
  const tz = cfg.TIMEZONE;
  const GAP = S.gapMin * MIN; // правила 3 и 4: 30 мин
  const iso = (t = now()) => new Date(t).toISOString();
  const mode = () => S.mode;
  const ymd = (t) => T.parts(new Date(t), tz).ymd;
  const at = (day, min) => T.localToUtc(day, Math.floor(min / 60), min % 60, tz).getTime();
  const winEnd = (lastIso) => Date.parse(lastIso) + DAY - S.marginMin * MIN; // правило 2: последнее действие + 24 ч − 15 мин
  const ctx = (mc) => ({ kind: 'spot', phone: mcKey(mc) });
  const langOf = (l) => (['he', 'en', 'ru'].includes(l) ? l : 'he');
  const noMail = (row) => Boolean(row.email_opt_out); // «не присылать письма»: A3 только с галереей, без A4
  const noMarketing = (row) => row.marketing === 0; // marketing=false: в директе подарка нет (как в d0)
  const sentSt = () => (mode() === 'dry' ? ['sent', 'dry'] : ['sent']);
  const confirmMode = () => S.confirm || 'off'; // A2r: свой переключатель MC_SPOT_CONFIRM (действует только при MC_SPOT=dry|on)
  // канал визита: ig | fb | tt (записи до 0.8.3 — ig); сообщения воронки — только разрешённым каналам (MC_SPOT_CHANNELS)
  const chOf = (row) => (row && row.channel) || 'ig';
  const channelAllowed = (row) => funnelChannelAllowed(S.channels, chOf(row));
  const chSkip = (row) => (channelAllowed(row) ? null : `skip: channel ${chOf(row)} (MC_SPOT_CHANNELS=${(S.channels || []).join(',') || 'none'})`);

  // Ключи «раз на гостя»: A1i и REC — на визит (день скана по Израилю), A3/A4 — на событие Spot.
  const BY_VISIT = new Set(['A1i', 'REC']); // REC — проверка регистрации через mc-status (без сообщения)
  const visitTag = (row) => ymd(Date.parse(row.scan_at || row.click_at || iso()));
  const eventTag = (row) => String(row.event_id || 'noevent').replace(/:/g, '_');
  const keyFor = (row, step) => `spot:${row.mc}:${BY_VISIT.has(step) ? visitTag(row) : eventTag(row)}:${step}`;
  const sibling = (j, step) => j.key.replace(/:[^:]+$/, `:${step}`);
  const lastRegMs = (row) => Math.max(Date.parse(row.reg_at || '') || 0, Date.parse(row.last_reg_at || '') || 0);
  // зарегистрирован в этот визит (последняя регистрация не раньше скана/нажатия − 10 мин — запас на часы серверов)
  const regThisVisit = (row) => {
    if (!row.reg_at) return false;
    const v = Date.parse(row.scan_at || row.click_at || '');
    return !Number.isFinite(v) || lastRegMs(row) > v - 10 * MIN;
  };
  const introOnlyUnregistered = () => S.introFor !== 'all';
  // дедлайн подарка: giftDeadline из Spot; поле было и равно null → дедлайна нет (обычный QR); поля не было → T_reg + 24 ч
  const deadlineOf = (row) => {
    if (row.no_deadline) return null;
    const d = Date.parse(row.gift_deadline || '');
    return Number.isFinite(d) ? d : Date.parse(row.reg_at) + S.giftHours * HOUR;
  };

  async function tg(html) {
    if (!notifier || !notifier.send) return;
    try { await notifier.send(html); } catch (e) { log('warn', `Telegram: ${e.message}`); }
  }

  // Правило 4: все другие сообщения этому человеку — отрезки [a, b]:
  // наши DM (отправленные и запланированные), d0 каждой регистрации (+5 мин), письма цепочек Spot (оценка spotChain, +15 мин на пачки).
  const chainOf = (regAt, eventId, closesAt, optOut, marketing) => spotChainTimes({ regMs: Date.parse(regAt), eventDay: eventDayOf(eventId), closesAt,
    optOut: Boolean(optOut), marketing: marketing !== 0, tz, shabbat: S.chainShabbat });
  function messages(row, step, exceptId) {
    const out = [];
    for (const j of q.jobsByMc.all(row.mc)) {
      if (j.id === exceptId || j.step === 'REC') continue;
      if (sentSt().includes(j.status) && j.sent_at) { const t = Date.parse(j.sent_at); out.push([t, t, j.step]); continue; }
      if (j.status !== 'scheduled' || !j.send_at || j.step === step) continue;
      if (step === 'A3' && j.step === 'A4') continue; // A4 строится от A3
      if (j.step === 'A1i' && introOnlyUnregistered() && regThisVisit(row)) continue; // такой A1i не уйдёт
      const t = Date.parse(j.send_at); out.push([t, t, j.step]);
    }
    // наши обычные исходящие в этот чат (ответы ИИ, черновики Влада, сторис, коины) — тоже «другие сообщения»
    for (const x of q.msgOutSince.all(mcKey(row.mc), iso(now() - 2 * DAY))) { const t = Date.parse(x.at); if (Number.isFinite(t)) out.push([t, t, `chat:${x.source || 'out'}`]); }
    const regs = [];
    if (row.reg_at) {
      regs.push([row.reg_at, row.event_id, row.closes_at, noMail(row), row.marketing]);
      if (row.last_reg_at && Date.parse(row.last_reg_at) !== Date.parse(row.reg_at)) {
        regs.push([row.last_reg_at, row.event_id, row.closes_at, row.last_opt == null ? noMail(row) : Boolean(row.last_opt), row.last_marketing == null ? row.marketing : row.last_marketing]);
      }
    }
    if (row.prev_reg_at) regs.push([row.prev_reg_at, row.prev_event_id, row.prev_closes_at, row.prev_opt, row.prev_marketing]);
    // d0 = регистрация + 5 мин; Spot сдвигает его на lastDmAt + 30 мин (последний наш DM к моменту регистрации)
    const dms = out.filter((x) => ['A1i', 'A3', 'A4'].includes(x[2])).map((x) => x[0]);
    for (const r of regs) {
      const rt = Date.parse(r[0]);
      const before = dms.filter((t) => t <= rt);
      const d0 = Math.max(rt + 5 * MIN, before.length ? Math.max(...before) + GAP : 0); out.push([d0, d0, 'd0']);
      const c = chainOf(...r);
      for (const k of ['e1', 'e2', 'e3']) if (c[k] != null) out.push([c[k], c[k] + S.chainBatchMin * MIN, k]);
    }
    return out;
  }

  /**
   * Разрешённые моменты для шага step по пяти правилам:
   *  1) часы (A3/A4 — MC_SPOT_HOURS; A1i — MC_SPOT_VISIT_HOURS и только в день визита; Йом Кипур — как везде);
   *  2) окно: ≤ последнее действие + 24 ч − 15 мин;
   *  3) ≥ последнее действие человека (скан / нажатие / сообщение) + 30 мин; и не раньше сейчас;
   *  4) не ближе 30 мин к любому другому сообщению (messages);
   *  5) A4/A4g — в календарный день после дня A3.
   * o: { exceptId, a3At (для A4), hiMs (доп. верхняя граница: дедлайн − 30), loMs (доп. нижняя: повтор mc-status) }
   */
  function allowed(row, step, o = {}) {
    if (!row.last_at) return [];
    const li = q.mcLastIn.get(mcKey(row.mc)); // сообщение гостя (на случай, если last_at не обновился)
    const last = Math.max(Date.parse(row.last_at), li ? Date.parse(li.at) || 0 : 0);
    // «не раньше сейчас» — с точностью до минуты (floor): интервалы норм. до целых минут (ceil начала), и при now() = 09:35:24
    // начало 09:36 > now → allowedNow() ложь, а пересчёт ставит на 09:36 — бесконечный цикл (0.11.2, гость mc:402612271 7.12)
    let lo = Math.max(floorMin(now()), last + GAP, o.loMs || 0);
    let hi = Math.min(winEnd(row.last_at), o.hiMs == null ? Infinity : o.hiMs);
    const [start, end] = range(step === 'A1i' ? S.visitHours : S.hours);
    let days;
    if (step === 'A1i') { const v = visitTag(row); days = [v]; }
    else {
      if (step === 'A4' && o.a3At != null) lo = Math.max(lo, at(T.addDays(ymd(o.a3At), 1), 0)); // правило 5
      days = [];
      if (lo <= hi) for (let d = ymd(lo); d <= ymd(hi) && days.length < 10; d = T.addDays(d, 1)) days.push(d);
    }
    let ivs = [];
    for (const d of days) {
      if ((cfg.BLOCK_DATES || []).includes(d)) continue;
      const eve = (cfg.BLOCK_DATES || []).some((b) => T.addDays(b, -1) === d);
      ivs.push([at(d, start), at(d, Math.min(end, eve ? 16 * 60 : end)) - MIN]);
    }
    ivs = clip(ivs, lo, hi);
    for (const [a, b] of messages(row, step, o.exceptId)) ivs = minus(ivs, a - GAP, b + GAP);
    return norm(ivs);
  }
  const allowedNow = (ivs) => { const t = now(); return ivs.some(([a, b]) => t >= a && t < b + MIN); }; // запас минуты на шаг планировщика
  const dayOnly = (ivs, d) => clip(ivs, at(d, 0), at(T.addDays(d, 1), 0) - MIN);
  const NO_SLOT = 'no allowed time (hours / 24 h window / 30 min after guest / 30 min to other messages / A3 and A4 on different days)';

  // поставить / перепланировать; onlyNew — не трогать уже существующий. muted — пересчёт из runJob пишет в лог одну свою строку
  let muted = false;
  function plan(key, mc, step, desiredMs, res, { onlyNew = false } = {}) {
    const status = res.at != null ? 'scheduled' : 'skipped';
    const sendAt = res.at != null ? iso(res.at) : null;
    const reason = res.at != null ? res.how : res.skip;
    const ins = q.jobAdd.run({ key, mc, step, status, send_at: sendAt, desired_at: iso(desiredMs), reason, meta: null, now: iso() });
    if (!ins.changes) {
      if (onlyNew) return q.jobGet.get(key);
      const ex = q.jobGet.get(key);
      if (!ex || !['scheduled', 'skipped'].includes(ex.status)) return ex;
      q.jobPlan.run(status, sendAt, iso(desiredMs), reason, null, iso(), ex.id);
    }
    if (!muted) log('info', status === 'scheduled' ? `${step}: на ${sendAt} (${reason})` : `${step}: пропуск — ${reason}`, ctx(mc));
    return q.jobGet.get(key);
  }
  const cancelKey = (key, step, mc, why) => { if (q.jobCancel.run(why, iso(), key).changes) log('info', `${step}: отменено — ${why}`, ctx(mc)); };
  const cancel = (row, steps, why) => { for (const s of steps) cancelKey(keyFor(row, s), s, row.mc, why); };

  // ---------- планирование ----------
  // A1i: скан + 60 мин, вперёд, в день визита (только незарегистрированным — при MC_SPOT_INTRO_FOR=unregistered)
  function planA1i(row, { onlyNew = true } = {}) {
    if (!S.introUrl) { log('info', 'A1i: MC_SPOT_INTRO_URL не задан — знакомство не планируем', ctx(row.mc)); return null; }
    const key = keyFor(row, 'A1i');
    const desired = Date.parse(row.scan_at) + S.introMin * MIN;
    if (chSkip(row)) return plan(key, row.mc, 'A1i', desired, { skip: chSkip(row) }, { onlyNew });
    const ex = q.jobGet.get(key);
    const r = pickSlot(allowed(row, 'A1i', { exceptId: ex && ex.id }), desired, 'forward');
    return plan(key, row.mc, 'A1i', desired, r || { skip: NO_SLOT }, { onlyNew });
  }

  // A3: регистрация + 4 ч → ближайшее разрешённое в день регистрации, иначе на следующий день; иначе пропуск
  function planA3(row, { onlyNew = false, loMs = 0 } = {}) {
    if (row.stopped_at) return null;
    const key = keyFor(row, 'A3');
    const reg = Date.parse(row.reg_at);
    const desired = reg + S.a3Hours * HOUR;
    if (chSkip(row)) return plan(key, row.mc, 'A3', desired, { skip: chSkip(row) }, { onlyNew });
    if (!row.last_at) return plan(key, row.mc, 'A3', desired, { skip: 'no known chat activity (no scan/click/message) — window unknown' }, { onlyNew });
    const ex = q.jobGet.get(key);
    const ivs = allowed(row, 'A3', { exceptId: ex && ex.id, loMs });
    const d1 = ymd(reg);
    for (const [d, tag] of [[d1, ''], [T.addDays(d1, 1), 'next day: ']]) {
      const r = pickSlot(dayOnly(ivs, d), desired, 'nearest');
      if (r) return plan(key, row.mc, 'A3', desired, { ...r, how: `${tag}${r.how}` }, { onlyNew });
    }
    return plan(key, row.mc, 'A3', desired, { skip: `${NO_SLOT} on registration day or next day` }, { onlyNew });
  }

  // A4 (дедлайн): дедлайн − 75 мин, не позже дедлайн − 30; A4g (сертификат): как можно позже в окне. Ближайшее в обе стороны.
  function a4Slot(row, a3At, byDeadline, exceptId) {
    if (byDeadline) {
      const deadline = deadlineOf(row);
      const desired = deadline - S.a4BeforeDeadlineMin * MIN;
      const r = pickSlot(allowed(row, 'A4', { exceptId, a3At, hiMs: deadline - S.a4DeadlineMarginMin * MIN }), desired, 'nearest');
      return { desired, res: r || { skip: NO_SLOT } };
    }
    const desired = winEnd(row.last_at);
    const r = pickSlot(allowed(row, 'A4', { exceptId, a3At }), desired, 'nearest');
    return { desired, res: r || { skip: NO_SLOT } };
  }
  function planA4(row) {
    if (row.stopped_at || !row.reg_at) return null;
    const key = keyFor(row, 'A4');
    if (chSkip(row)) return plan(key, row.mc, 'A4', now(), { skip: chSkip(row) });
    if (!row.last_at) return plan(key, row.mc, 'A4', now(), { skip: 'no known chat activity — window unknown' });
    if (noMail(row)) return plan(key, row.mc, 'A4', now(), { skip: 'email opt-out in Spot form — no A4' });
    if (noMarketing(row)) return plan(key, row.mc, 'A4', now(), { skip: 'marketing=false — no gift messages (as d0), no A4' });
    const a3 = q.jobGet.get(keyFor(row, 'A3'));
    if (!a3 || !['scheduled', 'sending', ...sentSt()].includes(a3.status)) return plan(key, row.mc, 'A4', now(), { skip: `A3 not planned (${a3 ? a3.status : 'none'})` });
    const a3At = Date.parse(a3.sent_at || a3.send_at);
    const ex = q.jobGet.get(key);
    const exId = ex && ex.id;
    if (deadlineOf(row) == null) { // нет дедлайна (обычный QR) — только A4g, если гость окажется claimed/booked
      const g0 = a4Slot(row, a3At, false, exId);
      if (g0.res.at != null) g0.res.how = `A4g slot (${g0.res.how}; no gift deadline)`;
      return plan(key, row.mc, 'A4', g0.desired, g0.res);
    }
    const d = a4Slot(row, a3At, true, exId);
    if (d.res.at != null) return plan(key, row.mc, 'A4', d.desired, d.res);
    // напоминание о дедлайне не помещается — слот A4g (вариант выбирается при отправке)
    const g = a4Slot(row, a3At, false, exId);
    if (g.res.at != null) g.res.how = `A4g slot (${g.res.how}; deadline reminder does not fit)`;
    return plan(key, row.mc, 'A4', g.desired, g.res);
  }

  // действие человека (скан в тот же день, нажатие, сообщение): окно и правило 3 сдвинулись — запланированные A3/A4 пересчитываются
  const TIME_SKIP = /no allowed time|window|A3 not planned|A3 not sent/;
  function replanOnAction(row) {
    if (!row || !row.reg_at || row.stopped_at || (row.closes_at && Date.parse(row.closes_at) <= now())) return;
    const a3 = q.jobGet.get(keyFor(row, 'A3'));
    if (a3 && (a3.status === 'scheduled' || (a3.status === 'skipped' && TIME_SKIP.test(a3.reason || '')))) planA3(row);
    const a4 = q.jobGet.get(keyFor(row, 'A4'));
    if (!a4 || a4.status === 'scheduled' || (a4.status === 'skipped' && TIME_SKIP.test(a4.reason || ''))) planA4(q.spotGet.get(row.mc));
  }

  // ---------- A2r: «вы зарегистрированы» + ссылка на галерею (мгновенный ответ на действие гостя) ----------
  // Один раз на (mc, событие, регистрация): ключ spot:<mc>:<событие>:A2r:<токен гостя>. У пары две регистрации с одного mc —
  // у каждой свой токен и свой galleryUrl, поэтому каждая получает свою ссылку; повтор того же уведомления / mc-status — нет.
  // Правила часов (1), «не перебивать» (3), «не надоедать» (4) и «одно продающее» (5) к A2r не применяются; окно 24 ч (2) — да.
  // В lastDmAt для Spot A2r не входит (jobLastDm — только A1i/A3/A4): письмо d0 из-за него не сдвигается.
  // Для последующих A1i/A3/A4 A2r — обычное «другое сообщение» по правилу 4 (messages()).
  function confirmReg(mc, eventId, galleryUrl, why) {
    if (confirmMode() === 'off') return null;
    const row = q.spotGet.get(mc);
    if (chSkip(row)) { log('info', `A2r: ${chSkip(row)}`, ctx(mc)); return null; }
    const key = `spot:${mc}:${eventTag({ event_id: eventId })}:A2r:${regTag(galleryUrl)}`;
    const ins = q.jobAdd.run({ key, mc, step: 'A2r', status: 'scheduled', send_at: iso(), desired_at: iso(), reason: why,
      meta: JSON.stringify({ url: galleryUrl || null }), now: iso() });
    if (!ins.changes) { log('info', `A2r: уже было для этой регистрации (${why}) — не повторяем`, ctx(mc)); return null; }
    const j = q.jobGet.get(key);
    // отправка — сразу, но после ответа Spot (ответ /registered синхронный и от A2r не зависит)
    const done = Promise.resolve().then(() => runJob(j)).catch((e) => {
      log('error', `A2r: ${e.message}`, ctx(mc));
      q.jobDone.run('failed', String(e.message).slice(0, 300), null, null, iso(), j.id);
    });
    return { job: j, done };
  }

  // ---------- входы ----------
  // Скан пишется в любом режиме (нужен для подавления /mc/follow); сообщения при MC_SPOT=off не планируются.
  function onScan(m) {
    const t = now();
    const before = q.spotGet.get(m.id);
    q.spotScan.run({ mc: m.id, at: iso(t), ch: shortChannel(m.ch || m.channel) });
    // новый визит (другой день) — незавершённые A3/A4 прошлого события больше не нужны
    const prev = before && (before.scan_at || before.reg_at);
    const newDay = before && before.reg_at && prev && ymd(Date.parse(prev)) !== ymd(t);
    if (newDay) cancel(before, ['A3', 'A4'], 'superseded by a new visit');
    const row = q.spotGet.get(m.id);
    if (row.stopped_at) { log('info', 'Spot scan: гость писал STOP — без сообщений', ctx(m.id)); return { skipped: 'stopped' }; }
    if (mode() === 'off') { log('info', 'Spot scan: записан (MC_SPOT=off — без сообщений)', ctx(m.id)); return { skipped: 'MC_SPOT=off' }; }
    const a1i = planA1i(row);
    planRec(row, t);
    if (!newDay) replanOnAction(row);
    log('info', `Spot scan: spot_ig записан (channel ${chOf(row)}${channelAllowed(row) ? '' : ' — skip: channel, без сообщений'})`, ctx(m.id));
    return { ok: true, a1i: a1i && a1i.status };
  }

  // REC: через 90 мин после скана/нажатия — если /mc/spot/registered не пришёл, спросить mc-status (восстановление)
  function planRec(row, t) {
    const atMs = t + S.recoverMin * MIN;
    return plan(keyFor(row, 'REC'), row.mc, 'REC', atMs, { at: atMs, how: 'recovery check' });
  }

  // Только регистрация ЭТОГО визита: regAt не раньше скана/нажатия − 10 мин. Иначе — не восстанавливаем.
  function recoverFrom(st, row, why) {
    if (!st.registered || !st.eventId || !st.regAt) return false;
    if (row.reg_at && st.eventId === row.event_id) return false; // уже знаем
    const v = Date.parse(row.scan_at || row.click_at || '');
    const r = Date.parse(st.regAt);
    if (!Number.isFinite(r) || (Number.isFinite(v) && r <= v - 10 * MIN)) return false;
    log('warn', `${why}: регистрация найдена только через mc-status — восстанавливаем`, ctx(row.mc));
    const res = onRegistered({ mc: row.mc, eventId: st.eventId, name: st.name, lang: st.lang, galleryUrl: st.galleryUrl, giftUrl: st.giftUrl, closesAt: st.closesAt, regAt: st.regAt,
      emailOptOut: Boolean(st.emailOptOut || st.unsub), marketing: st.marketing, offerUrl: st.offerUrl, ...(st.src ? { src: st.src } : {}),
      ...(st.giftDeadline !== undefined ? { giftDeadline: st.giftDeadline } : {}) }, { via: why });
    return { done: (res && res.done) || Promise.resolve() };
  }

  function onClick(m) {
    if (mode() === 'off') { log('info', 'Spot click: MC_SPOT=off — ничего не делаем', ctx(m.id)); return { skipped: 'MC_SPOT=off' }; }
    const t = now();
    q.spotClick.run({ mc: m.id, at: iso(t), ch: shortChannel(m.ch || m.channel) });
    const row = q.spotGet.get(m.id);
    if (row.stopped_at) return { skipped: 'stopped' };
    if (regThisVisit(row)) { replanOnAction(row); return { ok: true, registered: true }; }
    planRec(row, t);
    replanOnAction(row);
    return { ok: true };
  }

  // body: { mc, eventId, name, lang, galleryUrl, giftUrl, closesAt, regAt, emailOptOut, marketing, giftDeadline, offerUrl }
  function onRegistered(body, { via = 'notification' } = {}) {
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
    // src из Spot ('ig'|'fb'|'tt') — подтверждение канала визита (кнопка в директе ведёт на форму с &src=…)
    const src = parseSrc(b.src);
    if (src) {
      const was = before && before.channel ? before.channel : null;
      q.spotSetCh.run(src, iso(), mc);
      if (was && was !== src) log('warn', `Spot registered: src=${src}, а скан/нажатие были из ${was} — канал по Spot`, ctx(mc));
    }
    const dup = Boolean(before && before.reg_at && (before.event_id || null) === eventId);
    const row = q.spotGet.get(mc);
    cancel(row, ['REC'], 'registered');
    if (introOnlyUnregistered() && regThisVisit(row)) cancel(row, ['A1i'], 'registered — A1i only for unregistered (MC_SPOT_INTRO_FOR)');
    let a3; let a4;
    if (dup) { // повтор того же события: данные первой регистрации; новый d0 — правило 4 пересчитывает запланированные A3/A4
      log('info', 'Spot registered: повтор того же события — данные первой регистрации', ctx(mc));
      replanOnAction(row);
      a3 = q.jobGet.get(keyFor(row, 'A3')); a4 = q.jobGet.get(keyFor(row, 'A4'));
    } else {
      a3 = planA3(row, { onlyNew: true });
      a4 = planA4(row);
    }
    // A2r — после планирования A3/A4 и до ответа; отправка асинхронная (в ответ Spot A2r не попадает ни до, ни после отправки)
    const a2r = confirmReg(mc, eventId, url(b.galleryUrl), via === 'notification' ? 'registered (notification)' : `registered (recovered via mc-status, ${via})`);
    const out = (j) => (j ? { status: j.status, at: j.send_at, reason: j.reason } : null);
    const dl = deadlineOf(row);
    // lastDmAt — последнее отправленное серверное DM (A1i/A3/A4): Spot ставит d0 не раньше lastDmAt + 30 мин
    const lastDm = (q.jobLastDm.get(mc) || {}).at || null;
    return { status: 200, json: { ok: true, duplicate: dup, deadline: dl == null ? null : iso(dl), lastDmAt: lastDm ? iso(Date.parse(lastDm)) : null, A3: out(a3), A4: out(a4) },
      done: a2r ? a2r.done : null }; // done — для тестов и восстановления (в HTTP-ответ не идёт)
  }

  // ответ на A4/A4g: входящее в течение MC_SPOT_REPLIED_HOURS после фактической отправки A4 этого события → replied_a4_at
  function markReplied(row) {
    if (!row || !row.reg_at || row.replied_a4_at) return;
    const a4 = q.jobGet.get(keyFor(row, 'A4'));
    if (!a4 || a4.status !== 'sent' || !a4.sent_at) return;
    const t = now() - Date.parse(a4.sent_at);
    if (t >= 0 && t <= S.repliedWindowHours * HOUR && q.spotReplied.run(iso(), iso(), row.mc).changes) log('info', `A4: гость ответил (${a4.variant || 'A4'})`, ctx(row.mc));
  }

  // /mc/inbound: T_last (окно, правило 3), STOP. Ответ гостя — обычный ИИ.
  // ch — канал входящего (ig | fb | tt): окно 24 ч у каждого канала своё, поэтому last_at и перенос A3/A4 — только если канал
  // совпадает с каналом визита. STOP — из любого канала (человек один).
  function onInbound(key, text, ch = 'ig') {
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
    if (shortChannel(ch) !== chOf(row)) { log('info', `Spot: входящее из ${shortChannel(ch)}, визит из ${chOf(row)} — окно визита не продлеваем`, ctx(mc)); return {}; }
    q.spotLast.run(iso(), iso(), mc);
    replanOnAction(q.spotGet.get(mc));
    return {};
  }

  function onHandoff(key) {
    const mc = mcId(key);
    const row = q.spotGet.get(mc);
    if (row) cancel(row, ['A1i', 'A3', 'A4'], 'handoff to Vlad');
  }

  // гость Spot за последние MC_SPOT_IG_DAYS — приветствие B1 не для него; сторис ему начисляет Spot
  function recentScan(key) {
    const row = q.spotGet.get(mcId(key));
    return Boolean(row && row.scan_at && now() - Date.parse(row.scan_at) < S.igDays * DAY);
  }

  // ---------- отправка ----------
  const who = (mc) => { const mm = mcMeta(mcKey(mc)) || {}; return `${mm.igUsername ? `<b>@${esc(mm.igUsername)}</b>` : esc(mm.firstName || 'no name')} · <code>mc:${esc(mc)}</code>`; };
  async function deliver(j, key, text, buttons, why) {
    const m = j.step === 'A2r' ? confirmMode() : mode(); // A2r — свой переключатель MC_SPOT_CONFIRM
    if (m === 'dry') {
      q.jobDone.run('dry', 'dry: not sent', j.variant || null, iso(), iso(), j.id);
      log('info', `DRY ${j.step}: ушло бы — ${text.slice(0, 100)}${buttons.length ? ` [${buttons.map((b) => b.caption).join(' | ')}]` : ''}`, ctx(j.mc));
      if (j.step === 'A3' || j.step === 'A4') await tg(`🧪 <b>[dry] Spot ${j.step}</b> would be sent now${j.variant ? ` (${esc(j.variant)})` : ''}\n${who(j.mc)}`);
      return 'dry';
    }
    try {
      await send(key, text, buttons, `${j.step} (${why})`, CH_LONG[chOf(q.spotGet.get(j.mc))]);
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
    const late = now() - Date.parse(j.send_at);
    if (j.step === 'A2r') return runA2r(j, key, late);
    if (j.step === 'A1i' && late > 30 * MIN) return done(j, 'skipped', `stale: ${Math.round(late / MIN)} min overdue`);
    if (mode() === 'off') { q.jobRetry.run(j.send_at, 'MC_SPOT=off — paused', iso(), j.id); return 'paused'; }
    let row = q.spotGet.get(j.mc);
    if (!row) return done(j, 'skipped', 'no spot record');
    if (row.stopped_at) return done(j, 'cancelled', `stopped (${row.stop_reason || 'STOP'})`);
    if (j.key !== keyFor(row, j.step)) return done(j, 'skipped', 'superseded by a newer visit / event');
    if (j.step !== 'REC' && chSkip(row)) return done(j, 'skipped', chSkip(row)); // канал визита сменился после планирования

    if (j.step === 'REC') {
      if (regThisVisit(row)) return done(j, 'skipped', 'not needed: registration received');
      if (!spotApi || !spotApi.configured()) return done(j, 'skipped', 'mc-status not configured');
      let st;
      try { st = await spotApi.status(j.mc); } catch (e) {
        const retry = now() + S.statusRetryMin * MIN;
        if (row.last_at && retry < winEnd(row.last_at)) { q.jobRetry.run(iso(retry), `mc-status unavailable: ${e.message}`.slice(0, 300), iso(), j.id); log('warn', `REC: mc-status недоступен — повтор в ${iso(retry)}`, ctx(j.mc)); return 'retry'; }
        return done(j, 'skipped', `mc-status unavailable: ${e.message}`);
      }
      const rec = recoverFrom(st, row, 'REC');
      if (rec) { await rec.done; return done(j, 'done', 'registration recovered from mc-status'); }
      return done(j, 'skipped', 'not registered in this visit (mc-status)');
    }
    // окно Instagram при отправке: 24 ч от последнего действия (минус 5 мин запаса на шаг планировщика)
    if (!row.last_at || Date.parse(row.last_at) + DAY - 5 * MIN <= now()) return done(j, 'skipped', 'Instagram 24 h window closed');
    if (humanActive(key)) return done(j, 'cancelled', 'handoff / Vlad is handling this chat');

    // сейчас не разрешено пятью правилами → новый слот той же процедурой (A1i — вперёд в день визита)
    const toScheduled = (why) => q.jobRetry.run(j.send_at, why.slice(0, 300), iso(), j.id);
    // Защита от цикла (0.11.2): пересчёт по той же причине снова поставил «почти сейчас» (≤ now + 2 мин) — счётчик в meta.replan;
    // после S.replanMax таких пересчётов подряд — skipped с причиной (одна строка в логе), а не новый круг каждую минуту.
    const replan = (why, loMs = 0) => {
      const m0 = (() => { try { return JSON.parse(j.meta || 'null') || {}; } catch { return {}; } })();
      const prev = m0.replan && m0.replan.why === why ? m0.replan.n : 0;
      toScheduled(why);
      const r = q.spotGet.get(j.mc);
      let nj;
      muted = true;
      try {
        if (j.step === 'A3') nj = planA3(r, { loMs });
        else if (j.step === 'A4') nj = planA4(r);
        else nj = planA1i(r, { onlyNew: false });
      } finally { muted = false; }
      if (nj && nj.status === 'scheduled') {
        const soon = Date.parse(nj.send_at) <= now() + 2 * MIN;
        const n = soon ? prev + 1 : 0;
        if (n >= S.replanMax) {
          const reason = `replan loop guard: ${n}× «${why}» → ${nj.send_at} — skipped`;
          q.jobDone.run('skipped', reason.slice(0, 300), null, null, iso(), nj.id);
          log('warn', `${j.step}: ${reason}`, ctx(j.mc));
          return 'skipped';
        }
        q.jobMeta.run(JSON.stringify({ ...m0, replan: n ? { why, n } : undefined }), iso(), nj.id);
      }
      log('info', `${j.step}: ${why} — пересчёт → ${nj ? `${nj.status} ${nj.send_at || nj.reason}` : 'нет'}`, ctx(j.mc));
      return nj && nj.status === 'scheduled' ? 'deferred' : 'skipped';
    };

    if (j.step === 'A1i') {
      if (!S.introUrl) return done(j, 'skipped', 'MC_SPOT_INTRO_URL not set');
      // регистрации этого визита нет — сначала REC (mc-status): уведомление могло потеряться
      if (!regThisVisit(row) && spotApi && spotApi.configured()) {
        try { const st = await spotApi.status(j.mc); const rec = recoverFrom(st, row, 'A1i'); if (rec) { log('info', 'A1i: регистрация восстановлена перед отправкой', ctx(j.mc)); await rec.done; } } catch (e) { log('warn', `A1i: mc-status недоступен — ${e.message}`, ctx(j.mc)); }
        row = q.spotGet.get(j.mc);
      }
      if (introOnlyUnregistered() && regThisVisit(row)) return done(j, 'skipped', 'registered in this visit — A1i only for unregistered');
      if (!allowedNow(allowed(row, 'A1i', { exceptId: j.id }))) return replan('not allowed now (five rules)');
      return deliver(j, key, `${A1I}\n${S.introUrl}`, [], 'spot intro');
    }

    let a3 = null;
    if (j.step === 'A3') {
      if (!allowedNow(allowed(row, 'A3', { exceptId: j.id }))) return replan('not allowed now (five rules)');
    } else {
      a3 = q.jobGet.get(sibling(j, 'A3'));
      if (!a3 || !(a3.status === 'sent' || (mode() === 'dry' && a3.status === 'dry'))) return done(j, 'skipped', `A3 not sent (${a3 ? a3.status : 'none'})`);
      if (!allowedNow(allowed(row, 'A4', { exceptId: j.id, a3At: Date.parse(a3.sent_at) }))) return replan('not allowed now (five rules)');
    }
    let st;
    try { st = await spotApi.status(j.mc); } catch (e) {
      const why = `mc-status unavailable: ${e.message}`;
      if (j.step === 'A3') return replan(why, now() + S.statusRetryMin * MIN);
      const r = pickSlot(allowed(row, 'A4', { exceptId: j.id, a3At: Date.parse(a3.sent_at), loMs: now() + S.statusRetryMin * MIN }), now() + S.statusRetryMin * MIN, 'forward');
      if (r) { q.jobRetry.run(iso(r.at), why.slice(0, 300), iso(), j.id); log('warn', `${j.step}: ${why} — повтор в ${iso(r.at)}`, ctx(j.mc)); return 'retry'; }
      return done(j, 'skipped', `${why}; no allowed time left in window`);
    }
    if (!st.registered) return done(j, 'skipped', 'not registered (mc-status)');
    // согласия, имя, дедлайн и ссылки — из mc-status (Spot отвечает по владельцу mc); поля нет — сохранённые
    const optOut = Boolean(st.unsub) || (st.emailOptOut == null ? noMail(row) : st.emailOptOut === true); // отписан — только галерея, без подарка и A4
    const noMkt = st.marketing == null ? noMarketing(row) : st.marketing === false; // marketing=false — подарка нет (как в d0)
    const https = (v) => (/^https:\/\//.test(String(v || '')) ? String(v) : null);
    const giftUrl = https(st.giftUrl) || row.gift_url;
    const deadline = st.giftDeadline === undefined ? deadlineOf(row) : st.giftDeadline === null ? null
      : (Number.isFinite(Date.parse(st.giftDeadline)) ? Date.parse(st.giftDeadline) : deadlineOf(row));
    const lang = langOf(row.lang);
    const name = row.name_conflict ? '' : firstName(st.name || row.name);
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
      if (gift) btns.push({ caption: t.gift, url: (giftUrl && withParam(giftUrl, 'c', 'dm-a3')) || GIFT_FALLBACK('dm-a3') });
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
      const offer = https(st.offerUrl) || row.offer_url;
      return deliver(j, key, gtext, [{ caption: A4G.btn[lang], url: (offer && withParam(offer, 'c', 'dm-a4g')) || OFFER_FALLBACK }], 'gift card offer (A4g)');
    }
    if (deadline == null) return done(j, 'skipped', 'no gift deadline (regular QR) and not claimed/booked — no A4');
    if (now() > deadline - S.a4DeadlineMarginMin * MIN) return done(j, 'skipped', 'gift deadline passed / too close and not claimed — no A4');
    if (galleryClosed) return done(j, 'skipped', 'gallery already closed');
    if (st.booked == null) log('info', 'A4: бронь — not checked (mc-status booked=null)', ctx(j.mc));
    const hours = Math.floor((deadline - now()) / HOUR);
    let text = A4[lang](name, hours, until(lang, fmt(deadline), tomorrow));
    if (lang === 'he') text = rtlLines(text);
    return deliver(j, key, text, [{ caption: A4.btn[lang], url: (giftUrl && withParam(giftUrl, 'c', 'dm-a4')) || GIFT_FALLBACK('dm-a4') }], 'gift deadline reminder');
  }

  // A2r: только окно 24 ч (правило 2), STOP и передача Владу; часы и паузы — нет (мгновенный ответ на форму)
  async function runA2r(j, key, late) {
    if (mode() === 'off') return done(j, 'skipped', 'MC_SPOT=off');
    if (confirmMode() === 'off') return done(j, 'skipped', 'MC_SPOT_CONFIRM=off');
    if (late > S.confirmStaleMin * MIN) return done(j, 'skipped', `stale: ${Math.round(late / MIN)} min overdue — not an instant reply any more`);
    const row = q.spotGet.get(j.mc);
    if (!row) return done(j, 'skipped', 'no spot record');
    if (row.stopped_at) return done(j, 'cancelled', `stopped (${row.stop_reason || 'STOP'})`);
    if (chSkip(row)) return done(j, 'skipped', chSkip(row));
    if (humanActive(key)) return done(j, 'cancelled', 'handoff / Vlad is handling this chat');
    if (!row.last_at) return done(j, 'skipped', 'no known chat activity (no scan/click/message) — window unknown');
    if (Date.parse(row.last_at) + DAY - 5 * MIN <= now()) return done(j, 'skipped', 'Instagram 24 h window closed');
    let meta = {}; try { meta = JSON.parse(j.meta || '{}'); } catch { /* пусто */ }
    const gal = meta.url && withParam(meta.url, 'c', 'dm-a2r');
    if (!gal) return done(j, 'skipped', 'no galleryUrl');
    return deliver(j, key, A2R.text, [{ caption: A2R.btn, url: gal }], 'registered: gallery link');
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
    const byChannel = {};
    for (const r of q.spotCountsByCh.all(since)) { const { ch, ...c } = r; byChannel[ch] = c; }
    return { mode: mode(), confirm: mode() === 'off' ? `${confirmMode()} (inactive: MC_SPOT=off)` : confirmMode(), channels: S.channels || ['ig'], statusApi: Boolean(spotApi && spotApi.configured()), introUrl: Boolean(S.introUrl), introFor: S.introFor, last30d: { ...q.spotCounts.get(since), jobs, byChannel } };
  }

  // для тестов: пять правил и список сообщений по записи
  const inspect = { allowed: (mc, step, o) => allowed(q.spotGet.get(mc), step, o), messages: (mc, step, exceptId) => messages(q.spotGet.get(mc), step, exceptId) };
  return { onScan, onClick, onRegistered, onInbound, onHandoff, recentScan, processDue, counts, runJob, inspect };
}

module.exports = { slotFor, pickSlot, createMcSpot, createSpotApi, closeDate, firstName, withParam, validMc, funnelChannelAllowed, parseSrc, A1I, A2R, regTag, A3, A4, A4G, rtlLines, eventDayOf, spotChainTimes };
