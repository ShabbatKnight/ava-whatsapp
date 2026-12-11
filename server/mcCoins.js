// Бонусы Instagram через ManyChat (решения Влада 2.12.2026; раунд 8 — воронка B упрощена):
//  • новый подписчик → приветствие B1 (POST /mc/follow) со ссылкой регистрации с кодом IG25 (MC_FOLLOW_PROMO).
//    Почту не спрашиваем, коины за подписку бот не начисляет (их даёт код при регистрации), B2/B3 нет.
//  • отметка в сторис (POST /mc/story):
//      – гость Spot (скан за 7 дней) — коины начисляет ava-spot-server по почте гостя: POST ${SPOT_URL}/api/spot/mc-story;
//      – остальные — email известен → 5 коинов (раз в 30 дней), нет — спросить email; email в Direct (/mc/inbound) →
//        контакт Wix + счёт Loyalty + earn-points, ответ сразу (без ИИ). Каждое начисление и отказ — Владу в Telegram (EN).
// Без MC_COINS=on ничего не начисляется (только уведомление «начислить вручную»).
const { guidFrom } = require('./loyalty');
const { esc } = require('./notify');
const { buttonWording } = require('./mcLinks');

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/i;
const extractEmail = (text) => { const m = String(text || '').match(EMAIL_RE); return m ? m[0].toLowerCase() : null; };

// язык по буквам: иврит → he, кириллица → ru; иначе null (для текста клиента — латиница → en)
function scriptLang(s) {
  if (/\p{Script=Hebrew}/u.test(s || '')) return 'he';
  if (/\p{Script=Cyrillic}/u.test(s || '')) return 'ru';
  return null;
}
function textLang(text) {
  const rest = String(text || '').replace(EMAIL_RE, ' ');
  return scriptLang(rest) || ((rest.match(/[A-Za-z]/g) || []).length >= 2 ? 'en' : null);
}
// осмысленный текст кроме email (чтобы решить, нужен ли ещё ответ ИИ)
const residual = (text) => String(text || '').replace(EMAIL_RE, ' ').replace(/[^\p{L}\p{N}?]+/gu, ' ').trim();

// ---------- тексты ----------
// Приветствие B1 (спецификация, раунд 8, дословно): ссылка регистрации с кодом IG25.
// Язык не определился → иврит + строка на английском.
const WELCOME = {
  he: (link) => `היי! תודה על המעקב אחרי AVA 🤍 נרשמים באתר דרך הקישור ומקבלים 25 AVA Coins לסשן הצילום הראשון 👇\n${link}`,
  en: (link) => `Hi! Thanks for following AVA 🤍 Sign up on our website through this link and get 25 AVA Coins toward your first photo session 👇\n${link}`,
  ru: (link) => `Привет! Спасибо, что подписались на AVA 🤍 Зарегистрируйтесь на сайте по ссылке и получите 25 AVA Coins на первую фотосессию 👇\n${link}`,
};
const WELCOME_OTHER_LINE = 'Prefer English or Russian? Just reply in your language 🙂';

const T = {
  later: {
    he: () => 'תודה! קיבלנו את המייל, המתנה תתווסף בקרוב.\nAVA',
    en: () => "Thank you! We've got your email — the gift will be added shortly.\nAVA",
    ru: () => 'Спасибо! Почту получили — подарок добавим в ближайшее время.\nAVA',
  },
  storyThanks: {
    he: () => 'תודה שתייגתם את AVA בסטורי! 🤍\nAVA',
    en: () => 'Thank you for mentioning AVA in your story! 🤍\nAVA',
    ru: () => 'Спасибо, что отметили AVA в сторис! 🤍\nAVA',
  },
  storyAwarded: {
    he: (n) => `תודה שתייגתם את AVA בסטורי! הוספנו לכם ${n} AVA Coins 🤍\nAVA`,
    en: (n) => `Thank you for mentioning AVA in your story! We've added ${n} AVA Coins 🤍\nAVA`,
    ru: (n) => `Спасибо, что отметили AVA в сторис! Начислили вам ${n} AVA Coins 🤍\nAVA`,
  },
  storyAsk: {
    he: (n) => `תודה שתייגתם את AVA בסטורי! נשמח לתת לכם ${n} AVA Coins על כך. לאיזו כתובת מייל להוסיף אותם?`,
    en: (n) => `Thank you for mentioning AVA in your story! We'd love to give you ${n} AVA Coins for it. Which email address should we add them to?`,
    ru: (n) => `Спасибо, что отметили AVA в сторис! Хотим подарить вам ${n} AVA Coins. На какую почту их добавить?`,
  },
};

