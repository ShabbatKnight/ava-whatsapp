// Время по Израилю: тихие часы, Йом Кипур, шаббат (только для маркетинга), форматы для шаблонов.

function parts(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  const dow = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[p.weekday];
  return {
    y: Number(p.year), m: Number(p.month), d: Number(p.day), hh: Number(p.hour), mm: Number(p.minute), dow,
    ymd: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute),
  };
}

function tzOffsetMs(date, tz) {
  const p = parts(date, tz);
  const sec = date.getUTCSeconds();
  return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, sec) - Math.floor(date.getTime() / 1000) * 1000;
}

// местные дата и время → момент UTC
function localToUtc(ymd, hh, mm, tz) {
  const [y, m, d] = ymd.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let t = guess - tzOffsetMs(new Date(guess), tz);
  // второй проход — на случай перехода на летнее/зимнее время
  t = guess - tzOffsetMs(new Date(t), tz);
  return new Date(t);
}

function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

const hm = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };

// Йом Кипур: блок с 16:00 накануне до 23:59 самого дня
function isBlocked(p, blockDates) {
  for (const yk of blockDates || []) {
    if (p.ymd === yk) return true;
    if (p.ymd === addDays(yk, -1) && p.min >= 16 * 60) return true;
  }
  return false;
}

// Шаббат для маркетинга: пт 16:00 — сб 20:00
function isShabbat(p) {
  return (p.dow === 5 && p.min >= 16 * 60) || (p.dow === 6 && p.min < 20 * 60);
}

/**
 * Ближайший момент ≥ t, когда можно отправить.
 * opts: { tz, quietStart '08:30', quietEnd '21:00', blockDates [], marketing false, anyHour false }
 * anyHour — без тихих часов (подтверждение брони); Йом Кипур и шаббат для маркетинга действуют всё равно.
 */
function nextAllowed(t, opts) {
  const tz = opts.tz || 'Asia/Jerusalem';
  const start = hm(opts.quietStart || '08:30');
  const end = hm(opts.quietEnd || '21:00');
  let cur = new Date(t);
  for (let i = 0; i < 40; i++) {
    const p = parts(cur, tz);
    if (isBlocked(p, opts.blockDates)) {
      cur = localToUtc(addDays(p.ymd, 1), Math.floor(start / 60), start % 60, tz);
      continue;
    }
    if (!opts.anyHour && p.min < start) { cur = localToUtc(p.ymd, Math.floor(start / 60), start % 60, tz); continue; }
    if (!opts.anyHour && p.min >= end) { cur = localToUtc(addDays(p.ymd, 1), Math.floor(start / 60), start % 60, tz); continue; }
    if (opts.marketing && isShabbat(p)) {
      const sat = p.dow === 5 ? addDays(p.ymd, 1) : p.ymd;
      cur = localToUtc(sat, 20, 0, tz);
      continue;
    }
    return cur;
  }
  return cur;
}

function isAllowedNow(t, opts) {
  return nextAllowed(t, opts).getTime() <= new Date(t).getTime();
}

// ---------- форматы для шаблонов ----------
const DOW = {
  he: ['יום א׳', 'יום ב׳', 'יום ג׳', 'יום ד׳', 'יום ה׳', 'יום ו׳', 'שבת'],
  en: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  ru: ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'],
};
const MON_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// «יום ו׳, 4.12» · «Fri, 4 Dec» · «пт, 4.12»
function dayDate(iso, lang, tz) {
  const p = parts(new Date(iso), tz);
  if (lang === 'en') return `${DOW.en[p.dow]}, ${p.d} ${MON_EN[p.m - 1]}`;
  if (lang === 'ru') return `${DOW.ru[p.dow]}, ${p.d}.${p.m}`;
  return `${DOW.he[p.dow]}, ${p.d}.${p.m}`;
}

// «4.12» · «4 Dec» · «4.12» — дата без дня недели (дата съёмки)
function shortDate(iso, lang, tz) {
  const p = parts(new Date(iso), tz);
  return lang === 'en' ? `${p.d} ${MON_EN[p.m - 1]}` : `${p.d}.${p.m}`;
}

function timeHM(iso, tz) {
  const p = parts(new Date(iso), tz);
  return `${String(p.hh).padStart(2, '0')}:${String(p.mm).padStart(2, '0')}`;
}

module.exports = { parts, localToUtc, addDays, nextAllowed, isAllowedNow, isBlocked, isShabbat, dayDate, shortDate, timeHM, hm };
