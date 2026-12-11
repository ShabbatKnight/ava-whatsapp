'use strict';
// 0.13.0 — правило Влада (11.12.2026): длинные ссылки в Instagram / Messenger не присылаем.
// Любая https-ссылка в исходящем тексте ManyChat уходит URL-кнопкой (до 3), а из текста убирается.
// Метки (utm, promo, /go/<token>) остаются в адресе кнопки — человек их не видит.

const URL_RE = /https?:\/\/[^\s<>"«»]+/g;
const TRAIL_RE = /[.,;:!?)\]}'»”…]+$/;

// подписи ≤ 20 знаков (лимит Meta / ManyChat)
const CAPTIONS = {
  session: { he: 'לבחירת סשן', en: 'Choose my session', ru: 'Выбрать сессию' },
  coins: { he: 'לקבלת 25 AVA Coins', en: 'Get 25 AVA Coins', ru: 'Получить 25 коинов' },
  signup: { he: 'להרשמה באתר', en: 'Sign up', ru: 'Регистрация' },
  gift: { he: 'כרטיס מתנה', en: 'Gift card', ru: 'Подарочная карта' },
  book: { he: 'לקביעת תור', en: 'Book a session', ru: 'Записаться' },
  open: { he: 'לפתיחת הקישור', en: 'Open link', ru: 'Открыть ссылку' },
};

// текст при кнопке вместо ссылки (просьба Влада 11.12.2026): «по ссылке» → «по кнопке ниже»
const BUTTON_WORDING = [
  ['по ссылке ниже', 'по кнопке ниже'], ['по ссылке', 'по кнопке ниже'], ['ссылка ниже', 'кнопка ниже'],
  ['דרך הקישור', 'דרך הכפתור'], ['בקישור למטה', 'בכפתור למטה'],
  ['through this link', 'with the button below'], ['via this link', 'with the button below'], ['link below', 'button below'],
];
const buttonWording = (t) => BUTTON_WORDING.reduce((s, [a, b]) => s.split(a).join(b), String(t));

// тип ссылки: по адресу; трекинговую /go/<token> — по словам текста
function kindOf(url, text) {
  const u = url.toLowerCase();
  if (/[?&]promo=ig25/.test(u)) return 'coins';
  if (/pay\.anivea\.com\/s\//.test(u)) return 'session';
  if (/\/go\//.test(u)) {
    if (/מינוט|דקות|minute|минут/i.test(text)) return 'session';
    if (/coins|коин|קוינס/i.test(text)) return 'coins';
    return 'open';
  }
  if (/\/gift|giftcard|gift-card/.test(u)) return 'gift';
  if (/my-account|sign-?up|register|signup/.test(u)) return 'signup';
  if (/book|booking|service-page|calendar|pay\.anivea\.com/.test(u)) return 'book';
  return 'open';
}

// splitLinks(text, lang) → { text, buttons:[{caption,url}], rest:[url] }
// rest — ссылки сверх трёх кнопок (остаются в тексте; на практике не бывает)
function splitLinks(text, lang = 'he') {
  const src = String(text || '');
  const l = CAPTIONS.open[lang] ? lang : 'he';
  const found = [];
  for (const m of src.matchAll(URL_RE)) {
    const url = m[0].replace(TRAIL_RE, '');
    if (/^https:\/\//i.test(url) && !found.includes(url)) found.push(url);
  }
  if (!found.length) return { text: src, buttons: [], rest: [] };
  const take = found.slice(0, 3);
  const used = new Set();
  const buttons = take.map((url) => {
    let caption = CAPTIONS[kindOf(url, src)][l];
    if (used.has(caption)) caption = `${CAPTIONS.open[l]} ${used.size + 1}`.slice(0, 20);
    used.add(caption);
    return { caption, url };
  });
  let out = src;
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // вместе со ссылкой убираем разделитель перед ней («здесь: URL», «карта — URL»)
  for (const url of take) out = out.replace(new RegExp(`[ \\t]*[:\\-–—→]?[ \\t]*${esc(url)}`, 'g'), '');
  out = out
    .split('\n')
    .map((s) => s.replace(/[ \t]+$/g, '').replace(/[ \t]{2,}/g, ' '))
    .filter((s) => !/^[\s.,;:\-–—→·•|]+$/.test(s) || s === '')
    .join('\n')
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .replace(/([.,;:!?])[.,;:]+/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text: buttonWording(out) || '👇', buttons, rest: found.slice(3) };
}

module.exports = { splitLinks, kindOf, buttonWording, CAPTIONS, URL_RE };