// 0.10.0: версии текстов для A/B (server/funnel.js, FUNNEL_VARIANTS). v1 — текущие тексты дословно.
// Новая версия: добавить ключ (v2…) с теми же языками и сигнатурами, затем дать ей вес в FUNNEL_VARIANTS.
// 0.12.0 — m1: бонусные минуты (решение Влада 7.12.2026, A/B с v1). Ссылка — личная /s/<код> терминала, 24 часа (решение Влада 7.12):
// платят за 15/30/45 минут, снимают 20/40/60; запись по абонементу — 3 месяца.
const WELCOME_MINUTES = {
  he: (link) => `היי! תודה על המעקב אחרי AVA 🤍 מתנה לעוקבים חדשים: משלמים על סשן כרגיל ומצלמים שליש יותר זמן — 20 דקות במקום 15, 40 במקום 30, 60 במקום 45.\n\nההצעה בתוקף 24 שעות: משלמים עכשיו ובוחרים תאריך מתי שנוח — תוך 3 חודשים 👇\n${link}`,
  en: (link) => `Hi! Thanks for following AVA 🤍 A gift for new followers: pay for a session as usual and get a third more time — 20 minutes instead of 15, 40 instead of 30, 60 instead of 45.\n\nThe offer is valid for 24 hours: pay now and pick a date whenever it suits you, within 3 months 👇\n${link}`,
  ru: (link) => `Привет! Спасибо, что подписались на AVA 🤍 Подарок новым подписчикам: платите за сессию как обычно, а снимаете на треть дольше — 20 минут вместо 15, 40 вместо 30, 60 вместо 45.\n\nПредложение действует 24 часа: оплатите сейчас, а дату выберете, когда удобно, — в течение 3 месяцев 👇\n${link}`,
};
// m2 — минуты + коины (идея Влада 7.12.2026): то же предложение минут, а ниже — регистрация с IG25:
// 25 коинов можно потратить на эту же сессию (на странице оплаты бонуса есть галочка «оплатить коинами»).
// Вторая ссылка — регистрация (followLink с utm_campaign=follow-m2); первая — личная ссылка минут.
const WELCOME_COMBO = {
  he: (link, signup) => `${WELCOME_MINUTES.he(link)}\n\nואם תירשמו גם באתר — תקבלו 25 AVA Coins ותוכלו לשלם בהם על חלק מהסשן הזה 👇\n${signup}`,
  en: (link, signup) => `${WELCOME_MINUTES.en(link)}\n\nAnd if you also sign up on our website, you'll get 25 AVA Coins to pay for part of this session 👇\n${signup}`,
  ru: (link, signup) => `${WELCOME_MINUTES.ru(link)}\n\nА если ещё и зарегистрируетесь на сайте — получите 25 AVA Coins и сможете оплатить ими часть этой сессии 👇\n${signup}`,
};
const WELCOME_VERSIONS = { v1: WELCOME, m1: WELCOME_MINUTES, m2: WELCOME_COMBO };
// 0.13.0 — ссылки в приветствии кнопками (просьба Влада 11.12.2026: длинные ссылки в Direct выглядят плохо).
// Подписи — ≤ 20 знаков (лимит Meta/ManyChat). btn1 — первая ссылка версии (IG25 у v1, личные минуты у m1/m2), btn2 — регистрация у m2.
const WELCOME_BUTTONS = {
  v1: { he: ['לקבלת 25 AVA Coins'], en: ['Get 25 AVA Coins'], ru: ['Получить 25 коинов'] },
  m1: { he: ['לבחירת סשן'], en: ['Choose my session'], ru: ['Выбрать сессию'] },
  m2: { he: ['לבחירת סשן', 'הרשמה + 25 Coins'], en: ['Choose my session', 'Sign up: +25 coins'], ru: ['Выбрать сессию', 'Регистрация +25'] },
};
// текст без ссылок (для сообщения с кнопками): шаблон с пустыми ссылками, лишние пустые строки убираем
const stripLinks = (t) => t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
// версии приветствия, где ссылка — личные бонусные минуты из терминала (а не регистрация с IG25)
const MINUTES_VERSIONS = new Set(['m1', 'm2']);
// версии, где вместе с минутами предлагается и регистрация с IG25 (в отчёте считаются и регистрации)
const COMBO_VERSIONS = new Set(['m2']);
const STORY_VERSIONS = { v1: { thanks: T.storyThanks, awarded: T.storyAwarded, ask: T.storyAsk } };
const storyTexts = (ver) => STORY_VERSIONS[ver] || STORY_VERSIONS.v1;

