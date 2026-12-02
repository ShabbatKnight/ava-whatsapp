// Бонусы Instagram через ManyChat (решения Влада 2.12.2026):
//  • новый подписчик → приветствие (POST /mc/follow, текст на языке по имени) → ждём email (kind follow);
//  • отметка в сторис (POST /mc/story) → email известен — 5 коинов (раз в 30 дней), нет — спросить email (kind story);
//  • email пришёл в Direct (/mc/inbound) и контакт ждёт подарок → контакт Wix + счёт Loyalty + earn-points,
//    ответ клиенту сразу (транзакционное, без ИИ). Каждое начисление и отказ — Владу в Telegram (EN).
// Без MC_COINS=on ничего не начисляется (только уведомление «начислить вручную»).
const { guidFrom, followTx } = require('./loyalty');
const { esc } = require('./notify');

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
// Приветствие B1: спецификация 2.12.2026 (₪25 = 5 сразу + 20 за регистрацию; суммы из настроек, итог — их сумма).
// Язык не определился → иврит + строка на английском.
const WELCOME = {
  he: (f, s) => `היי! תודה על המעקב אחרי AVA 🤍 יש לכם ₪${f + s} מתנה לסשן הצילום הראשון. כתבו לנו כאן את המייל שלכם — נוסיף מיד ₪${f}, ועוד ₪${s} אחרי הרשמה קצרה באתר.`,
  ru: (f, s) => `Привет! Спасибо, что подписались на AVA 🤍 Дарим ₪${f + s} на первую фотосессию. Напишите здесь свою почту — сразу начислим ₪${f}, и ещё ₪${s} после короткой регистрации на сайте.`,
};
// B3: через MC_B3_HOURS после email, если человек ещё не участник сайта (проверка Wix Members; проверить нельзя — не шлём)
const B3 = {
  he: (s, link) => `ה-₪${s} הנוספים עדיין מחכים לכם 🙂 הרשמה של דקה באתר עם אותו מייל 👇 ${link}`,
  en: (s, link) => `Your extra ₪${s} is still waiting 🙂 A one-minute sign-up on our site with the same email 👇 ${link}`,
  ru: (s, link) => `Ещё ₪${s} ждут вас 🙂 Регистрация на сайте за минуту с той же почтой 👇 ${link}`,
};
const WELCOME_OTHER_LINE = 'Prefer English or Russian? Just reply in your language 🙂';

