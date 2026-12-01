// Шаблоны WhatsApp (Meta). Тексты должны совпадать с теми, что поданы в Telnyx/Meta, — здесь они
// нужны для журнала, админки, README и тестов. Источник текстов: «02 — сообщения, шаблоны, план.md».
const { dayDate, shortDate, timeHM } = require('./time');

// Ссылка «оставить отзыв» Google (та же, что в карточках галереи ava-gallery/config/cards.json)
const GOOGLE_REVIEW_URL = 'https://search.google.com/local/writereview?placeid=ChIJ0bNBmcNNHRURtk2g-jjsp3o';

const TEXTS = {
  ava_session_reminder: {
    he: 'היי {{1}}, מחכים לכם מחר, {{2}} בשעה {{3}}, בסטודיו AVA לצילום עצמי 📸\nמתחם התחנה, מאחורי חנות Soho. הצוות יקבל אתכם ויסביר הכל.\nמאחרים? כתבו לנו כאן.',
    en: "Hi {{1}}, we're looking forward to seeing you tomorrow, {{2}} at {{3}}, at AVA self-photo studio 📸\nHaTachana compound, behind the Soho store. Our team will meet you and show you everything.\nRunning late? Just reply here.",
    ru: 'Здравствуйте, {{1}}! Ждём вас завтра, {{2}} в {{3}}, в студии самостоятельной фотосъёмки AVA 📸\nМитхам ха-Тахана, за магазином Soho. Администратор встретит и всё покажет.\nЗадерживаетесь? Напишите нам сюда.',
  },
  // Подтверждение брони (решение Влада 28.11, тексты утверждены 30.11): ВСЕГДА этот шаблон — строка о переносе + кнопка,
  // сколько бы ни оставалось до сессии (30.11 12:50). После порога 24 ч страница /b/ сама скажет «онлайн-перенос недоступен».
  // Второй шаблон «_soon» убран 30.11 — в Meta не подаётся.
  ava_booking_confirmed: {
    he: 'היי {{1}}, ההזמנה שלכם אושרה! מחכים לכם {{2}} בשעה {{3}} בסטודיו AVA לצילום עצמי 📸\nמתחם התחנה, מאחורי חנות Soho.\nאפשר להעביר את הסשן למועד אחר ללא עלות עד 24 שעות לפני תחילתו — בכפתור למטה.',
    en: 'Hi {{1}}, your booking is confirmed! We look forward to seeing you on {{2}} at {{3}} at AVA self-photo studio 📸\nHaTachana compound, behind the Soho store.\nYou can move your session to another time free of charge up to 24 hours before it starts — just use the button below.',
    ru: 'Здравствуйте, {{1}}! Ваша запись подтверждена. Ждём вас {{2}} в {{3}} в студии самостоятельной фотосъёмки AVA 📸\nМитхам ха-Тахана, за магазином Soho.\nПеренести съёмку на другое время можно бесплатно не позднее чем за 24 часа до начала — кнопкой ниже.',
  },
  // ЧЕРНОВИК 28.11.2026 — нужен «да» Влада на тексты до подачи в Meta
  ava_gift_card: {
    he: 'היי {{1}}, תודה על הרכישה! 🎁\nשובר המתנה שלכם לסטודיו AVA מוכן: {{2}}.\nפתחו אותו בכפתור למטה, שמרו את התמונה והעבירו למי שאתם מעניקים — בוואטסאפ, מודפס, איך שנוח.',
    en: 'Hi {{1}}, thank you for your purchase! 🎁\nYour AVA gift card is ready: {{2}}.\nOpen it with the button below, save the image and pass it on however you like — WhatsApp, printed, in an envelope.',
    ru: 'Здравствуйте, {{1}}! Спасибо за покупку 🎁\nВаш подарочный сертификат AVA готов: {{2}}.\nОткройте его кнопкой ниже, сохраните картинку и передайте тому, кому дарите — в WhatsApp, на бумаге, как удобно.',
  },
  // ЧЕРНОВИКИ 1.12.2026 (ветка claude/wa-kinds-1212) — нужен «да» Влада на тексты до подачи в Meta.
  // Фото готовы: {{1}} имя · {{2}} дата съёмки · {{3}} до какого дня доступна галерея. Кнопка gallery.anivea.com/g/{{1}}
  ava_photos_ready: {
    he: 'היי {{1}}, התמונות מהצילום שלכם ב-{{2}} בסטודיו AVA מוכנות 📸\nבגלריה האישית אפשר לסמן ♡ את האהובות ולהוריד אותן באיכות מלאה.\nהגלריה זמינה עד {{3}}, כדאי להוריד את התמונות עד אז.',
    en: 'Hi {{1}}, your photos from your AVA session on {{2}} are ready 📸\nIn your personal gallery you can tap ♡ on your favourites and download them in full quality.\nThe gallery is available until {{3}}, so please download your photos by then.',
    ru: 'Здравствуйте, {{1}}! Фото с вашей съёмки в AVA {{2}} готовы 📸\nВ личной галерее можно отметить ♡ любимые кадры и скачать их в полном качестве.\nГалерея доступна до {{3}}, успейте скачать фото.',
  },
  // Галерея скоро закроется (за 2 дня): {{1}} имя · {{2}} до какого дня. Та же кнопка
  ava_photos_expiring: {
    he: 'היי {{1}}, תזכורת קטנה: הגלריה שלכם מסטודיו AVA זמינה עד {{2}}.\nאחרי זה היא תיסגר, אז כדאי להוריד עכשיו את התמונות שאהבתם.',
    en: 'Hi {{1}}, a quick reminder: your AVA gallery is available until {{2}}.\nAfter that it closes, so please download the photos you love now.',
    ru: 'Здравствуйте, {{1}}! Напоминаем: ваша галерея AVA доступна до {{2}}.\nПосле этого она закроется, поэтому скачайте понравившиеся фото сейчас.',
  },
  // Как прошло + отзыв в Google: {{1}} имя · {{2}} дата съёмки. MARKETING (просьба о публичном отзыве; за отзыв — коины)
  ava_session_feedback: {
    he: 'היי {{1}}, תודה שבאתם להצטלם ב-{{2}} בסטודיו AVA 🤍\nנשמח לשמוע איך היה, אפשר פשוט לענות להודעה הזו.\nואם נהניתם, ביקורת קצרה בגוגל תעזור לאחרים למצוא אותנו.',
    en: 'Hi {{1}}, thank you for coming to AVA on {{2}} 🤍\nWe\'d love to hear how it went, just reply to this message.\nAnd if you enjoyed it, a short Google review helps others find us.',
    ru: 'Здравствуйте, {{1}}! Спасибо, что пришли на съёмку в AVA {{2}} 🤍\nНам важно, как всё прошло, просто ответьте на это сообщение.\nА если понравилось, короткий отзыв в Google поможет другим нас найти.',
  },
  // Оплата в терминале: {{1}} имя · {{2}} сумма · {{3}} что оплачено. Кнопка pay.anivea.com/r/{{1}} (чек Hyp)
  ava_payment_receipt: {
    he: 'היי {{1}}, התשלום בסך {{2}} התקבל, תודה!\nעבור: {{3}}.\nהקבלה נשלחה גם למייל, ואפשר לפתוח אותה בכפתור למטה.',
    en: 'Hi {{1}}, we\'ve received your payment of {{2}}, thank you!\nFor: {{3}}.\nYour receipt has also been emailed to you, and you can open it with the button below.',
    ru: 'Здравствуйте, {{1}}! Оплата {{2}} получена, спасибо!\nЗа: {{3}}.\nЧек также отправлен на email, открыть его можно кнопкой ниже.',
  },
};

