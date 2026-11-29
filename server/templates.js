// Шаблоны WhatsApp (Meta). Тексты должны совпадать с теми, что поданы в Telnyx/Meta, — здесь они
// нужны для журнала, админки, README и тестов. Источник текстов: «02 — сообщения, шаблоны, план.md».
const { dayDate, timeHM } = require('./time');

const TEXTS = {
  ava_session_reminder: {
    he: 'היי {{1}}, מחכים לכם מחר, {{2}} בשעה {{3}}, בסטודיו AVA לצילום עצמי 📸\nמתחם התחנה, מאחורי חנות Soho. הצוות יקבל אתכם ויסביר הכל.\nמאחרים? כתבו לנו כאן.',
    en: "Hi {{1}}, we're looking forward to seeing you tomorrow, {{2}} at {{3}}, at AVA self-photo studio 📸\nHaTachana compound, behind the Soho store. Our team will meet you and show you everything.\nRunning late? Just reply here.",
    ru: 'Здравствуйте, {{1}}! Ждём вас завтра, {{2}} в {{3}}, в студии самостоятельной фотосъёмки AVA 📸\nМитхам ха-Тахана, за магазином Soho. Администратор встретит и всё покажет.\nЗадерживаетесь? Напишите нам сюда.',
  },
  // ЧЕРНОВИК 29.11.2026 — подтверждение брони (решение Влада 28.11): до сессии ≥ 25 ч, строка о переносе + кнопка
  ava_booking_confirmed: {
    he: 'היי {{1}}, ההזמנה שלכם אושרה! מחכים לכם {{2}} בשעה {{3}} בסטודיו AVA לצילום עצמי 📸\nמתחם התחנה, מאחורי חנות Soho.\nאפשר להעביר את הסשן למועד אחר ללא עלות עד 24 שעות לפני תחילתו — בכפתור למטה.',
    en: 'Hi {{1}}, your booking is confirmed! We look forward to seeing you on {{2}} at {{3}} at AVA self-photo studio 📸\nHaTachana compound, behind the Soho store.\nYou can move your session to another time free of charge up to 24 hours before it starts — just use the button below.',
    ru: 'Здравствуйте, {{1}}! Ваша запись подтверждена. Ждём вас {{2}} в {{3}} в студии самостоятельной фотосъёмки AVA 📸\nМитхам ха-Тахана, за магазином Soho.\nПеренести съёмку на другое время можно бесплатно не позднее чем за 24 часа до начала — кнопкой ниже.',
  },
  // ЧЕРНОВИК 29.11.2026 — подтверждение, когда до сессии < 25 ч: бесплатный перенос уже (почти) недоступен — без строки о переносе
  ava_booking_confirmed_soon: {
    he: 'היי {{1}}, ההזמנה שלכם אושרה! מחכים לכם {{2}} בשעה {{3}} בסטודיו AVA לצילום עצמי 📸\nמתחם התחנה, מאחורי חנות Soho. הצוות יקבל אתכם ויסביר הכל.\nשאלות או שינויים? כתבו לנו כאן.',
    en: "Hi {{1}}, your booking is confirmed! We look forward to seeing you on {{2}} at {{3}} at AVA self-photo studio 📸\nHaTachana compound, behind the Soho store. Our team will meet you and show you everything.\nQuestions or changes? Just reply here.",
    ru: 'Здравствуйте, {{1}}! Ваша запись подтверждена. Ждём вас {{2}} в {{3}} в студии самостоятельной фотосъёмки AVA 📸\nМитхам ха-Тахана, за магазином Soho. Администратор встретит и всё покажет.\nВопросы или изменения? Напишите нам сюда.',
  },
  // ЧЕРНОВИК 28.11.2026 — нужен «да» Влада на тексты до подачи в Meta
  ava_gift_card: {
    he: 'היי {{1}}, תודה על הרכישה! 🎁\nשובר המתנה שלכם לסטודיו AVA מוכן: {{2}}.\nפתחו אותו בכפתור למטה, שמרו את התמונה והעבירו למי שאתם מעניקים — בוואטסאפ, מודפס, איך שנוח.',
    en: 'Hi {{1}}, thank you for your purchase! 🎁\nYour AVA gift card is ready: {{2}}.\nOpen it with the button below, save the image and pass it on however you like — WhatsApp, printed, in an envelope.',
    ru: 'Здравствуйте, {{1}}! Спасибо за покупку 🎁\nВаш подарочный сертификат AVA готов: {{2}}.\nОткройте его кнопкой ниже, сохраните картинку и передайте тому, кому дарите — в WhatsApp, на бумаге, как удобно.',
  },
};