const T = {
  awarded: {
    he: (n, s, link) => `הוספנו לכם ${n} AVA Coins! הירשמו באתר עם המייל הזה ותקבלו עוד ₪${s}: ${link}\nAVA`,
    en: (n, s, link) => `We've added ${n} AVA Coins! Sign up on our website with this email and get another ₪${s}: ${link}\nAVA`,
    ru: (n, s, link) => `Начислили ${n} AVA Coins! Зарегистрируйтесь на сайте с этой почтой — и получите ещё ₪${s}: ${link}\nAVA`,
  },
  // B2 для того, кто уже участник сайта (Wix Members): без «зарегистрируйтесь — ещё ₪20», ссылка на кабинет
  awardedMember: {
    he: (n, link) => `הוספנו לכם ${n} AVA Coins לחשבון באתר 🤍 את היתרה אפשר לראות באזור האישי: ${link}\nAVA`,
    en: (n, link) => `We've added ${n} AVA Coins to your account on our website 🤍 You can check your balance in your account: ${link}\nAVA`,
    ru: (n, link) => `Начислили ${n} AVA Coins на ваш счёт на сайте 🤍 Баланс — в личном кабинете: ${link}\nAVA`,
  },
  already: {
    he: (link) => `המתנה על כתובת המייל הזו כבר ניתנה בעבר. את היתרה אפשר לראות באזור האישי באתר: ${link}\nAVA`,
    en: (link) => `This email has already received the gift. You can check your balance in your account on our website: ${link}\nAVA`,
    ru: (link) => `Подарок на эту почту уже был начислен раньше. Баланс можно посмотреть в личном кабинете на сайте: ${link}\nAVA`,
  },
  followAlready: {
    he: (link) => `בונוס המעקב כבר נמצא אצלכם 🙂 את היתרה אפשר לראות באזור האישי באתר: ${link}\nAVA`,
    en: (link) => `You already have the follow bonus 🙂 You can check your balance in your account on our website: ${link}\nAVA`,
    ru: (link) => `Бонус за подписку у вас уже есть 🙂 Баланс можно посмотреть в личном кабинете на сайте: ${link}\nAVA`,
  },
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

const DAY = 24 * 3600e3;
const DESCR = { follow: 'Instagram follow bonus', story: 'Instagram story mention' };

function createMcCoins({ cfg, q, now, log, notifier, loyalty, sendMc, mcId, onFollowAwarded = null }) {
  const C = cfg.MC.coins;
  const iso = (t = now()) => new Date(t).toISOString();
  const on = () => C.mode === 'on';
  const langPath = (l) => (l === 'en' ? '' : `/${l}`);
  const signupLink = (l) => `${cfg.SITE_URL}${langPath(l)}${C.signupPath}`;
  const rewardsLink = (l) => `${cfg.SITE_URL}${langPath(l)}${C.rewardsPath}`;

  const kvJson = (k) => { try { return JSON.parse((q.kvGet.get(k) || {}).v || 'null'); } catch { return null; } };
  const getPending = (key) => {
    const p = kvJson(`mcpend:${key}`) || {};
    for (const k of ['follow', 'story']) if (p[k] && now() - Date.parse(p[k]) > C.pendingDays * DAY) delete p[k];
    return p;
  };
  const setPending = (key, p) => q.kvSet.run(`mcpend:${key}`, JSON.stringify(p));
  const knownEmail = (key) => (q.kvGet.get(`mcemail:${key}`) || {}).v || null;

  async function tg(html) {
    if (!notifier || !notifier.send) return;
    try { await notifier.send(html); } catch (e) { log('warn', `Telegram: ${e.message}`); }
  }
  const who = (meta, key) => `${meta.igUsername ? `<b>@${esc(meta.igUsername)}</b>` : esc([meta.firstName, meta.lastName].filter(Boolean).join(' ') || 'no name')} · <code>${esc(key)}</code>`;

  // ---------- приветствие нового подписчика ----------
  // Язык — только по буквам имени и ника (решение Влада): иврит → he, кириллица → ru, иначе иврит + строка на английском.
  function welcome(meta) {
    const lang = scriptLang(`${meta.firstName || ''} ${meta.lastName || ''} ${meta.igUsername || ''}`);
    const base = WELCOME[lang || 'he'](C.followAmount, C.signupAmount);
    return { lang: lang || 'he', detected: Boolean(lang), text: lang ? base : `${base}\n\n${WELCOME_OTHER_LINE}` };
  }

  function onFollow(key, meta) {
    const done = q.coinsFollowByKey.get(key);
    // аккаунт уже получил бонус за подписку или уже получал приветствие B1 (отписался и подписался снова) — не шлём
    const greeted = Boolean((kvJson(`mcpend:${key}`) || {}).follow) || Boolean(q.msgHasSource.get(key, 'mc_welcome'));
    if (done || greeted) { log('info', `ManyChat follow: ${done ? 'бонус за подписку уже был' : 'приветствие уже отправлялось'} — не шлём`, { phone: key }); return { welcome: '', skip: true }; }
    const w = welcome(meta);
    setPending(key, { ...getPending(key), follow: iso(), lang: w.detected ? w.lang : null });
    q.msgAdd.run(key, iso(), 'out', 'mc_welcome', w.text);
    log('info', `ManyChat follow: приветствие ${w.detected ? w.lang : 'he+en (язык не определён)'}`, { phone: key });
    // TODO: язык по постам профиля через Instagram Business Discovery API — не сейчас (решение Влада 2.12)
    return { welcome: w.text, lang: w.detected ? w.lang : 'he', skip: false };
  }

  // ---------- начисление ----------
  // rows: [{ kind, amount, rowId, idem }]
  // Перед начислением за подписку — история Loyalty этого контакта в Wix (решение Влада 2.12: «задвоения не должно быть,
  // но система должна работать»): уже было начисление за подписку в соцсетях (правило Wix «Подписка в соцсетях»,
  // любой канал, любое время) или наше «Instagram follow bonus» → не начисляем. Историю прочитать не удалось → тоже
  // не начисляем (лучше недоначислить, чем задвоить), Владу «award manually after check».
  // → { contact, account, awarded: rows[], wixRefused: {row, hit}|null, checkFailed: {row, error}|null }
  async function award(key, meta, email, rows) {
    const c = await loyalty.contactByEmail(email, { first: meta.firstName || meta.igUsername || '', last: meta.firstName ? meta.lastName : '' });
    const acc = await loyalty.account(c.id);
    let todo = rows; let wixRefused = null; let checkFailed = null;
    const f = rows.find((r) => r.kind === 'follow');
    if (f && !acc.created) { // счёт только что создан — истории нет
      try {
        const txs = await loyalty.earnTransactions(acc.id);
        const hit = txs.map((t) => followTx(t, { description: DESCR.follow, idem: f.idem })).find(Boolean);
        if (hit) {
          wixRefused = { row: f, hit };
          f.done = true;
          q.coinsSet.run('refused', `wix: ${hit.source} ${hit.channel} ${hit.at}`.slice(0, 300), c.id, acc.id, iso(), f.rowId);
        }
      } catch (e) {
        checkFailed = { row: f, error: e };
        f.done = true;
        q.coinsSet.run('failed', `check: ${String(e.message)}`.slice(0, 300), c.id, acc.id, iso(), f.rowId);
      }
      if (wixRefused || checkFailed) todo = rows.filter((r) => r !== f);
    }
    for (const r of todo) {
      await loyalty.earn(acc.id, r.amount, DESCR[r.kind], r.idem);
      q.coinsSet.run('ok', null, c.id, acc.id, iso(), r.rowId);
      r.done = true;
    }
    // B2: метка Wix «Source: Instagram follow» (по ней — email-серия Wix). Ошибка метки начисление не ломает.
    if (f && C.followLabel && loyalty.labelContact) {
      try { await loyalty.labelContact(c.id, C.followLabel); log('info', `ManyChat follow: метка Wix «${C.followLabel}»`, { phone: key }); } catch (e) {
        log('warn', `ManyChat follow: метка Wix «${C.followLabel}» не поставлена: ${e.message}`, { phone: key });
      }
    }
    return { contact: c, account: acc, awarded: todo, wixRefused, checkFailed };
  }

  function reserve(key, email, kind, amount, idem) {
    try {
      return q.coinsAdd.run(iso(), key, email, kind, amount, 'awarding', idem).lastInsertRowid;
    } catch (e) {
      if (/UNIQUE/.test(e.message)) return null; // параллельный запрос уже начисляет
      throw e;
    }
  }

  function storyBlocked(key, email) {
    const since = iso(now() - C.storyDays * DAY);
    return q.coinsStoryRecentByKey.get(key, since) || (email ? q.coinsStoryRecentByEmail.get(email, since) : null);
  }

  // ---------- email в Direct ----------
  // null — не наше сообщение (нет ожидания или нет email): обычный ИИ.
  // { toAi, done: Promise } — обработано; toAi=true — в тексте есть ещё вопрос, ИИ тоже ответит.
  function onInbound(key, text, meta, { noFollow = false } = {}) {
    const pending = getPending(key);
    const kinds = ['follow', 'story'].filter((k) => pending[k] && !(k === 'follow' && noFollow));
    if (!kinds.length) return null;
    const email = extractEmail(text);
    if (!email) return null;
    const lang = textLang(text) || pending.lang || scriptLang(`${meta.firstName || ''} ${meta.lastName || ''}`) || ({ he: 'he', iw: 'he', ru: 'ru', en: 'en' }[String(meta.language || '').toLowerCase().slice(0, 2)]) || 'he';
    // кроме почты есть вопрос («?» или 6+ слов) — ИИ ответит и на него; «вот моя почта» / «my email is» — нет
    const rest = residual(text);
    const extra = rest.includes('?') || rest.split(/\s+/).filter(Boolean).length >= 6;
    setPending(key, {}); // ожидание снимается (у гостя Spot — и за подписку)
    q.kvSet.run(`mcemail:${key}`, email);

    if (!on()) {
      log('info', `ManyChat: email для бонуса (${kinds.join('+')}) получен, MC_COINS=off — не начислено`, { phone: key });
      return { toAi: true, done: tg(`⏸ <b>Instagram bonus NOT awarded</b> (MC_COINS=off) — ${kinds.map((k) => DESCR[k]).join(' + ')}\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>\nAward manually in Wix Loyalty if needed.`) };
    }

    const rows = []; const refused = [];
    for (const kind of kinds) {
      if (kind === 'follow') {
        const byKey = q.coinsFollowByKey.get(key);
        const byEmail = q.coinsFollowByEmail.get(email);
        if (byKey || byEmail) { refused.push({ kind, why: byKey ? 'this Instagram account already got it' : `email already got it (${byEmail.mc_key}, ${String(byEmail.at).slice(0, 10)})` }); continue; }
        const idem = guidFrom(`${mcId(key)}follow`);
        const rowId = reserve(key, email, kind, C.followAmount, idem);
        if (rowId) rows.push({ kind, amount: C.followAmount, rowId, idem }); else refused.push({ kind, why: 'already in progress' });
      } else {
        const b = storyBlocked(key, email);
        if (b) { refused.push({ kind, why: `last story bonus ${String(b.at).slice(0, 10)} (limit 1 per ${C.storyDays} days)` }); continue; }
        const idem = guidFrom(`${mcId(key)}story${String(pending.story).slice(0, 10)}`);
        const rowId = reserve(key, email, kind, C.storyAmount, idem);
        if (rowId) rows.push({ kind, amount: C.storyAmount, rowId, idem }); else refused.push({ kind, why: 'already in progress' });
      }
    }
    for (const r of refused) {
      q.coinsAdd.run(iso(), key, email, r.kind, 0, 'refused', null);
      log('info', `ManyChat бонус ${r.kind}: отказ — ${r.why}`, { phone: key });
    }

    const done = (async () => {
      for (const r of refused) await tg(`⛔ <b>${esc(DESCR[r.kind])} refused</b> — ${esc(r.why)}\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>`);
      if (!rows.length) {
        // всё отказано: вежливо сказать про подарок на эту почту (если это follow), дальше — обычный поток
        if (refused.some((r) => r.kind === 'follow' && r.why !== 'already in progress')) await reply(key, T.already[lang](rewardsLink(lang)), 'bonus already received');
        return;
      }
      try {
        const res = await award(key, meta, email, rows);
        const got = res.awarded;
        const sum = got.reduce((s, r) => s + r.amount, 0);
        if (got.length) log('info', `ManyChat бонус: начислено ${sum} (${got.map((r) => r.kind).join('+')})`, { phone: key });
        for (const r of got) await tg(`🪙 <b>${esc(DESCR[r.kind])}</b>: +${r.amount} AVA Coins\n${who(meta, key)}\nEmail: <code>${esc(email)}</code> · Wix contact ${res.contact.created ? 'created' : 'found'}, loyalty account ${res.account.created ? 'created' : 'found'}`);
        if (res.wixRefused) {
          const h = res.wixRefused.hit;
          log('info', `ManyChat бонус follow: отказ — в Wix уже есть бонус за подписку (${h.source} ${h.channel} ${h.at})`, { phone: key });
          await tg(`⛔ <b>already got follow bonus (Wix)</b> — ${h.source === 'wix' ? `Wix rule «social media follow» (${esc(h.channel)})` : `earlier «${esc(DESCR.follow)}»`}, ${esc(h.at || 'date unknown')}. Not awarded.\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>`);
        }
        if (res.checkFailed) {
          log('error', `ManyChat бонус follow: историю Loyalty прочитать не удалось — не начислено: ${res.checkFailed.error.message}`, { phone: key });
          await tg(`⚠️ <b>${esc(DESCR.follow)} NOT awarded</b> (${res.checkFailed.row.amount} coins) — could not read Wix Loyalty history. <b>Award manually after check</b> (Wix → Loyalty → this contact: no earlier social follow bonus)\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>\n${esc(String(res.checkFailed.error.message).slice(0, 200))}`);
        }
        const followGot = got.some((r) => r.kind === 'follow');
        if (followGot) {
          // уже участник сайта → без обещания «ещё ₪20 за регистрацию»; проверить нельзя → прежний текст
          let member = null;
          if (loyalty.isMember) { try { member = await loyalty.isMember(email); } catch (e) { log('warn', `B2: проверить участника Wix нельзя — обычный текст: ${e.message}`, { phone: key }); } }
          if (member === true) await reply(key, T.awardedMember[lang](sum, rewardsLink(lang)), 'bonus awarded (site member)');
          else await reply(key, T.awarded[lang](sum, C.signupAmount, signupLink(lang)), 'bonus awarded');
          if (onFollowAwarded && member !== true) { try { onFollowAwarded(key, email, lang); } catch (e) { log('warn', `B3: не поставлено: ${e.message}`, { phone: key }); } }
        }
        else if (got.length) await reply(key, T.storyAwarded[lang](sum), 'bonus awarded');
        if (res.wixRefused) await reply(key, T.followAlready[lang](rewardsLink(lang)), 'follow bonus already in Wix');
        else if (res.checkFailed) await reply(key, T.later[lang](), 'bonus delayed (check failed)');
      } catch (e) {
        const left = rows.filter((r) => !r.done); // уже начисленные/отказанные не трогаем
        const leftSum = left.reduce((s, r) => s + r.amount, 0);
        for (const r of left) q.coinsSet.run('failed', String(e.message).slice(0, 300), null, null, iso(), r.rowId);
        log('error', `ManyChat бонус: Wix — ${e.message}`, { phone: key });
        await tg(`⚠️ <b>Instagram bonus FAILED</b> (${esc(left.map((r) => DESCR[r.kind]).join(' + '))}, ${leftSum} coins) — award manually in Wix Loyalty\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>\n${esc(String(e.message).slice(0, 200))}`);
        await reply(key, T.later[lang](), 'bonus delayed');
      }
    })();
    return { toAi: extra, done };
  }

  async function reply(key, text, why) {
    try { await sendMc(key, text, why, 'coins'); } catch (e) { log('warn', `ManyChat: ответ о бонусе не ушёл: ${e.message}`, { phone: key }); }
  }

  // ---------- отметка в сторис ----------
  async function onStory(key, meta) {
    const lang = scriptLang(`${meta.firstName || ''} ${meta.lastName || ''}`) || ({ he: 'he', iw: 'he', ru: 'ru', en: 'en' }[String(meta.language || '').toLowerCase().slice(0, 2)]) || 'he';
    const email = knownEmail(key);
    const blocked = storyBlocked(key, email);
    if (blocked) {
      log('info', 'ManyChat story: бонус за сторис уже был за последние дни — только спасибо', { phone: key });
      await tg(`⛔ <b>${DESCR.story} refused</b> — last bonus ${esc(String(blocked.at).slice(0, 10))} (limit 1 per ${C.storyDays} days)\n${who(meta, key)}`);
      q.coinsAdd.run(iso(), key, email, 'story', 0, 'refused', null);
      return reply(key, T.storyThanks[lang](), 'story thanks');
    }
    if (!email) {
      setPending(key, { ...getPending(key), story: iso(), lang: getPending(key).lang || scriptLang(`${meta.firstName || ''} ${meta.lastName || ''}`) });
      log('info', 'ManyChat story: email неизвестен — спросили почту', { phone: key });
      return reply(key, T.storyAsk[lang](C.storyAmount), 'story ask email');
    }
    if (!on()) {
      await tg(`⏸ <b>${DESCR.story} NOT awarded</b> (MC_COINS=off)\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>`);
      return reply(key, T.storyThanks[lang](), 'story thanks');
    }
    const idem = guidFrom(`${mcId(key)}story${iso().slice(0, 10)}`);
    const rowId = reserve(key, email, 'story', C.storyAmount, idem);
    if (!rowId) return null;
    try {
      const res = await award(key, meta, email, [{ kind: 'story', amount: C.storyAmount, rowId, idem }]);
      log('info', `ManyChat story: начислено ${C.storyAmount}`, { phone: key });
      await tg(`🪙 <b>${DESCR.story}</b>: +${C.storyAmount} AVA Coins\n${who(meta, key)}\nEmail: <code>${esc(email)}</code> · Wix contact ${res.contact.created ? 'created' : 'found'}`);
      return reply(key, T.storyAwarded[lang](C.storyAmount), 'story awarded');
    } catch (e) {
      q.coinsSet.run('failed', String(e.message).slice(0, 300), null, null, iso(), rowId);
      log('error', `ManyChat story: Wix — ${e.message}`, { phone: key });
      await tg(`⚠️ <b>${DESCR.story} FAILED</b> (${C.storyAmount} coins) — award manually in Wix Loyalty\n${who(meta, key)}\nEmail: <code>${esc(email)}</code>\n${esc(String(e.message).slice(0, 200))}`);
      return reply(key, T.storyThanks[lang](), 'story thanks');
    }
  }

  // гость Spot отсканировал QR: ожидание бонуса за подписку снимается (сторис остаётся)
  function dropFollow(key) {
    const p = kvJson(`mcpend:${key}`);
    if (p && p.follow) { delete p.follow; setPending(key, p); log('info', 'ManyChat: гость Spot — ожидание бонуса за подписку снято', { phone: key }); }
  }

  return { welcome, onFollow, onInbound, onStory, extractEmail, textLang, signupLink, dropFollow };
}

module.exports = { createMcCoins, extractEmail, textLang, scriptLang, WELCOME, WELCOME_OTHER_LINE, T, B3 };