const FOOTERS = {
  ava_session_reminder: { he: 'AVA · צילום עצמי', en: 'AVA · self-photo studio', ru: 'AVA · студия селф-фото' },
  ava_gift_card: { he: 'AVA · צילום עצמי', en: 'AVA · self-photo studio', ru: 'AVA · студия селф-фото' },
  ava_booking_confirmed: { he: 'AVA · צילום עצמי', en: 'AVA · self-photo studio', ru: 'AVA · студия селф-фото' },
  ava_photos_ready: { he: 'AVA · צילום עצמי', en: 'AVA · self-photo studio', ru: 'AVA · студия селф-фото' },
  ava_photos_expiring: { he: 'AVA · צילום עצמי', en: 'AVA · self-photo studio', ru: 'AVA · студия селф-фото' },
  ava_payment_receipt: { he: 'AVA · צילום עצמי', en: 'AVA · self-photo studio', ru: 'AVA · студия селф-фото' },
  // маркетинговый шаблон — с отказом в подвале (слова совпадают со стоп-листом сервиса)
  ava_session_feedback: { he: 'AVA · להסרה השיבו הסר', en: 'AVA · Reply STOP to opt out', ru: 'AVA · Отписаться: ответьте стоп' },
};

const BUTTONS = {
  // статическая ссылка, своя на каждом языке (адрес вписывает Влад при подаче шаблона)
  ava_session_reminder: { he: 'איך מגיעים', en: 'How to get here', ru: 'Как нас найти', url: '[ссылка: Google Maps или памятка PDF своего языка]' },
  // динамический конец — код ссылки; сервер /b/<код> в момент нажатия ведёт на страницу переноса Wix
  ava_booking_confirmed: { he: 'בחירת מועד חדש', en: 'Choose a new time', ru: 'Выбрать новое время', url: 'https://[домен сервиса]/b/{{1}}' },
  ava_gift_card: { he: 'לפתיחת השובר', en: 'Open the gift card', ru: 'Открыть сертификат', url: 'https://pay.anivea.com/gift/{{1}}' },
  ava_photos_ready: { he: 'לגלריה', en: 'Open my gallery', ru: 'Открыть галерею', url: 'https://gallery.anivea.com/g/{{1}}' },
  ava_photos_expiring: { he: 'לגלריה', en: 'Open my gallery', ru: 'Открыть галерею', url: 'https://gallery.anivea.com/g/{{1}}' },
  // статическая ссылка, одна на все языки — в коде кнопка без параметра
  ava_session_feedback: { he: 'לכתיבת ביקורת', en: 'Leave a review', ru: 'Оставить отзыв', url: GOOGLE_REVIEW_URL },
  // динамический конец — токен чека заказа; терминал при нажатии подписывает ссылку Hyp PrintHesh и делает 302
  ava_payment_receipt: { he: 'לצפייה בקבלה', en: 'View receipt', ru: 'Открыть чек', url: 'https://pay.anivea.com/r/{{1}}' },
};

