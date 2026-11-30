// Ядро: постановка в очередь, проверки, отправка, напоминания, вебхук, стоп-лист, задел под ИИ.
const crypto = require('crypto');
const { toE164, mask } = require('./phone');
const { KINDS, render, pickLang, langFromName } = require('./templates');
const T = require('./time');
const { isNotOnWhatsApp } = require('./providers');
const ai = require('./ai');

const STOP_WORDS = new Set(['stop', 'unsubscribe', 'הסר', 'הסרה', 'להסיר', 'стоп', 'отписаться', 'отписка', 'отписать']);
const STOP_REPLY = {
  he: 'הוסרתם מרשימת ההודעות של AVA. לא נשלח לכם יותר הודעות אוטומטיות בוואטסאפ.',
  en: "You've been unsubscribed. AVA won't send you automatic WhatsApp messages anymore.",
  ru: 'Вы отписаны. AVA больше не будет присылать вам автоматические сообщения в WhatsApp.',
};

function isStop(text) {
  const t = String(text || '').toLowerCase().replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  return STOP_WORDS.has(t);
}

function createService({ cfg, store, provider, wix, now = () => Date.now(), notifier = null }) {
  const { q } = store;
  const iso = (t = now()) => new Date(t).toISOString();
  const allowlist = new Set(cfg.TEST_ALLOWLIST.map((p) => toE164(p)).filter(Boolean));
  const timeOpts = (marketing = false, anyHour = false) => ({
    tz: cfg.TIMEZONE, quietStart: cfg.QUIET_START, quietEnd: cfg.QUIET_END, blockDates: cfg.BLOCK_DATES, marketing, anyHour,
  });
  const optsFor = (def) => timeOpts(def.category === 'MARKETING', !!def.instant);

  function log(level, msg, { kind = null, ref = null, phone = null, data = null } = {}) {
    q.event.run(iso(), level, kind, ref, phone ? mask(phone) : null, msg, data ? JSON.stringify(data) : null);
    const line = `[wa] ${level} ${kind || ''}${ref ? ':' + ref : ''} ${phone ? mask(phone) : ''} ${msg}`;
    if (level === 'error') console.error(line); else console.log(line);
  }

  const kindOn = (kind) => cfg.KINDS.includes(kind);

  // Общие проверки «можно ли писать этому номеру» — и при постановке, и перед самой отправкой
  function gate(kind, phone) {
    if (cfg.MODE === 'off') return 'режим off';
    if (!kindOn(kind)) return `вид ${kind} выключен (WA_KINDS)`;
    if (q.stopGet.get(phone)) return 'стоп-лист';
    if (q.badGet.get(phone)) return 'номер не в WhatsApp (пометка)';
    if (cfg.MODE === 'test' && !allowlist.has(phone)) return 'blocked by test mode (нет в WA_TEST_ALLOWLIST)';
    return null;
  }

  /**
   * Поставить сообщение в очередь.
   * job: { kind, ref, phone (любой формат), country?, lang, vars, sendAt? (ISO), meta? }
   * → { ok, status, reason?, key?, sendAt? }
   */
  function enqueue(job) {
    const def = KINDS[job.kind];
    if (!def) return { ok: false, status: 'error', reason: `неизвестный вид ${job.kind}` };
    if (!job.ref) return { ok: false, status: 'error', reason: 'нет ref' };
    const ctx = { kind: job.kind, ref: job.ref };

    const phone = toE164(job.phone, job.country || 'IL');
    if (!phone) { log('info', 'пропуск: нет телефона или неверный формат', ctx); return { ok: true, status: 'skipped', reason: 'no phone' }; }
    ctx.phone = phone;

    const why = gate(job.kind, phone);
    if (why) { log('info', `пропуск: ${why}`, ctx); return { ok: true, status: 'skipped', reason: why }; }

    const lang = ['he', 'en', 'ru'].includes(job.lang) ? job.lang : cfg.DEFAULT_LANG;
    let built;
    try { built = def.build(job.vars || {}, lang, cfg.TIMEZONE); } catch (e) {
      log('warn', `пропуск: ${e.message}`, ctx); return { ok: false, status: 'error', reason: e.message };
    }

    const sendAt = T.nextAllowed(new Date(job.sendAt || now()), optsFor(def));
    const dry = cfg.MODE === 'dry';
    const key = `${dry ? 'dry|' : ''}${job.kind}:${job.ref}`;
    const template = built.template || def.template;
    const row = {
      key, kind: job.kind, ref: job.ref, phone, lang, template,
      params: JSON.stringify(built.params), button: built.button, meta: job.meta ? JSON.stringify(job.meta) : null,
      status: dry ? 'dry' : 'scheduled', send_at: sendAt.toISOString(), now: iso(),
    };
    // Ключ дублей пишется ДО отправки: повтор от Wix, рестарт или двойной вызов второй раз не пошлют
    const ins = q.insertSend.run(row);
    if (ins.changes === 0) {
      log('info', 'дубль: уже есть', ctx);
      return { ok: true, status: 'duplicate', key };
    }
    const preview = render(template, lang, built.params);
    log('info', dry ? `DRY: ушло бы ${sendAt.toISOString()} шаблон ${template}/${lang}` : `в очереди на ${sendAt.toISOString()}`,
      { ...ctx, data: { preview, button: built.button } });
    if (!dry && sendAt.getTime() <= now()) setImmediate(() => processDue().catch((e) => log('error', `processDue: ${e.message}`)));
    return { ok: true, status: row.status, key, sendAt: row.send_at };
  }

  // ---------- проверка «бронь всё ещё актуальна» перед отправкой ----------
  const verifiers = {
    async reminder(row) {
      const meta = JSON.parse(row.meta || '{}');
      const b = await wix.getBooking(meta.bookingId);
      if (!b) return 'бронь не найдена';
      if (b.status !== 'CONFIRMED') return `бронь ${b.status}`;
      if (b.startDate !== meta.startDate) return 'время брони изменилось (stale)';
      if (Date.parse(b.startDate) <= now()) return 'сессия уже началась';
      if (b.attendance === 'NOT_ATTENDED') return 'no-show';
      if (b.contactId) {
        const c = await wix.getContact(b.contactId);
        if (c && c.labels.includes(cfg.NO_SHOW_LABEL)) return 'метка no-show';
      }
      return null;
    },
    // Подтверждение брони: перед отправкой бронь CONFIRMED (оплачена/подтверждена), не прошла и время то же.
    // Бронь ещё CREATED (онлайн-оплата идёт) — ждём до meta.waitUntil, перепроверяя каждые CONFIRM_POLL_MIN.
    async confirm(row) {
      const meta = JSON.parse(row.meta || '{}');
      const b = await wix.getBooking(meta.bookingId);
      if (!b) return 'бронь не найдена';
      if (b.status === 'CREATED' && meta.waitUntil) {
        if (now() < Date.parse(meta.waitUntil)) return { retryAt: now() + cfg.CONFIRM_POLL_MIN * 60e3, why: 'ждём оплату (бронь CREATED)' };
        return `бронь так и не оплачена за ${cfg.CONFIRM_WAIT_MIN} мин (CREATED) — брошенный чекаут`;
      }
      if (b.status !== 'CONFIRMED') return `бронь ${b.status}`;
      if (b.startDate !== meta.startDate) return 'время брони изменилось (stale) — Wix сам пришлёт письмо о переносе';
      const start = Date.parse(b.startDate);
      if (start <= now()) return 'сессия уже началась';
      return null;
    },
  };

  // Поздняя бронь: создана меньше чем за 24 ч до сессии → момент «за 24 ч» уже в прошлом, напоминание не нужно —
  // клиент только что получил подтверждение. Дата создания — из Wix (createdDate); если её нет — по нашей записи
  // подтверждения на это же время, поставленной позже «начало − 24 ч».
  function bookedLate(b, start) {
    const created = Date.parse(b.createdDate || '');
    if (created) return start - created < 24 * 3600e3;
    const c = q.getSendByKey.get(`${cfg.MODE === 'dry' ? 'dry|' : ''}confirm:${b.id}`);
    if (!c || JSON.parse(c.meta || '{}').startDate !== b.startDate) return false;
    return Date.parse(c.created_at) > start - 24 * 3600e3;
  }

  let busy = false;
  async function processDue() {
    if (busy) return 0;
    busy = true;
    let sent = 0;
    try {
      for (const row of q.due.all(iso())) {
        const ctx = { kind: row.kind, ref: row.ref, phone: row.phone };
        const def = KINDS[row.kind];
        // режим, вид, стоп-лист, allowlist могли поменяться после постановки
        const why = gate(row.kind, row.phone);
        if (why) {
          if (why.startsWith('вид') || why === 'режим off') continue; // ждём включения, не отменяем
          q.setStatus.run('cancelled', why, iso(), row.id); log('info', `отменено: ${why}`, ctx); continue;
        }
        const allowedAt = T.nextAllowed(new Date(now()), optsFor(def));
        if (allowedAt.getTime() > now()) { q.reschedule.run(allowedAt.toISOString(), 'тихие часы', iso(), row.id); continue; }

        if (verifiers[row.kind]) {
          let bad;
          try { bad = await verifiers[row.kind](row); } catch (e) {
            if (row.attempts >= 3) { q.setStatus.run('failed', `проверка Wix: ${e.message}`, iso(), row.id); log('error', `не отправлено: Wix недоступен: ${e.message}`, ctx); }
            else { store.db.prepare('UPDATE sends SET attempts=attempts+1, send_at=?, error=? WHERE id=?').run(iso(now() + 10 * 60e3), e.message, row.id); }
            continue;
          }
          if (bad && typeof bad === 'object' && bad.retryAt) { // подтверждение: бронь ещё не оплачена — перепроверим позже
            q.reschedule.run(iso(bad.retryAt), bad.why, iso(), row.id);
            continue;
          } else if (bad) {
            q.setStatus.run(bad.includes('stale') ? 'stale' : 'cancelled', bad, iso(), row.id);
            log('info', `отменено перед отправкой: ${bad}`, ctx);
            continue;
          }
        }

        if (q.claim.run(iso(), row.id).changes === 0) continue; // кто-то уже взял
        try {
          const code = cfg.LANG_CODES[row.lang] || row.lang;
          const r = await provider.sendTemplate(row.phone, row.template, code, JSON.parse(row.params), row.button);
          q.markSent.run(r.id, iso(), row.id);
          q.chatUpsert.run({ phone: row.phone, inb: null, echo: null, out: iso() });
          log('info', `отправлено (${provider.name} id ${r.id})`, ctx);
          sent++;
        } catch (e) {
          // без автоповторов: лучше не дойти, чем прийти дважды; email всё равно ушёл
          q.setStatus.run('failed', String(e.message).slice(0, 300), iso(), row.id);
          if (e.permanent) { q.badAdd.run(row.phone, e.code || '', String(e.detail || e.message).slice(0, 200), iso()); log('warn', 'номер не в WhatsApp — помечен, больше не пишем', ctx); }
          log('error', `ошибка отправки: ${e.message}`, ctx);
        }
      }
    } finally { busy = false; }
    return sent;
  }

  // ---------- напоминание за 24 ч ----------
  async function planReminder(b, source) {
    const ctx = { kind: 'reminder', ref: b.id };
    if (!b || !b.id) return { ok: false, status: 'error', reason: 'нет брони' };
    if (b.status !== 'CONFIRMED') { log('info', `пропуск: бронь ${b.status} (${source})`, ctx); return { ok: true, status: 'skipped', reason: `booking ${b.status}` }; }
    const start = Date.parse(b.startDate);
    if (!start || start <= now()) { log('info', `пропуск: сессия в прошлом (${source})`, ctx); return { ok: true, status: 'skipped', reason: 'past' }; }
    if (b.attendance === 'NOT_ATTENDED') { log('info', 'пропуск: no-show', ctx); return { ok: true, status: 'skipped', reason: 'no-show' }; }

    const who = await whoFor(b, ctx);
    if (who.contact && who.contact.labels.includes(cfg.NO_SHOW_LABEL)) { log('info', 'пропуск: метка no-show', ctx); return { ok: true, status: 'skipped', reason: 'no-show label' }; }
    const { phone, country, name, lang } = who;

    // отправка — когда Wix сам шлёт письмо «завтра» (start − 24 ч), но не раньше «сейчас» и только в разрешённые часы
    const want = Math.max(start - 24 * 3600e3, now());
    const sendAt = T.nextAllowed(new Date(want), timeOpts(false));
    if (sendAt.getTime() > start - 30 * 60e3) { log('info', 'пропуск: слишком поздно для напоминания', ctx); return { ok: true, status: 'skipped', reason: 'too late' }; }
    // в тексте «מחר / tomorrow / завтра»: если сообщение уйдёт в день сессии — не шлём (фикс 29.11 остаётся)
    const sendDay = T.parts(sendAt, cfg.TIMEZONE).ymd;
    if (T.addDays(sendDay, 1) !== T.parts(new Date(start), cfg.TIMEZONE).ymd) { log('info', 'пропуск: сессия не завтра относительно отправки', ctx); return { ok: true, status: 'skipped', reason: 'not tomorrow' }; }
    // бронь сделана меньше чем за 24 ч до сессии — «за 24 ч» уже прошло, клиенту хватит подтверждения (решение 30.11)
    if (bookedLate(b, start)) { log('info', 'пропуск: бронь сделана < 24 ч до сессии — только подтверждение', ctx); return { ok: true, status: 'skipped', reason: 'booked late' }; }

    return enqueue({
      kind: 'reminder', ref: `${b.id}:${b.startDate}`, phone, country, lang,
      vars: { name, start: b.startDate }, sendAt: sendAt.toISOString(),
      meta: { bookingId: b.id, startDate: b.startDate, source },
    });
  }

  // телефон, страна, имя, язык брони — общее для напоминания и подтверждения
  async function whoFor(b, ctx) {
    let contact = null;
    try { contact = b.contactId ? await wix.getContact(b.contactId) : null; } catch (e) { log('warn', `контакт не прочитан: ${e.message}`, ctx); }
    const name = [b.firstName, b.lastName].filter(Boolean).join(' ');
    return {
      contact,
      phone: b.phone || contact?.phone || '',
      country: b.phone ? b.countryCode : (contact?.phoneCountry || 'IL'),
      name,
      lang: pickLang(contact?.locale, b.language) || langFromName(name) || cfg.DEFAULT_LANG,
    };
  }

  // ---------- подтверждение брони (Wix «Thanks for booking!» b2a6b0b6 → /wa/wix?kind=confirm) ----------
  // Решение Влада 30.11.2026: всегда один шаблон ava_booking_confirmed (с кнопкой переноса), сразу — без тихих часов.
  // Уходит только по брони CONFIRMED. Если Wix позвал, пока бронь CREATED (онлайн-оплата не завершена), — ставим
  // в очередь «ждём оплату»: перед отправкой бронь перечитывается, пока не станет CONFIRMED (или не истечёт CONFIRM_WAIT_MIN).
  async function planConfirm(b, source) {
    if (!b || !b.id) return { ok: false, status: 'error', reason: 'нет брони' };
    const ctx = { kind: 'confirm', ref: b.id };
    const awaitPay = b.status === 'CREATED' && cfg.MODE !== 'dry';
    if (b.status !== 'CONFIRMED' && !awaitPay) { log('info', `пропуск: бронь ${b.status} (${source})`, ctx); return { ok: true, status: 'skipped', reason: `booking ${b.status}` }; }
    const start = Date.parse(b.startDate);
    if (!start || start <= now()) { log('info', `пропуск: сессия в прошлом (${source})`, ctx); return { ok: true, status: 'skipped', reason: 'past' }; }
    if (start - now() < 30 * 60e3) { log('info', 'пропуск: слишком поздно для подтверждения', ctx); return { ok: true, status: 'skipped', reason: 'too late' }; }

    const { phone, country, name, lang } = await whoFor(b, ctx);
    const code = crypto.randomBytes(16).toString('base64url'); // 22 знака
    const sendAt = awaitPay ? now() + cfg.CONFIRM_POLL_MIN * 60e3 : now();
    const meta = { bookingId: b.id, startDate: b.startDate, source };
    if (awaitPay) { meta.waitUntil = iso(now() + cfg.CONFIRM_WAIT_MIN * 60e3); log('info', `бронь CREATED — ждём оплату до ${meta.waitUntil}`, ctx); }

    const r = enqueue({
      kind: 'confirm', ref: b.id, phone, country, lang,
      vars: { name, start: b.startDate, code }, sendAt: iso(sendAt), meta,
    });
    if (r.status === 'scheduled' || r.status === 'dry') q.linkAdd.run(code, b.id, lang, iso());
    return r;
  }

  async function handleWixConfirm(bookingId) {
    const b = await wix.getBooking(bookingId);
    if (!b) { log('warn', 'бронь не найдена в Wix', { kind: 'confirm', ref: bookingId }); return { ok: true, status: 'skipped', reason: 'booking not found' }; }
    return planConfirm(b, 'wix');
  }

  /**
   * Кнопка «выбрать новое время»: /b/<code>. Ссылка строится в момент нажатия — по свежей брони.
   * Как в системном письме Wix «Booking confirmed» (кнопка Manage Booking, проверено по письму 8.10.2026):
   *   https://www.managewixbooking.com/booking/<токен>?locale=&language=&msid=<siteId>&rescheduleUrl=<сайт>/booking-calendar/<слаг>?bookingId=<id>
   * → { url } для редиректа или { page: 'late'|'inactive'|'chat'|'notfound', lang }.
   */
  async function resolveReschedule(code) {
    const link = q.linkGet.get(String(code || ''));
    if (!link) return { page: 'notfound', lang: cfg.DEFAULT_LANG };
    const { lang } = link;
    const ctx = { kind: 'confirm', ref: link.booking_id };
    const done = (res, target) => { q.linkClick.run(iso(), target, link.code); log('info', `кнопка переноса → ${target}`, ctx); return { ...res, lang }; };
    let b;
    try { b = await wix.getBooking(link.booking_id); } catch (e) { log('warn', `перенос: Wix недоступен: ${e.message}`, ctx); return done({ page: 'chat' }, 'chat (Wix недоступен)'); }
    if (!b || b.status !== 'CONFIRMED' || Date.parse(b.startDate) <= now()) return done({ page: 'inactive' }, `inactive (${b ? b.status : 'нет брони'})`);
    if (Date.parse(b.startDate) - now() < cfg.RESCHEDULE_CUTOFF_H * 3600e3) return done({ page: 'late' }, 'late (< 24 ч)');

    const prefix = lang === 'en' ? '' : `/${lang}`;
    let slug = null;
    try { slug = await wix.getServiceSlug(b.serviceId); } catch (e) { log('warn', `перенос: слаг услуги не прочитан: ${e.message}`, ctx); }
    const calendar = slug ? `${cfg.SITE_URL}${prefix}/booking-calendar/${encodeURIComponent(slug)}?bookingId=${encodeURIComponent(b.id)}` : null;
    try {
      const token = await wix.getAnonymousToken(b.id);
      if (calendar) {
        const qs = new URLSearchParams({ locale: lang, language: lang, msid: cfg.WIX.siteId, rescheduleUrl: calendar });
        return done({ url: `https://www.managewixbooking.com/booking/${encodeURIComponent(token)}?${qs}` }, 'manage');
      }
    } catch (e) { log('warn', `перенос: токен Wix не получен: ${e.message}`, ctx); }
    if (calendar) return done({ url: calendar }, 'calendar');
    return done({ page: 'chat' }, 'chat (нет слага услуги)');
  }

  async function handleWixReminder(bookingId) {
    const b = await wix.getBooking(bookingId);
    if (!b) { log('warn', 'бронь не найдена в Wix', { kind: 'reminder', ref: bookingId }); return { ok: true, status: 'skipped', reason: 'booking not found' }; }
    return planReminder(b, 'wix');
  }

  // Ночная сверка: брони на завтра без напоминания → поставить (дубли отсеет ключ)
  async function reconcile() {
    q.kvSet.run('reconcile_try', iso());
    const today = T.parts(new Date(now()), cfg.TIMEZONE).ymd;
    const tomorrow = T.addDays(today, 1);
    const from = T.localToUtc(tomorrow, 0, 0, cfg.TIMEZONE).toISOString();
    const to = T.localToUtc(T.addDays(tomorrow, 1), 0, 0, cfg.TIMEZONE).toISOString();
    const list = await wix.bookingsBetween(from, to);
    const res = { total: list.length, queued: 0, duplicate: 0, skipped: 0, error: 0 };
    for (const b of list) {
      try {
        const r = await planReminder(b, 'reconcile');
        if (r.status === 'scheduled' || r.status === 'dry') res.queued++;
        else if (r.status === 'duplicate') res.duplicate++;
        else if (r.status === 'skipped') res.skipped++;
        else res.error++;
      } catch (e) { res.error++; log('error', `сверка: ${e.message}`, { kind: 'reminder', ref: b.id }); }
    }
    log('info', `сверка ${tomorrow}: ${JSON.stringify(res)}`);
    q.kvSet.run('last_reconcile', today);
    return res;
  }

  function reconcileDue() {
    const p = T.parts(new Date(now()), cfg.TIMEZONE);
    if (p.min < T.hm(cfg.RECONCILE_AT)) return false;
    if ((q.kvGet.get('last_reconcile') || {}).v === p.ymd) return false;
    const lastTry = (q.kvGet.get('reconcile_try') || {}).v;
    return !lastTry || now() - Date.parse(lastTry) > 15 * 60e3; // при сбое Wix — повтор не чаще раза в 15 мин
  }

  // ---------- 24-часовое окно и свободный текст ----------
  function windowOpen(phone) {
    const c = q.chatGet.get(phone);
    return Boolean(c && c.last_inbound_at && now() - Date.parse(c.last_inbound_at) < 24 * 3600e3);
  }

  async function sendText(phone, text, why) {
    if (!windowOpen(phone)) throw new Error('24-часовое окно закрыто: свободный текст нельзя, только шаблон');
    if (cfg.MODE === 'dry' || cfg.MODE === 'off') { log('info', `DRY текст (${why}): ${text.slice(0, 80)}`, { phone }); return null; }
    if (cfg.MODE === 'test' && !allowlist.has(phone)) { log('info', `текст не отправлен: blocked by test mode (${why})`, { phone }); return null; }
    const r = await provider.sendText(phone, text);
    q.chatUpsert.run({ phone, inb: null, echo: null, out: iso() });
    log('info', `текст отправлен (${why})`, { phone });
    return r;
  }

  const humanActive = (phone) => {
    const c = q.chatGet.get(phone);
    return Boolean(c && c.last_echo_at && now() - Date.parse(c.last_echo_at) < cfg.HUMAN_SILENCE_HOURS * 3600e3);
  };

  // ---------- вебхук ----------
  async function handleEvents(events) {
    const out = [];
    for (const ev of events) {
      if (ev.id && q.seen.run(ev.id, iso()).changes === 0) { out.push('dup'); continue; } // повтор от провайдера
      const phone = ev.phone ? toE164(ev.phone) : null;
      if (ev.type === 'status') {
        const row = ev.messageId ? q.byProvider.get(ev.messageId) : null;
        const err = ev.errors && ev.errors.length ? JSON.stringify(ev.errors).slice(0, 300) : null;
        if (row) {
          q.setDelivery.run(ev.status || 'unknown', err, iso(), row.id);
          if (/fail|undeliverable/i.test(ev.status || '') && isNotOnWhatsApp(ev.errors)) {
            q.badAdd.run(row.phone, (ev.errors[0] || {}).code || '', String((ev.errors[0] || {}).detail || (ev.errors[0] || {}).title || '').slice(0, 200), iso());
            log('warn', 'номер не в WhatsApp — помечен, без повторов', { kind: row.kind, ref: row.ref, phone: row.phone });
          } else if (/fail/i.test(ev.status || '')) log('warn', `не доставлено: ${err || ev.status}`, { kind: row.kind, ref: row.ref, phone: row.phone });
        }
        out.push('status');
      } else if (ev.type === 'echo') {
        if (phone) q.chatUpsert.run({ phone, inb: null, echo: ev.at || iso(), out: null });
        log('info', 'ответ из приложения (echo) — бот молчит в этом чате', { phone });
        out.push('echo');
      } else if (ev.type === 'inbound') {
        if (!phone) { out.push('noop'); continue; }
        q.chatUpsert.run({ phone, inb: ev.at || iso(), echo: null, out: null });
        if (ev.subtype) { out.push(ev.subtype); continue; } // правка / удаление сообщения клиентом
        if (isStop(ev.text)) {
          q.stopAdd.run(phone, String(ev.text).slice(0, 40), iso());
          log('warn', `стоп-лист: «${String(ev.text).slice(0, 20)}»`, { phone });
          if (cfg.STOP_CONFIRM) {
            const lang = langFromName(ev.text) || (/^stop|unsubscribe/i.test(ev.text) ? 'en' : cfg.DEFAULT_LANG);
            try { await sendText(phone, STOP_REPLY[lang] || STOP_REPLY.he, 'подтверждение отписки'); } catch (e) { log('warn', `подтверждение отписки не ушло: ${e.message}`, { phone }); }
          }
          out.push('stop');
          continue;
        }
        const id = q.inboxAdd.run(iso(), phone, String(ev.text || '').slice(0, 2000), ev.messageId || null, 'new').lastInsertRowid;
        await handleInbox(id).catch((e) => log('error', `inbox: ${e.message}`, { phone }));
        out.push('inbound');
      } else if (ev.type === 'account') {
        log('warn', `состояние аккаунта WhatsApp: ${ev.text}`);
        out.push('account');
      } else out.push('other');
    }
    return out;
  }

  // ---------- задел под ИИ-ответы (WA_AI=off по умолчанию) ----------
  async function handleInbox(id) {
    const m = q.inboxGet.get(id);
    if (!m) return;
    if (cfg.AI === 'off') return; // Влад отвечает с телефона
    if (humanActive(m.phone)) { q.inboxSet.run('human', null, `echo за последние ${cfg.HUMAN_SILENCE_HOURS} ч`, id); return; }
    const draft = await ai.draftReply({ phone: m.phone, text: m.text });
    if (!draft) { q.inboxSet.run('ai_stub', null, 'ИИ не подключён (заглушка)', id); return; }
    if (cfg.AI === 'draft') {
      if (notifier) await notifier.draftToOwner({ to: cfg.OWNER_EMAIL, phone: mask(m.phone), text: m.text, draft });
      q.inboxSet.run('drafted', draft, 'черновик Владу на email', id);
      return;
    }
    // on: перед отправкой ещё раз — не ответил ли Влад, пока думал ИИ
    if (humanActive(m.phone)) { q.inboxSet.run('human', draft, 'Влад ответил, пока готовился черновик', id); return; }
    await sendText(m.phone, draft, 'ИИ-ответ');
    q.inboxSet.run('answered', draft, null, id);
  }

  // ---------- админка ----------
  function unstop(raw) { const p = toE164(raw); if (!p) return false; q.stopDel.run(p); q.badDel.run(p); log('info', 'снят стоп-лист / пометка вручную', { phone: p }); return true; }

  function stats() {
    const since = iso(now() - 7 * 24 * 3600e3);
    const stuck = q.stuck.all(iso(now() - 10 * 60e3));
    return {
      mode: cfg.MODE, kinds: cfg.KINDS, ai: cfg.AI, provider: provider.name, providerConfigured: provider.configured(),
      allowlist: [...allowlist].map(mask), counts: q.countByStatus.all(since), stuck: stuck.length,
      stoplist: q.stopAll.all().map((r) => ({ ...r, phone: mask(r.phone) })),
      bad: q.badAll.all().map((r) => ({ ...r, phone: mask(r.phone) })),
      lastReconcile: (q.kvGet.get('last_reconcile') || {}).v || null,
    };
  }

  return { enqueue, processDue, planReminder, handleWixReminder, planConfirm, handleWixConfirm, resolveReschedule, reconcile, reconcileDue, handleEvents, handleInbox,
    sendText, windowOpen, humanActive, unstop, stats, log, isStop };
}

module.exports = { createService, isStop, STOP_REPLY };