const FOOTERS = {
  ava_session_reminder: { he: 'AVA · צילום עצמי', en: 'AVA · self-photo studio', ru: 'AVA · студия селф-фото' },
  ava_gift_card: { he: 'AVA · צילום עצמי', en: 'AVA · self-photo studio', ru: 'AVA · студия селф-фото' },
  ava_booking_confirmed: { he: 'AVA · צילום עצמי', en: 'AVA · self-photo studio', ru: 'AVA · студия селф-фото' },
  ava_booking_confirmed_soon: { he: 'AVA · צילום עצמי', en: 'AVA · self-photo studio', ru: 'AVA · студия селф-фото' },
};

const BUTTONS = {
  // статическая ссылка, своя на каждом языке (адрес вписывает Влад при подаче шаблона)
  ava_session_reminder: { he: 'איך מגיעים', en: 'How to get here', ru: 'Как нас найти', url: '[ссылка: Google Maps или памятка PDF своего языка]' },
  // динамический конец — код ссылки; сервер /b/<код> в момент нажатия ведёт на страницу переноса Wix
  ava_booking_confirmed: { he: 'בחירת מועד חדש', en: 'Choose a new time', ru: 'Выбрать новое время', url: 'https://[домен сервиса]/b/{{1}}' },
  // та же статическая кнопка, что у напоминания
  ava_booking_confirmed_soon: { he: 'איך מגיעים', en: 'How to get here', ru: 'Как нас найти', url: '[ссылка: Google Maps или памятка PDF своего языка]' },
  ava_gift_card: { he: 'לפתיחת השובר', en: 'Open the gift card', ru: 'Открыть сертификат', url: 'https://pay.anivea.com/gift/{{1}}' },
};

// Meta: в параметре нельзя переводы строк, табы и больше 4 пробелов подряд
function clean(s, max = 60) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
}
const firstName = (s) => clean(String(s || '').trim().split(/\s+/)[0], 40);

/**
 * Виды сообщений.
 *   template — имя шаблона у Meta; category — UTILITY/MARKETING (маркетинг не шлём в шаббат);
 *   api — можно ли вызвать через POST /wa/send; build(vars, lang, tz) → { params, button, template? } или ошибка
 *   (template в ответе build — если у вида два шаблона, как у confirm).
 */
const KINDS = {
  reminder: {
    template: 'ava_session_reminder',
    category: 'UTILITY',
    api: false, // только через /wa/wix и ночную сверку — сервер сам читает бронь
    build(vars, lang, tz) {
      const name = firstName(vars.name);
      if (!name) throw new Error('нет имени');
      if (!vars.start || Number.isNaN(Date.parse(vars.start))) throw new Error('нет времени сессии');
      return { params: [name, dayDate(vars.start, lang, tz), timeHM(vars.start, tz)], button: null };
    },
  },
  confirm: {
    template: 'ava_booking_confirmed',
    category: 'UTILITY',
    api: false, // только через /wa/wix — сервер сам читает бронь
    build(vars, lang, tz) {
      const name = firstName(vars.name);
      if (!name) throw new Error('нет имени');
      if (!vars.start || Number.isNaN(Date.parse(vars.start))) throw new Error('нет времени сессии');
      const params = [name, dayDate(vars.start, lang, tz), timeHM(vars.start, tz)];
      if (vars.variant === 'soon') return { params, button: null, template: 'ava_booking_confirmed_soon' };
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(vars.code || ''))) throw new Error('нет кода ссылки переноса');
      return { params, button: vars.code, template: 'ava_booking_confirmed' };
    },
  },
  gift: {
    template: 'ava_gift_card',
    category: 'UTILITY',
    api: true,
    build(vars) {
      const name = firstName(vars.name);
      if (!name) throw new Error('нет имени покупателя (vars.name)');
      const what = clean(vars.what, 60);
      if (!what) throw new Error('нет описания сертификата (vars.what)');
      const p = String(vars.cardPath || '');
      // id карты Wix или order/<viewToken> — то, что идёт после pay.anivea.com/gift/
      if (!/^[A-Za-z0-9_-]{1,64}(\/[A-Za-z0-9_-]{1,64})?$/.test(p)) throw new Error('неверный vars.cardPath');
      return { params: [name, what], button: p };
    },
  },
};

function render(template, lang, params) {
  const t = (TEXTS[template] || {})[lang] || '';
  return t.replace(/\{\{(\d+)\}\}/g, (_, n) => (params[Number(n) - 1] != null ? params[Number(n) - 1] : `{{${n}}}`));
}

function pickLang(...cands) {
  for (const c of cands) {
    const l = String(c || '').toLowerCase().slice(0, 2);
    const v = { he: 'he', iw: 'he', ru: 'ru', en: 'en' }[l];
    if (v) return v;
  }
  return null;
}

function langFromName(name) {
  if (/\p{Script=Hebrew}/u.test(name || '')) return 'he';
  if (/\p{Script=Cyrillic}/u.test(name || '')) return 'ru';
  return null;
}

module.exports = { KINDS, TEXTS, FOOTERS, BUTTONS, render, pickLang, langFromName, clean, firstName };