// Meta: в параметре нельзя переводы строк, табы и больше 4 пробелов подряд
function clean(s, max = 60) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
}
const firstName = (s) => clean(String(s || '').trim().split(/\s+/)[0], 40);

const isDate = (v) => v != null && v !== '' && !Number.isNaN(Date.parse(v));
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
function needName(vars) {
  const name = firstName(vars.name);
  if (!name) throw new Error('нет имени (vars.name)');
  return name;
}
// «₪360» / «₪360.5» — сумма из числа или строки с числом
function money(v) {
  const n = Number(String(v == null ? '' : v).replace(/[₪,\s]/g, ''));
  if (!Number.isFinite(n) || n <= 0 || n > 100000) throw new Error('неверная сумма (vars.amount)');
  return `₪${Number.isInteger(n) ? n : n.toFixed(2).replace(/0$/, '')}`;
}

/**
 * Виды сообщений.
 *   template — имя шаблона у Meta; category — UTILITY/MARKETING (маркетинг не шлём в шаббат);
 *   api — можно ли вызвать через POST /wa/send; build(vars, lang, tz) → { params, button, template? } или ошибка
 *   instant — отправлять сразу, без тихих часов (подтверждение брони); Йом Кипур по-прежнему блокирует.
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
    instant: true, // 30.11.2026: сразу в момент брони/оплаты, ночью тоже (ответ на действие клиента)
    build(vars, lang, tz) {
      const name = firstName(vars.name);
      if (!name) throw new Error('нет имени');
      if (!vars.start || Number.isNaN(Date.parse(vars.start))) throw new Error('нет времени сессии');
      const params = [name, dayDate(vars.start, lang, tz), timeHM(vars.start, tz)];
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
  // ---- галереи (ava-gallery → POST /wa/send) ----
  gallery_ready: {
    template: 'ava_photos_ready',
    category: 'UTILITY',
    api: true,
    build(vars, lang, tz) {
      const name = needName(vars);
      if (!isDate(vars.shootDate)) throw new Error('нет даты съёмки (vars.shootDate)');
      if (!isDate(vars.until)) throw new Error('нет срока галереи (vars.until)');
      if (!TOKEN_RE.test(String(vars.token || ''))) throw new Error('неверный токен галереи (vars.token)');
      return {
        params: [name, shortDate(vars.shootDate, lang, tz), dayDate(vars.until, lang, tz)],
        button: vars.token,
        meta: { until: new Date(vars.until).toISOString() }, // после срока — не шлём
      };
    },
  },
  gallery_expiring: {
    template: 'ava_photos_expiring',
    category: 'UTILITY',
    api: true,
    build(vars, lang, tz) {
      const name = needName(vars);
      if (!isDate(vars.until)) throw new Error('нет срока галереи (vars.until)');
      if (!TOKEN_RE.test(String(vars.token || ''))) throw new Error('неверный токен галереи (vars.token)');
      return { params: [name, dayDate(vars.until, lang, tz)], button: vars.token, meta: { until: new Date(vars.until).toISOString() } };
    },
  },
  // ---- как прошло + отзыв в Google. Планирует сам сервис (ночная сверка), через /wa/send — нельзя ----
  // MARKETING: просьба о публичном отзыве в Google + коины за отзыв → Meta отнесёт к marketing; уходит только
  // при согласии телефона (Wix SUBSCRIBED), не в шаббат, не чаще раза в WA_REVIEW_COOLDOWN_DAYS на номер.
  review_request: {
    template: 'ava_session_feedback',
    category: 'MARKETING',
    api: false,
    build(vars, lang, tz) {
      const name = needName(vars);
      if (!isDate(vars.start)) throw new Error('нет времени сессии');
      return { params: [name, shortDate(vars.start, lang, tz)], button: null };
    },
  },
  // ---- оплата в терминале (ava-payment-system → POST /wa/send) ----
  payment_receipt: {
    template: 'ava_payment_receipt',
    category: 'UTILITY',
    api: true,
    build(vars) {
      const name = needName(vars);
      const amount = money(vars.amount);
      const what = clean(vars.what, 60);
      if (!what) throw new Error('нет описания оплаты (vars.what)');
      if (!TOKEN_RE.test(String(vars.receiptPath || ''))) throw new Error('неверный токен чека (vars.receiptPath)');
      return { params: [name, amount, what], button: vars.receiptPath };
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

module.exports = { KINDS, TEXTS, FOOTERS, BUTTONS, GOOGLE_REVIEW_URL, render, pickLang, langFromName, clean, firstName, money };
