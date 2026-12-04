// 0.9.0 — перенос записи по просьбе клиента в чате (WhatsApp и ManyChat: Instagram / Messenger / TikTok).
// Выключатель RESCHEDULE_SLOTS=off|dry|on (по умолчанию off).
//
// Почему: 4.12.2026 ИИ ManyChat сам ответил клиенту «перенесли на 14:00», не имея доступа к Wix. Правило этого модуля:
// клиенту НИКОГДА не пишется «перенесли», пока Wix не вернул бронь с новым временем.
//
// Поток:
//  1. Сообщение клиента похоже на просьбу о переносе (isRescheduleRequest) → ищем его запись: WhatsApp — по номеру чата,
//     ManyChat — по телефону / email из переписки (нет — спрашиваем, статус need_contact).
//  2. Берём свежую бронь из Wix, ищем свободные слоты ТОЙ ЖЕ услуги с теми же допуслугами (Time Slots V2), выбираем 2–3 ближайших.
//  3. До сессии ≥ 24 ч (WA_RESCHEDULE_CUTOFF_H) → варианты + ссылка самопереноса /b/<код> (как в подтверждении брони).
//     < 24 ч → пронумерованные варианты; клиент отвечает номером/временем → запрос Владу в Telegram со ссылкой-кнопкой
//     /rs/<id> → Влад жмёт «Confirm» → сервер проверяет, что бронь и слот те же, переносит в Wix → и только при ответе Wix
//     с новым временем бот пишет клиенту «перенесли».
//  4. Нет записи / несколько записей / нет слотов / ошибка Wix → передача Владу.
// dry: всё ищется и пишется в журнал, Владу строка «DRY» в Telegram, клиенту ничего нового (ИИ отвечает как раньше), Wix не меняется.
const crypto = require('crypto');
const T = require('./time');
const { toE164 } = require('./phone');

const ACTIVE = ['need_contact', 'offered', 'requested'];

// ---------- распознавание ----------
const RX = [
  /перен[её]с|перенести|перенос[а-яё]*|другое время|другой день|другую дату|поменять (время|дату|день)|сменить (время|дату)|изменить (время|дату)|сдвинуть (съ[её]мку|запись|время)/i,
  /reschedul|\bmove (my|the|our) (session|booking|appointment|shoot)|change (the|my|our) (time|date|booking|session)|(another|different|other) (time|day|date)|\bpostpone\b/i,
  /(להעביר|להזיז|לדחות)[^.?!\n]{0,25}(סשן|צילום|מועד|תור|הזמנה|שעה|יום|מחר)|לשנות (את )?ה?(מועד|שעה|תאריך|תור)|מועד אחר|שעה אחרת|יום אחר|תאריך אחר|שינוי מועד|העברת מועד|העברת (ה)?סשן/,
];
function isRescheduleRequest(text) {
  const t = String(text || '');
  return RX.some((r) => r.test(t));
}

// язык по буквам последнего содержательного текста: иврит → he, кириллица → ru, латиница → en
function langOf(texts, def = 'he') {
  for (const t of [...texts].reverse()) {
    const s = String(t || '');
    if (/[֐-׿]/.test(s)) return 'he';
    if (/[а-яё]/i.test(s)) return 'ru';
    if (/[a-z]{3,}/i.test(s)) return 'en';
  }
  return def;
}

function extractContacts(texts) {
  const all = texts.join('\n');
  const emails = [...new Set((all.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).map((e) => e.toLowerCase()))];
  const phones = [...new Set((all.match(/\+?\d[\d\s\-().]{7,}\d/g) || []).map((p) => toE164(p, 'IL')).filter(Boolean))];
  return { emails, phones };
}

// ---------- слоты ----------
const pad = (n) => String(n).padStart(2, '0');
function localIso(ms, tz) { const p = T.parts(new Date(ms), tz); return `${p.ymd}T${pad(p.hh)}:${pad(p.mm)}:00`; }
function localToMs(local, tz) {
  const [ymd, hm] = String(local).split('T');
  const [hh, mm] = hm.split(':').map(Number);
  return T.localToUtc(ymd, hh, mm, tz).getTime();
}