const DAY = 24 * 3600e3;
const DESCR = { story: 'Instagram story mention' };
const LANG_BY_PROFILE = { he: 'he', iw: 'he', ru: 'ru', en: 'en' };

// spotStory(mcId) → { ok, awarded, amount, lang, name, reason } (ava-spot-server) или бросает ошибку; isSpotGuest(key) → bool
function createMcCoins({ cfg, q, now, log, notifier, loyalty, sendMc, mcId, spotStory = null, isSpotGuest = () => false, funnel = null, payLinks = null }) {
  const C = cfg.MC.coins;
  const iso = (t = now()) => new Date(t).toISOString();
  const on = () => C.mode === 'on';
  const langPath = (l) => (l === 'en' ? '' : `/${l}`);
  const signupLink = (l) => `${cfg.SITE_URL}${langPath(l)}${C.signupPath}`;
  // B1: регистрация с кодом IG25 и меткой источника (атрибуция — по utm и коду в PromoRedemptions)
  const followLink = (l, campaign = 'follow-b1') => `${signupLink(l)}?promo=${encodeURIComponent(C.followPromo)}&utm_source=instagram&utm_medium=instagram&utm_campaign=${campaign}`;

  const kvJson = (k) => { try { return JSON.parse((q.kvGet.get(k) || {}).v || 'null'); } catch { return null; } };
  const getPending = (key) => {
    const p = kvJson(`mcpend:${key}`) || {};
    if (p.story && now() - Date.parse(p.story) > C.pendingDays * DAY) delete p.story;
    delete p.follow; // ожидание почты за подписку больше не используется (раунд 8)
    return p;
  };
  const setPending = (key, p) => q.kvSet.run(`mcpend:${key}`, JSON.stringify(p));
  const knownEmail = (key) => (q.kvGet.get(`mcemail:${key}`) || {}).v || null;

  async function tg(html) {
    if (!notifier || !notifier.send) return;
    try { await notifier.send(html); } catch (e) { log('warn', `Telegram: ${e.message}`); }
  }
  const who = (meta, key) => `${meta.igUsername ? `<b>@${esc(meta.igUsername)}</b>` : esc([meta.firstName, meta.lastName].filter(Boolean).join(' ') || 'no name')} · <code>${esc(key)}</code>`;

  // ---------- приветствие нового подписчика (B1) ----------
  // Язык — только по буквам имени и ника (решение Влада): иврит → he, кириллица → ru, иначе иврит + строка на английском.
  // version — версия текста (funnel), link — ссылка вместо followLink (трекинг /go/<token> при FUNNEL_REDIRECT=on)
  function welcome(meta, { version = 'v1', link = null } = {}) {
    const lang = scriptLang(`${meta.firstName || ''} ${meta.lastName || ''} ${meta.igUsername || ''}`);
    const l = lang || 'he';
    const W = WELCOME_VERSIONS[version] || WELCOME;
    const v = WELCOME_VERSIONS[version] ? version : 'v1';
    const urls = [link || followLink(l), followLink(l, `follow-${v}`)];
    const base = W[l](urls[0], urls[1]);
    const tail = lang ? '' : `\n\n${WELCOME_OTHER_LINE}`;
    const body = `${buttonWording(stripLinks(W[l]('', '')))}${tail}`;
    const caps = WELCOME_BUTTONS[v][l];
    const buttons = caps.map((caption, i) => ({ caption, url: urls[i] }));
    return { lang: l, detected: Boolean(lang), version: v, text: `${base}${tail}`, body, buttons };
  }

  // ответ /mc/follow: welcome — старый формат (текст со ссылками, для действующей автоматизации); body + btn/url — для сообщения с кнопками
  function followReply(w) {
    const [b1 = {}, b2 = {}] = w.buttons || [];
    return { welcome: w.text, lang: w.lang, skip: false, body: w.body, btn1: b1.caption || '', url1: b1.url || '', btn2: b2.caption || '', url2: b2.url || '' };
  }

  function onFollow(key, meta) {
    // уже получал приветствие (или бонус за подписку до раунда 8) — повторная подписка, не шлём
    const done = q.coinsFollowByKey.get(key);
    const greeted = Boolean(q.msgHasSource.get(key, 'mc_welcome')) || Boolean((q.kvGet.get(`mcwelcome_suppressed:${key}`) || {}).v);
    if (done || greeted) { log('info', `ManyChat follow: ${done ? 'бонус за подписку уже был' : 'приветствие уже отправлялось'} — не шлём`, { phone: key }); return { welcome: '', skip: true }; }
    // 0.12.0: версия m1 (бонусные минуты) — ссылка из терминала, ответ асинхронный (Promise). Терминал выключен
    // (нет PAY_LINKS_SECRET) или не ответил — контакт получает v1 (IG25), в воронке записывается v1.
    if (funnel && payLinks && payLinks.configured()) {
      let version = null;
      try { version = funnel.pickVersion('welcome', key); } catch (e) { log('error', `воронка (welcome): ${e.message}`, { phone: key }); }
      if (MINUTES_VERSIONS.has(version)) return followMinutes(key, meta, version);
    }
    return followCoins(key, meta);
  }

  async function followMinutes(key, meta, version) {
    const w0 = welcome(meta, { version });
    let link;
    try {
      link = await payLinks.create({ mcKey: key, ig: meta.igUsername || '', lang: w0.lang });
    } catch (e) {
      log('warn', `ManyChat follow: терминал не выдал ссылку минут (${e.message}) — приветствие v1`, { phone: key });
      tg(`⚠️ New follower ${who(meta, key)}: bonus-minutes link failed (${esc(e.message)}) — sent the IG25 welcome instead.`);
      return followCoins(key, meta, 'v1');
    }
    // проверка «уже приветствовали» могла устареть за время запроса (повторный вызов ManyChat)
    if (q.msgHasSource.get(key, 'mc_welcome')) return { welcome: '', skip: true };
    let w = w0;
    try {
      const rec = funnel.record({ script: 'welcome', key, version, lang: w0.lang, target: link.url, meta: { linkCode: link.code } });
      w = welcome(meta, { version, link: rec.link });
    } catch (e) {
      log('error', `воронка (welcome m1): ${e.message}`, { phone: key });
      w = welcome(meta, { version, link: link.url });
    }
    q.msgAdd.run(key, iso(), 'out', 'mc_welcome', w.text);
    q.kvSet.run(`mcminutes:${key}`, JSON.stringify({ code: link.code, url: link.url, at: iso() }));
    log('info', `ManyChat follow: приветствие ${version} (бонусные минуты${COMBO_VERSIONS.has(version) ? ' + IG25' : ''}, ссылка ${link.code}) ${w.detected ? w.lang : 'he+en (язык не определён)'}`, { phone: key });
    return followReply(w);
  }

  function followCoins(key, meta, forceVersion = null) {
    // 0.10.0: версия текста и учёт в воронке; сбой учёта приветствие не ломает (текст как в 0.9.1)
    let w = welcome(meta);
    if (funnel) {
      try {
        let version = forceVersion || funnel.pickVersion('welcome', key);
        if (MINUTES_VERSIONS.has(version)) version = 'v1'; // m1 без терминала — текст v1
        const rec = funnel.record({ script: 'welcome', key, version, lang: w.lang, target: followLink(w.lang) });
        w = welcome(meta, { version, link: rec.link });
      } catch (e) { log('error', `воронка (welcome): ${e.message}`, { phone: key }); }
    }
    q.msgAdd.run(key, iso(), 'out', 'mc_welcome', w.text);
    log('info', `ManyChat follow: приветствие B1 (${C.followPromo}) ${w.detected ? w.lang : 'he+en (язык не определён)'}`, { phone: key });
    return followReply(w);
  }

  // личная ссылка бонусных минут, выданная контакту в приветствии m1 (или null)
  function minutesLink(key) { const v = kvJson(`mcminutes:${key}`); return v && v.url ? v : null; }

  // приветствие подавлено (гость Spot) — запоминаем: повторная подписка после 7 дней тоже не получает B1
  function markWelcomeSuppressed(key) { q.kvSet.run(`mcwelcome_suppressed:${key}`, iso()); }

  // ---------- начисление за сторис ----------
  // Перед начислением — история Loyalty счёта: «Instagram story mention» (и «(AVA Spot)» — начисления Spot) за 30 дней → не начисляем
  // (защита от двойных коинов, если сторис шла и через Spot). Историю прочитать не удалось — тоже не начисляем.
  async function award(key, meta, email, row) {
    const c = await loyalty.contactByEmail(email, { first: meta.firstName || meta.igUsername || '', last: meta.firstName ? meta.lastName : '' });
    const acc = await loyalty.account(c.id);
    if (!acc.created && loyalty.earnTransactions) {
      let txs;
      try { txs = await loyalty.earnTransactions(acc.id); } catch (e) {
        q.coinsSet.run('failed', `check: ${String(e.message)}`.slice(0, 300), c.id, acc.id, iso(), row.rowId);
        return { contact: c, account: acc, checkFailed: e };
      }
      const since = now() - C.storyDays * DAY;
      const hit = txs.find((t) => /^Instagram story mention/.test(String(t.description || '')) && Date.parse(t.createdDate || 0) >= since);
      if (hit) {
        q.coinsSet.run('refused', `wix: story bonus ${String(hit.createdDate || '').slice(0, 10)}`, c.id, acc.id, iso(), row.rowId);
        return { contact: c, account: acc, already: hit };
      }
    }
    await loyalty.earn(acc.id, row.amount, DESCR.story, row.idem);
    q.coinsSet.run('ok', null, c.id, acc.id, iso(), row.rowId);
    return { contact: c, account: acc };
  }

  function reserve(key, email, amount, idem) {
    try {
      return q.coinsAdd.run(iso(), key, email, 'story', amount, 'awarding', idem).lastInsertRowid;
    } catch (e) {
      if (/UNIQUE/.test(e.message)) return null;
      throw e;
    }
  }

  function storyBlocked(key, email) {
    const since = iso(now() - C.storyDays * DAY);
    return q.coinsStoryRecentByKey.get(key, since) || (email ? q.coinsStoryRecentByEmail.get(email, since) : null);
  }

  async function reply(key, text, why) {
    try { await sendMc(key, text, why, 'coins'); } catch (e) { log('warn', `ManyChat: ответ о бонусе не ушёл: ${e.message}`, { phone: key }); }
  }

  async function awardStory(key, meta, email, lang, pendingAt = null, ver = 'v1') {
    const S = storyTexts(ver);
    if (!on()) {
      await tg(`⏸ <b>${DESCR.story} NOT awarded</b> (MC_COINS=off)\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>\nAward manually in Wix Loyalty if needed.`);
      return reply(key, S.thanks[lang](), 'story thanks');
    }
    const idem = guidFrom(`${mcId(key)}story${String(pendingAt || iso()).slice(0, 10)}`);
    const rowId = reserve(key, email, C.storyAmount, idem);
    if (!rowId) return null;
    try {
      const res = await award(key, meta, email, { amount: C.storyAmount, rowId, idem });
      if (res.already) {
        log('info', `ManyChat story: в Wix уже есть бонус за сторис за ${C.storyDays} дней (${String(res.already.createdDate || '').slice(0, 10)}) — не начисляем`, { phone: key });
        return reply(key, S.thanks[lang](), 'story thanks (already in Wix)');
      }
      if (res.checkFailed) {
        log('error', `ManyChat story: историю Loyalty прочитать не удалось — не начислено: ${res.checkFailed.message}`, { phone: key });
        await tg(`⚠️ <b>${DESCR.story} NOT awarded</b> — could not read Wix Loyalty history. <b>Award manually after check</b>\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>`);
        return reply(key, pendingAt ? T.later[lang]() : S.thanks[lang](), 'story delayed (check failed)');
      }
      log('info', `ManyChat story: начислено ${C.storyAmount}`, { phone: key });
      await tg(`🪙 <b>${DESCR.story}</b>: +${C.storyAmount} AVA Coins\n${who(meta, key)}\nEmail: <code>${esc(email)}</code> · Wix contact ${res.contact.created ? 'created' : 'found'}`);
      return reply(key, S.awarded[lang](C.storyAmount), 'story awarded');
    } catch (e) {
      q.coinsSet.run('failed', String(e.message).slice(0, 300), null, null, iso(), rowId);
      log('error', `ManyChat story: Wix — ${e.message}`, { phone: key });
      await tg(`⚠️ <b>${DESCR.story} FAILED</b> (${C.storyAmount} coins) — award manually in Wix Loyalty\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>\n${esc(String(e.message).slice(0, 200))}`);
      return reply(key, pendingAt ? T.later[lang]() : S.thanks[lang](), 'story delayed');
    }
  }

  // ---------- email в Direct (только для сторис) ----------
  // null — не наше сообщение: обычный ИИ. { toAi, done } — обработано; toAi=true — в тексте есть ещё вопрос.
  function onInbound(key, text, meta) {
    const pending = getPending(key);
    if (!pending.story) return null;
    const S = storyTexts(pending.ver);
    const email = extractEmail(text);
    if (!email) return null;
    const lang = textLang(text) || pending.lang || scriptLang(`${meta.firstName || ''} ${meta.lastName || ''}`) || LANG_BY_PROFILE[String(meta.language || '').toLowerCase().slice(0, 2)] || 'he';
    const rest = residual(text);
    const extra = rest.includes('?') || rest.split(/\s+/).filter(Boolean).length >= 6;
    setPending(key, {});
    q.kvSet.run(`mcemail:${key}`, email);
    if (!on()) {
      log('info', 'ManyChat: email для бонуса за сторис получен, MC_COINS=off — не начислено', { phone: key });
      return { toAi: true, done: tg(`⏸ <b>Instagram bonus NOT awarded</b> (MC_COINS=off) — ${DESCR.story}\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>\nAward manually in Wix Loyalty if needed.`) };
    }
    const done = (async () => {
      const b = storyBlocked(key, email);
      if (b) {
        q.coinsAdd.run(iso(), key, email, 'story', 0, 'refused', null);
        log('info', 'ManyChat бонус story: отказ — лимит', { phone: key });
        await tg(`⛔ <b>${DESCR.story} refused</b> — last story bonus ${esc(String(b.at).slice(0, 10))} (limit 1 per ${C.storyDays} days)\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>`);
        return reply(key, S.thanks[lang](), 'story thanks');
      }
      return awardStory(key, meta, email, lang, pending.story, pending.ver);
    })();
    return { toAi: extra, done };
  }

  // ---------- отметка в сторис ----------
  async function onStory(key, meta, ver = 'v1') {
    const S = storyTexts(ver);
    const nameLang = scriptLang(`${meta.firstName || ''} ${meta.lastName || ''}`) || LANG_BY_PROFILE[String(meta.language || '').toLowerCase().slice(0, 2)] || 'he';
    // гость Spot: коины начисляет Spot по почте гостя (раз в 30 дней на почту); почту не спрашиваем
    let spotNotFound = false;
    if (isSpotGuest(key)) {
      const spotMode = (cfg.MC.spot || {}).mode;
      if (!on() || spotMode === 'dry') {
        const why = !on() ? 'MC_COINS=off' : 'MC_SPOT=dry';
        log('info', `ManyChat story (гость Spot): ${why} — Spot не вызываем`, { phone: key });
        await tg(`⏸ <b>Story coins NOT awarded</b> (Spot guest, ${why})\n${who(meta, key)}`);
        return reply(key, S.thanks[nameLang](), 'story thanks (Spot guest, coins off)');
      }
      // лимит 30 дней по аккаунту (в том числе прошлые начисления Spot) — до вызова Spot
      const b0 = storyBlocked(key, null);
      if (b0) {
        q.coinsAdd.run(iso(), key, null, 'story', 0, 'refused', null);
        log('info', 'ManyChat story (гость Spot): лимит 30 дней по аккаунту — Spot не вызываем', { phone: key });
        await tg(`⛔ <b>${DESCR.story} refused (30 days)</b> — Spot guest, last bonus ${esc(String(b0.at).slice(0, 10))}\n${who(meta, key)}`);
        return reply(key, S.thanks[nameLang](), 'story thanks (Spot guest, 30 days)');
      }
      let r = null; let err = null;
      if (!spotStory) err = new Error('Spot story API not configured');
      else {
        // таймаут — один повтор (Spot идемпотентен: idempotencyKey); второй таймаут — Влад проверяет Loyalty перед ручным начислением
        for (let attempt = 1; attempt <= 2; attempt++) {
          err = null;
          try { r = await spotStory(mcId(key)); } catch (e) { err = e; }
          if (!(err && /таймаут|timeout/i.test(err.message)) || attempt === 2) break;
          log('warn', `ManyChat story (гость Spot): ${err.message} — повтор`, { phone: key });
        }
      }
      if (r && r.notFound) { spotNotFound = true; log('info', 'ManyChat story: Spot не нашёл гостя — обычная ветка сторис', { phone: key }); }
    if (!spotNotFound) {
      const lang = (r && ['he', 'en', 'ru'].includes(r.lang)) ? r.lang : nameLang;
      if (err || !r || r.ok === false) {
        const why = err ? err.message : String((r && r.reason) || 'error');
        log('error', `ManyChat story (гость Spot): Spot не начислил — ${why}`, { phone: key });
        const timedOut = Boolean(err && /таймаут|timeout/i.test(err.message));
        await tg(timedOut
          ? `⚠️ <b>Spot story coins: timeout twice — award manually — CHECK Wix Loyalty first (Spot may have awarded)</b>\n${who(meta, key)}\n${esc(why.slice(0, 200))}`
          : `⚠️ <b>Spot story coins NOT awarded — award manually</b>\n${who(meta, key)}\n${esc(why.slice(0, 200))}`);
        return reply(key, S.thanks[lang](), 'story thanks (Spot error)');
      }
      if (r.awarded) {
        const n = Number(r.amount) || C.storyAmount;
        // запись в mc_coins — чтобы лимит 30 дней на аккаунт действовал и для обычной ветки сторис
        q.coinsAdd.run(iso(), key, null, 'story', n, 'ok', 'spot');
        log('info', `ManyChat story (гость Spot): Spot начислил ${n}`, { phone: key });
        await tg(`🪙 <b>${DESCR.story}</b> (Spot guest): +${n} AVA Coins — awarded by Spot\n${who(meta, key)}`);
        return reply(key, S.awarded[lang](n), 'story awarded (Spot)');
      }
      log('info', `ManyChat story (гость Spot): без начисления — ${r.reason || 'not awarded'}`, { phone: key });
      return reply(key, S.thanks[lang](), 'story thanks (Spot: not awarded)');
    }
    }

    const email = knownEmail(key);
    const blocked = storyBlocked(key, email);
    if (blocked) {
      log('info', 'ManyChat story: бонус за сторис уже был за последние дни — только спасибо', { phone: key });
      await tg(`⛔ <b>${DESCR.story} refused</b> — last bonus ${esc(String(blocked.at).slice(0, 10))} (limit 1 per ${C.storyDays} days)\n${who(meta, key)}`);
      q.coinsAdd.run(iso(), key, email, 'story', 0, 'refused', null);
      return reply(key, S.thanks[nameLang](), 'story thanks');
    }
    // MC_COINS не on — «спасибо» без вопроса о почте и без обещания коинов
    if (!on()) {
      log('info', 'ManyChat story: MC_COINS=off — только спасибо', { phone: key });
      await tg(`⏸ <b>${DESCR.story} NOT awarded</b> (MC_COINS=off)\n${who(meta, key)}${email ? `\nEmail: <code>${esc(email)}</code>` : ''}\nAward manually in Wix Loyalty if needed.`);
      return reply(key, S.thanks[nameLang](), 'story thanks (coins off)');
    }
    if (!email) {
      setPending(key, { story: iso(), lang: scriptLang(`${meta.firstName || ''} ${meta.lastName || ''}`), ver });
      log('info', 'ManyChat story: email неизвестен — спросили почту', { phone: key });
      return reply(key, S.ask[nameLang](C.storyAmount), 'story ask email');
    }
    return awardStory(key, meta, email, nameLang, null, ver);
  }

  return { welcome, onFollow, onInbound, onStory, extractEmail, textLang, signupLink, followLink, markWelcomeSuppressed, minutesLink };
}

module.exports = { WELCOME_BUTTONS, createMcCoins, extractEmail, textLang, scriptLang, WELCOME, WELCOME_MINUTES, WELCOME_COMBO, WELCOME_OTHER_LINE, T, WELCOME_VERSIONS, STORY_VERSIONS, MINUTES_VERSIONS, COMBO_VERSIONS };