/** 2–3 ближайших варианта: не раньше now+leadMin, не текущее время брони, между вариантами ≥ gapMin. */
function pickOffers(slots, { nowMs, currentStartMs, leadMin, gapMin, n, tz }) {
  const out = [];
  const list = slots.map((s) => ({ ...s, startMs: localToMs(s.localStart, tz), endMs: localToMs(s.localEnd, tz) }))
    .filter((s) => s.startMs >= nowMs + leadMin * 60e3 && s.startMs !== currentStartMs)
    .sort((a, b) => a.startMs - b.startMs);
  for (const s of list) {
    if (out.length >= n) break;
    if (out.some((o) => Math.abs(Date.parse(o.startIso) - s.startMs) < gapMin * 60e3)) continue;
    out.push({
      localStart: s.localStart, localEnd: s.localEnd, startIso: new Date(s.startMs).toISOString(), endIso: new Date(s.endMs).toISOString(),
      serviceId: s.serviceId, scheduleId: s.scheduleId, location: s.location,
    });
  }
  return out;
}

const ORD = [
  /^(1|первый|первое|первая|first|הראשון|הראשונה|ראשון|ראשונה|אחת|אחד)$/i,
  /^(2|второй|второе|вторая|second|השני|השנייה|השניה|שני|שנייה|שתיים)$/i,
  /^(3|третий|третье|третья|third|השלישי|השלישית|שלישי|שלישית|שלוש)$/i,
];
/** Выбор варианта из ответа клиента → индекс или null (неоднозначно / не выбор). */
function parseChoice(text, offers, tz) {
  const t = String(text || '').trim().toLowerCase().replace(/[!.,)😊🙂🙏👍❤️\s]+$/u, '').trim();
  if (!t) return null;
  const hits = new Set();
  // «вариант 2» / «option 2» / «אפשרות 2» / «#2»
  const m = t.match(/(?:вариант|номер|option|number|אפשרות|מספר|#)\s*№?\s*(\d)\b/i);
  if (m) hits.add(Number(m[1]) - 1);
  // короткий ответ целиком — номер или порядковое слово
  if (t.length <= 20) {
    const w = t.replace(/^(давайте|let'?s|כן|yes|да)[,\s]*/i, '').replace(/^(the|ה)\s*/i, '').trim();
    ORD.forEach((r, i) => { if (r.test(w)) hits.add(i); });
  }
  // время «14:00» / «14.30» — совпадает с HH:MM варианта
  for (const tm of t.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/g) || []) {
    const [h, mi] = tm.split(/[:.]/).map(Number);
    offers.forEach((o, i) => { const p = T.parts(new Date(o.startIso), tz); if (p.hh === h && p.mm === mi) hits.add(i); });
  }
  const valid = [...hits].filter((i) => i >= 0 && i < offers.length);
  return valid.length === 1 ? valid[0] : null;
}

// ---------- тексты клиенту (RU / EN / HE; иврит — нейтральное мн. число, «мы») ----------
function when(iso, lang, tz) {
  const d = T.dayDate(iso, lang, tz); const h = T.timeHM(iso, tz);
  return lang === 'he' ? `${d} בשעה ${h}` : lang === 'en' ? `${d} at ${h}` : `${d} в ${h}`;
}
const TEXT = {
  askContact: {
    ru: 'Поможем с переносом! Напишите, пожалуйста, номер телефона или email, на которые оформлена запись, — найдём её.',
    en: "Happy to help you reschedule! Please send the phone number or email the booking was made with, and we'll find it.",
    he: 'נשמח לעזור בהעברת המועד! כתבו לנו את מספר הטלפון או המייל שאיתם נעשתה ההזמנה, ונמצא אותה.',
  },
  link: {
    ru: (list, link) => `Перенести можно бесплатно 🙂 Ближайшие свободные окна для вашей съёмки: ${list}.\nВыбрать время и перенести запись можно здесь: ${link}`,
    en: (list, link) => `You can move your session free of charge 🙂 The nearest free times for your session: ${list}.\nPick a time and reschedule here: ${link}`,
    he: (list, link) => `אפשר להעביר את הסשן ללא עלות 🙂 המועדים הפנויים הקרובים: ${list}.\nאפשר לבחור מועד ולהעביר את ההזמנה כאן: ${link}`,
  },
  offered: {
    ru: (list) => `До съёмки меньше 24 часов, поэтому перенос подтверждает администратор. Ближайшие свободные окна:\n${list}\nНапишите номер подходящего варианта — мы передадим запрос и сообщим здесь, когда перенос будет подтверждён.`,
    en: (list) => `Your session is less than 24 hours away, so the change needs our team's confirmation. The nearest free times:\n${list}\nReply with the number of the option that suits you — we'll pass it on and let you know here once the change is confirmed.`,
    he: (list) => `נשארו פחות מ-24 שעות עד הסשן, ולכן שינוי המועד דורש אישור של הצוות. המועדים הפנויים הקרובים:\n${list}\nכתבו לנו את מספר האפשרות שמתאימה לכם — נשלח את הבקשה לצוות ונעדכן כאן כשהשינוי יאושר.`,
  },
  requested: {
    ru: (w) => `Спасибо! Передали администратору запрос на ${w}. Как только перенос подтвердится, мы напишем здесь.`,
    en: (w) => `Thank you! We've passed your request for ${w} to our team. We'll write here as soon as the change is confirmed.`,
    he: (w) => `תודה! שלחנו לצוות את הבקשה ל${w}. נכתוב לכם כאן ברגע שהשינוי יאושר.`,
  },
  // ТОЛЬКО после ответа Wix с новым временем (confirm)
  done: {
    ru: (w) => `Готово — перенесли вашу съёмку на ${w}. Ждём вас в студии AVA!`,
    en: (w) => `Done — we've moved your session to ${w}. See you at AVA studio!`,
    he: (w) => `הכול מוכן — העברנו את הסשן שלכם ל${w}. מחכים לכם בסטודיו AVA!`,
  },
  handoff: {
    ru: 'Передали ваш запрос администратору — скоро ответим здесь.',
    en: "We've passed your request to our team — we'll reply here shortly.",
    he: 'שלחנו את הבקשה שלכם לצוות — נחזור אליכם כאן בקרוב.',
  },
};
// иврит: «ל» + дата слитно — «ליום א׳, 6.12 בשעה 10:00»

function createReschedule({ cfg, q, wix, now, log, notify, upcomingAll, history, mcEmail, isMcKey, chatInfo, sign }) {
  const RS = cfg.RESCHEDULE || { mode: 'off' };
  const tz = cfg.TIMEZONE;
  const iso = (t = now()) => new Date(t).toISOString();
  const ttlMs = () => (RS.offerTtlH || 24) * 3600e3;

  function confirmLink(id) {
    const e = Math.floor(now() / 1000) + Math.round(ttlMs() / 1000);
    return `${cfg.PUBLIC_URL}/rs/${id}?e=${e}&s=${sign(`rs.${id}.${e}`)}`;
  }

  // поиск записи клиента: WhatsApp — номер чата + номера/почта из текста; ManyChat — номера/почта из переписки и сохранённая почта
  async function findBookings(chat, texts) {
    const mc = isMcKey(chat);
    const hist = history(chat).filter((m) => m.dir === 'in').map((m) => m.text || '');
    const c = extractContacts([...hist, ...texts]);
    const phones = new Set(c.phones);
    const emails = new Set(c.emails);
    if (!mc) phones.add(chat);
    const saved = mc ? mcEmail(chat) : null;
    if (saved) emails.add(String(saved).toLowerCase());
    if (!phones.size && !emails.size) return { noContact: true };
    const list = await upcomingAll();
    const found = list.filter((b) => b.status === 'CONFIRMED' && Date.parse(b.startDate) > now()
      && ((b.phone && phones.has(toE164(b.phone, b.countryCode || 'IL'))) || (b.email && emails.has(String(b.email).toLowerCase()))));
    const uniq = [...new Map(found.map((b) => [b.id, b])).values()];
    return { list: uniq, how: [...phones].length ? 'phone' : 'email' };
  }

  const handoff = (lang, reason, extra = {}) => ({ action: 'handoff', reply: TEXT.handoff[lang], reason, urgency: extra.urgency || 'normal', rs: true });

  // Основной вход: пачка новых сообщений клиента. → null (не про перенос — дальше обычный ИИ) или
  // { action: 'reply'|'handoff', reply, reason?, urgency?, note? } — что сделать, решает service (режим канала draft/on).
  async function onBatch(chat, texts) {
    if (RS.mode === 'off') return null;
    const joined = texts.filter(Boolean).join('\n');
    const last = q.rsLast.get(chat);
    const active = last && ACTIVE.includes(last.status) && now() - Date.parse(last.updated_at) < ttlMs() ? last : null;
    if (last && ACTIVE.includes(last.status) && !active) q.rsSet.run('expired', null, iso(), last.id);

    if (active && active.status === 'offered') {
      const offers = JSON.parse(active.offers || '[]');
      const i = parseChoice(joined, offers, tz);
      if (i != null) return choose(chat, active, offers[i]);
      if (!isRescheduleRequest(joined)) return null; // другой вопрос — обычный ИИ (он ничего не утверждает про перенос, guard)
    }
    if (active && active.status === 'requested') return null; // ждём Влада; обычный ИИ, без «перенесли» (guard)
    if (active && active.status === 'need_contact') {
      const c = extractContacts(texts);
      if (c.phones.length || c.emails.length) return start(chat, texts, active);
      if (!isRescheduleRequest(joined)) return null;
    }
    if (!isRescheduleRequest(joined)) return null;
    return start(chat, texts, null);
  }

  async function start(chat, texts, row) {
    const lang = row ? row.lang : langOf(texts, cfg.DEFAULT_LANG);
    const ctx = { kind: 'reschedule', phone: chat };
    const save = (status, b = null, offers = null) => {
      const rec = { chat, booking_id: b ? b.id : null, old_start: b ? b.startDate : null, lang, offers: offers ? JSON.stringify(offers) : null, status, now: iso() };
      if (row) { q.rsUpdate.run({ ...rec, id: row.id }); return row.id; }
      return Number(q.rsAdd.run(rec).lastInsertRowid);
    };
    const dry = RS.mode === 'dry';
    const fail = (reason) => {
      log('info', `перенос: передача Владу — ${reason}`, ctx);
      if (dry) { notify('alert', `DRY reschedule ${chatInfo(chat).display}: would hand off — ${reason}`); return null; }
      save('handoff');
      return handoff(lang, reason);
    };

    let found;
    try { found = await findBookings(chat, texts); } catch (e) { return fail(`Wix bookings read failed: ${e.message}`); }
    if (found.noContact) {
      log('info', 'перенос: нет телефона/почты — спрашиваем', ctx);
      if (dry) { notify('alert', `DRY reschedule ${chatInfo(chat).display}: would ask the client for phone/email`); return null; }
      save('need_contact');
      return { action: 'reply', reply: TEXT.askContact[lang], rs: true };
    }
    if (!found.list.length) return fail('reschedule request: no upcoming confirmed booking found for this client');
    if (found.list.length > 1) return fail(`reschedule request: client has ${found.list.length} upcoming bookings — which one?`);

    let b;
    try { b = await wix.getBooking(found.list[0].id); } catch (e) { return fail(`Wix booking read failed: ${e.message}`); }
    if (!b || b.status !== 'CONFIRMED' || !(Date.parse(b.startDate) > now())) return fail(`reschedule request: booking is ${b ? b.status : 'gone'}`);
    const startMs = Date.parse(b.startDate);
    if (!b.serviceId) return fail('reschedule request: booking has no service id');

    let slots;
    try {
      slots = await wix.listFreeSlots({
        serviceId: b.serviceId, timeZone: tz, addOnIds: b.addOnIds || [],
        fromLocal: localIso(now() + RS.leadMin * 60e3, tz), toLocal: `${T.addDays(T.parts(new Date(now()), tz).ymd, RS.searchDays)}T23:59:00`,
      });
    } catch (e) { return fail(`Wix free slots read failed: ${e.message}`); }
    const offers = pickOffers(slots, { nowMs: now(), currentStartMs: startMs, leadMin: RS.leadMin, gapMin: RS.gapMin, n: RS.offerN, tz });
    if (!offers.length) return fail(`reschedule request: no free slots of "${b.service || b.serviceId}" in the next ${RS.searchDays} days`);

    const late = startMs - now() < cfg.RESCHEDULE_CUTOFF_H * 3600e3;
    const ws = offers.map((o) => when(o.startIso, lang, tz));
    log('info', `перенос: бронь ${b.id}, ${late ? '< 24 ч → варианты, подтверждает Влад' : '≥ 24 ч → ссылка самопереноса'}; варианты ${offers.map((o) => o.localStart).join(', ')}`, ctx);
    if (dry) {
      notify('alert', `DRY reschedule ${chatInfo(chat).display}: booking ${when(b.startDate, 'en', tz)} (${b.service || 'session'}), ${late ? '< 24 h — would offer options and ask you to confirm' : '>= 24 h — would send the self-reschedule link'}: ${offers.map((o) => when(o.startIso, 'en', tz)).join(' / ')}`);
      return null;
    }
    if (!late) {
      const code = crypto.randomBytes(16).toString('base64url');
      q.linkAdd.run(code, b.id, lang, iso());
      save('link', b, offers);
      return { action: 'reply', reply: TEXT.link[lang](ws.join(', '), `${cfg.PUBLIC_URL}/b/${code}`), rs: true };
    }
    save('offered', b, offers);
    return { action: 'reply', reply: TEXT.offered[lang](ws.map((w, i) => `${i + 1}) ${w}`).join('\n')), rs: true };
  }

  // клиент выбрал вариант (< 24 ч) → запрос Владу с кнопкой; клиенту — «передали», НЕ «перенесли»
  async function choose(chat, row, offer) {
    if (q.rsChoose.run(JSON.stringify(offer), iso(), row.id).changes === 0) return null;
    const ci = chatInfo(chat);
    const lang = row.lang;
    log('info', `перенос: клиент выбрал ${offer.localStart} — запрос Владу`, { kind: 'reschedule', phone: chat, ref: String(row.id) });
    await notify('reschedule', {
      phone: ci.display, channel: ci.label, chatUrl: ci.chatUrl,
      oldWhen: when(row.old_start, 'en', tz), newWhen: when(offer.startIso, 'en', tz),
      hoursLeft: Math.max(0, Math.round((Date.parse(row.old_start) - now()) / 360e3) / 10), link: confirmLink(row.id),
    });
    return { action: 'reply', reply: TEXT.requested[lang](when(offer.startIso, lang, tz)), rs: true };
  }

  /**
   * Кнопка Влада на странице /rs/<id>. action: 'confirm' | 'decline'.
   * confirm: бронь та же и CONFIRMED, слот ещё свободен → Wix Reschedule Booking → ответ Wix с новым временем →
   * только тогда клиенту «перенесли». Любая ошибка — клиенту ничего, Владу сообщение.
   */
  async function decide(id, action, sendTo) {
    const row = q.rsGet.get(Number(id));
    if (!row) return { ok: false, error: 'request not found' };
    const ctx = { kind: 'reschedule', phone: row.chat, ref: String(row.id) };
    if (action === 'decline') {
      if (q.rsClaim.run('declined', iso(), row.id).changes === 0) return { ok: false, error: `already ${row.status}` };
      log('info', 'перенос: Влад отклонил — клиенту ничего (Влад отвечает сам)', ctx);
      return { ok: true, status: 'declined' };
    }
    if (action !== 'confirm') return { ok: false, error: 'bad action' };
    if (RS.mode === 'off') return { ok: false, error: 'RESCHEDULE_SLOTS=off' };
    if (now() - Date.parse(row.updated_at) > ttlMs()) { q.rsClaim.run('expired', iso(), row.id); return { ok: false, error: 'request expired — reply to the client manually' }; }
    if (q.rsClaim.run('confirming', iso(), row.id).changes === 0) return { ok: false, error: `already ${row.status}` };
    const failed = async (why) => {
      q.rsSet.run('failed', String(why).slice(0, 300), iso(), row.id);
      log('warn', `перенос НЕ выполнен: ${why}`, ctx);
      await notify('alert', `Reschedule NOT done (${chatInfo(row.chat).display}): ${why}. The client was told nothing — reply manually.`);
      return { ok: false, error: why };
    };
    const slot = JSON.parse(row.chosen || 'null');
    if (!slot) return failed('no chosen slot');

    let b;
    try { b = await wix.getBooking(row.booking_id); } catch (e) { return failed(`Wix read failed: ${e.message}`); }
    if (!b || b.status !== 'CONFIRMED') return failed(`booking is ${b ? b.status : 'gone'}`);
    if (Date.parse(b.startDate) !== Date.parse(row.old_start)) return failed('booking time changed since the request');
    // слот всё ещё свободен?
    try {
      const fresh = await wix.listFreeSlots({ serviceId: b.serviceId, timeZone: tz, addOnIds: b.addOnIds || [], fromLocal: slot.localStart, toLocal: slot.localEnd });
      if (!fresh.some((s) => s.localStart === slot.localStart)) return failed(`slot ${slot.localStart} is no longer free`);
    } catch (e) { return failed(`Wix free slots read failed: ${e.message}`); }

    if (RS.mode === 'dry') {
      q.rsSet.run('dry', 'dry: Wix not changed', iso(), row.id);
      log('info', `DRY перенос: в Wix перенесли бы ${b.id} на ${slot.localStart}`, ctx);
      return { ok: true, status: 'dry' };
    }
    let nb;
    try {
      nb = await wix.rescheduleBooking({
        bookingId: b.id, revision: b.revision, totalParticipants: b.totalParticipants,
        slot: { serviceId: slot.serviceId || b.serviceId, scheduleId: slot.scheduleId, startDate: slot.startIso, endDate: slot.endIso, timezone: tz,
          location: slot.location && slot.location.id ? { id: slot.location.id, locationType: slot.location.locationType === 'BUSINESS' ? 'OWNER_BUSINESS' : (slot.location.locationType || 'OWNER_BUSINESS') } : undefined },
      });
    } catch (e) { return failed(`Wix reschedule failed: ${e.message}`); }
    // Wix подтвердил? — в ответе бронь с новым временем; иначе перечитываем
    let ok = nb && Date.parse(nb.startDate) === Date.parse(slot.startIso);
    if (!ok) { try { const again = await wix.getBooking(b.id); ok = again && Date.parse(again.startDate) === Date.parse(slot.startIso); } catch { ok = false; } }
    if (!ok) return failed('Wix did not confirm the new time (check the booking in Wix)');

    q.rsSet.run('done', null, iso(), row.id);
    log('info', `перенос выполнен в Wix: ${b.id} → ${slot.localStart}`, ctx);
    const text = TEXT.done[row.lang](when(slot.startIso, row.lang, tz));
    let sent = true;
    try { await sendTo(row.chat, text, 'перенос подтверждён Wix', 'rs'); } catch (e) {
      sent = false;
      log('warn', `перенос: сообщение клиенту не ушло: ${e.message}`, ctx);
    }
    await notify('alert', `Reschedule done in Wix (${chatInfo(row.chat).display}): ${when(slot.startIso, 'en', tz)}. ${sent ? 'Client notified in chat.' : 'Chat message NOT sent (window closed?) — Wix sends its own email; write to the client.'}`);
    return { ok: true, status: 'done', clientNotified: sent };
  }

  function view(id) {
    const row = q.rsGet.get(Number(id));
    if (!row) return null;
    const chosen = JSON.parse(row.chosen || 'null');
    return { ...row, display: chatInfo(row.chat).display, oldWhen: row.old_start ? when(row.old_start, 'en', tz) : '—', newWhen: chosen ? when(chosen.startIso, 'en', tz) : '—', mode: RS.mode };
  }

  const checkLink = (id, e, s, checkSig) => checkSig(`rs.${id}.${e}`, e, s);

  return { onBatch, decide, view, confirmLink, checkLink, mode: () => RS.mode };
}

module.exports = { createReschedule, isRescheduleRequest, parseChoice, pickOffers, langOf, extractContacts, TEXT };
