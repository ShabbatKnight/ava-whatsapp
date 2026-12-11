// Ядро: постановка в очередь, проверки, отправка, напоминания, вебхук, стоп-лист, задел под ИИ.
const crypto = require('crypto');
const { toE164, mask } = require('./phone');
const { KINDS, render, pickLang, langFromName } = require('./templates');
const T = require('./time');
const { isNotOnWhatsApp } = require('./providers');
const crypto2 = require('crypto');
const { guard, markNew } = require('./ai');
const { isMcKey, mcId, mcRules, CHANNEL_LABEL } = require('./manychat');
const { createMcCoins, WELCOME, WELCOME_VERSIONS, MINUTES_VERSIONS, COMBO_VERSIONS, textLang } = require('./mcCoins');
const { splitLinks } = require('./mcLinks');
const { createFunnel } = require('./funnel');
const { createPaySales, createPayLinks } = require('./paySales');
const { batchLangSwitch, LANG_NAME_RU, LANG_VERSIONS } = require('./langSwitch');
const { createLeadReporter } = require('./leadReport');
const { createMcSpot, createSpotApi } = require('./mcSpot');
const { checkRule, similar, changed, activeRuleTexts } = require('./learn');
const { createReschedule, TEXT: RS_TEXT, langOf: rsLangOf } = require('./reschedule');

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

function createService({ cfg, store, provider, wix, now = () => Date.now(), notifier = null, ai = null, manychat = null, learner = null, loyalty = null, spotApi = null, leadFetch = null, paySales = null, payLinks = null }) {
  const { q } = store;
  const iso = (t = now()) => new Date(t).toISOString();
  const allowlist = new Set(cfg.TEST_ALLOWLIST.map((p) => toE164(p)).filter(Boolean));
  const timeOpts = (marketing = false, anyHour = false) => ({
    tz: cfg.TIMEZONE, quietStart: cfg.QUIET_START, quietEnd: cfg.QUIET_END, blockDates: cfg.BLOCK_DATES, marketing, anyHour,
  });
  const optsFor = (def) => timeOpts(def.category === 'MARKETING', !!def.instant);

  function log(level, msg, { kind = null, ref = null, phone = null, data = null } = {}) {
    const who = phone ? (isMcKey(phone) ? phone : mask(phone)) : null;
    q.event.run(iso(), level, kind, ref, who, msg, data ? JSON.stringify(data) : null);
    const line = `[wa] ${level} ${kind || ''}${ref ? ':' + ref : ''} ${who || ''} ${msg}`;
    if (level === 'error') console.error(line); else console.log(line);
  }
  const MC = cfg.MC || { AI: 'off' };
  // режим ИИ для чата: WhatsApp — WA_AI (off|draft|on), ManyChat — MC_AI (off|draft|auto → on)
  const aiModeFor = (key) => (isMcKey(key) ? (MC.AI === 'auto' ? 'on' : MC.AI) : cfg.AI);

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
          q.msgAdd.run(row.phone, iso(), 'out', 'tpl', tplText(row));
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
  // аренда студии и другие услуги вне AVA: бот AVA по ним не пишет (cfg.EXCLUDED_SERVICE_IDS)
  function excludedService(b) {
    return !!(b && b.serviceId && (cfg.EXCLUDED_SERVICE_IDS || []).includes(b.serviceId));
  }

  async function planReminder(b, source) {
    const ctx = { kind: 'reminder', ref: b.id };
    if (!b || !b.id) return { ok: false, status: 'error', reason: 'нет брони' };
    if (excludedService(b)) { log('info', `пропуск: услуга вне AVA (${b.serviceId}, ${source})`, ctx); return { ok: true, status: 'skipped', reason: 'excluded service' }; }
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
    if (excludedService(b)) { log('info', `пропуск: услуга вне AVA (${b.serviceId}, ${source})`, ctx); return { ok: true, status: 'skipped', reason: 'excluded service' }; }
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

  async function sendText(phone, text, why, source = 'sys') {
    if (!windowOpen(phone)) throw new Error('24-часовое окно закрыто: свободный текст нельзя, только шаблон');
    if (cfg.MODE === 'dry' || cfg.MODE === 'off') { log('info', `DRY текст (${why}): ${text.slice(0, 80)}`, { phone }); return null; }
    if (cfg.MODE === 'test' && !allowlist.has(phone)) { log('info', `текст не отправлен: blocked by test mode (${why})`, { phone }); return null; }
    const r = await provider.sendText(phone, text);
    q.chatUpsert.run({ phone, inb: null, echo: null, out: iso() });
    q.msgAdd.run(phone, iso(), 'out', source, text);
    log('info', `текст отправлен (${why})`, { phone });
    return r;
  }

  // ManyChat (Instagram / Messenger): свободный текст только в 24-часовом окне, message_tag не используем
  async function sendMc(key, text, why, source) {
    if (!windowOpen(key)) throw new Error('24-часовое окно закрыто: в Instagram/Messenger бот писать не может');
    if (!manychat || !manychat.configured()) throw new Error('MC_API_TOKEN не задан');
    const meta = mcMeta(key);
    const ch = meta.channel || 'instagram';
    // 0.13.0, правило Влада 11.12.2026: длинных ссылок в Direct/Messenger нет — каждая https-ссылка уходит кнопкой
    const sp = splitLinks(text, textLang(text) || 'he');
    let r;
    if (sp.buttons.length && manychat.sendCard) {
      // текст с кнопками — ≤ 640 знаков (Meta); длиннее — сначала текст, затем короткое сообщение с кнопками
      if (sp.text.length > 640) { await manychat.sendText(mcId(key), ch, sp.text); r = await manychat.sendCard(mcId(key), ch, '👇', sp.buttons); } else r = await manychat.sendCard(mcId(key), ch, sp.text, sp.buttons);
    } else r = await manychat.sendText(mcId(key), ch, text);
    const logged = sp.buttons.length && manychat.sendCard ? `${sp.text}\n${sp.buttons.map((b) => `[${b.caption}] ${b.url}`).join('\n')}` : text;
    q.chatUpsert.run({ phone: key, inb: null, echo: null, out: iso() });
    q.msgAdd.run(key, iso(), 'out', source, logged);
    log('info', `ManyChat: ${sp.buttons.length ? `текст + ${sp.buttons.length} кнопк.` : 'текст'} отправлен (${why})`, { phone: key });
    return r;
  }
  const sendTo = (key, text, why, source = 'sys') => (isMcKey(key) ? sendMc(key, text, why, source) : sendText(key, text, why, source));

  // данные контакта ManyChat (имя, @username, канал) — kv mcmeta:<key>
  function mcMeta(key) {
    try { return JSON.parse((q.kvGet.get(`mcmeta:${key}`) || {}).v || '{}'); } catch { return {}; }
  }
  const silence = (key) => q.chatUpsert.run({ phone: key, inb: null, echo: iso(), out: null });

  function saveMcMeta(m) {
    const meta = { ...mcMeta(m.key), channel: m.channel, updated: iso() };
    for (const [k, v] of Object.entries({ firstName: m.firstName, lastName: m.lastName, igUsername: m.igUsername, language: m.language, liveChatUrl: m.liveChatUrl })) if (v) meta[k] = v;
    q.kvSet.run(`mcmeta:${m.key}`, JSON.stringify(meta));
    return meta;
  }

  // карточка ManyChat: текст + URL-кнопки (воронка Spot, B3). Окно 24 ч — как у sendMc. В историю — как исходящее,
  // чтобы ИИ видел контекст, когда человек ответит («כן» на A4).
  // channel — явный канал (воронка Spot шлёт в канал визита, а не в канал последнего входящего); по умолчанию — из mcmeta
  async function sendMcCard(key, text, buttons, why, source = 'spot', channel = null) {
    if (!windowOpen(key)) { const e = new Error('24-часовое окно закрыто: в Instagram/Messenger бот писать не может'); e.windowClosed = true; throw e; }
    if (!manychat || !manychat.configured()) throw new Error('MC_API_TOKEN не задан');
    const meta = mcMeta(key);
    const ch = channel || meta.channel || 'instagram';
    const r = buttons && buttons.length ? await manychat.sendCard(mcId(key), ch, text, buttons) : await manychat.sendText(mcId(key), ch, text);
    q.chatUpsert.run({ phone: key, inb: null, echo: null, out: iso() });
    q.msgAdd.run(key, iso(), 'out', source, `${text}${buttons && buttons.length ? `\n${buttons.map((b) => `[${b.caption}]`).join(' ')}` : ''}`);
    log('info', `ManyChat: карточка отправлена (${why})`, { phone: key });
    return r;
  }

  // бонусы Instagram (подписка, сторис) — server/mcCoins.js; B3 ставит воронка (server/mcSpot.js)
  // 0.10.0: аналитика воронок (версии скриптов, клики /go/, отчёт /admin/funnel, сводка в Telegram) — server/funnel.js
  // 0.10.1: + оплаты терминала pay.anivea.com (PAY_SALES_URL/PAY_SALES_TOKEN; без них — только Wix) — server/paySales.js
  const pay = paySales || createPaySales(cfg.PAY_SALES || {});
  // 0.12.0: личные ссылки бонусных минут (приветствие m1) — терминал
  const links = payLinks || createPayLinks(cfg.PAY_LINKS || {});
  const funnel = createFunnel({ cfg, q, now, log, wix, notifier, pay, links });
  const funnelSafe = (fn) => { try { return fn(); } catch (e) { log('error', `воронка: ${e.message}`); return null; } };
  const coins = createMcCoins({ cfg, q, now, log, notifier, loyalty, mcId, funnel, payLinks: links, sendMc: (...a) => sendMc(...a),
    // сторис гостя Spot (скан за 7 дней) начисляет ava-spot-server по почте гостя
    isSpotGuest: (key) => spot.recentScan(key), spotStory: (mc) => spotStatusApi.story(mc) });
  // воронка A «гость Spot через Instagram» + B3 — server/mcSpot.js
  const spotStatusApi = spotApi || createSpotApi({ url: (MC.spot || {}).url, token: cfg.INTERNAL_TOKEN });
  const spot = createMcSpot({ cfg, q, now, log, notifier, spotApi: spotStatusApi,
    send: (key, text, buttons, why, channel) => sendMcCard(key, text, buttons, why, 'spot', channel),
    humanActive: (key) => humanActive(key), isStop, mcMeta });

  // «человек сам написал» → Spot метит гостя «Ads: Lead» (0.8.2, SPOT_LEAD_REPORT) — server/leadReport.js
  const lead = createLeadReporter({ cfg, q, now, log, ...(leadFetch ? { fetchImpl: leadFetch } : {}) });
  function reportLead(p) {
    try { const r = lead.report(p); if (r && r.done) r.done.catch(() => {}); return r; } catch (e) { log('error', `lead: ${e.message}`); return null; }
  }

  // ---------- ManyChat: новый подписчик (/mc/follow) ----------
  // Синхронно: ManyChat ждёт текст приветствия в ответе External Request (Response mapping → поле ava_welcome).
  function handleMcFollow(m) {
    const meta = saveMcMeta(m);
    // гость Spot (spot_ig < MC_SPOT_IG_DAYS): его подарок — SPOT50; приветствие и коины за подписку — нет
    if (spot.recentScan(m.key)) {
      coins.markWelcomeSuppressed(m.key); // и после 7 дней повторная подписка не получит B1
      log('info', 'ManyChat follow: гость Spot (spot_ig) — приветствие не шлём', { phone: m.key });
      return { welcome: '', skip: true };
    }
    return coins.onFollow(m.key, meta);
  }

  // ---------- воронка Spot: входы ----------
  // scan/click — действие человека в Direct (Ref-ссылка, нажатие кнопки): открывают окно 24 ч
  function handleSpotScan(m) {
    saveMcMeta(m);
    if (MC.spot && MC.spot.mode !== 'off') q.chatUpsert.run({ phone: m.key, inb: iso(), echo: null, out: null });
    return spot.onScan(m);
  }
  function handleSpotClick(m) {
    saveMcMeta(m);
    if (MC.spot && MC.spot.mode !== 'off') q.chatUpsert.run({ phone: m.key, inb: iso(), echo: null, out: null });
    return spot.onClick(m);
  }
  const handleSpotRegistered = (body) => spot.onRegistered(body);
  const processSpotDue = () => spot.processDue();

  // ---------- ManyChat: отметка в сторис (/mc/story) ----------
  // Отметка — сообщение клиента: окно 24 ч открыто, отвечаем через ManyChat API. Текст (last_input_text) не читаем — он может быть старым.
  function handleMcStory(m) {
    const meta = saveMcMeta(m);
    q.chatUpsert.run({ phone: m.key, inb: iso(), echo: null, out: null });
    q.msgAdd.run(m.key, iso(), 'in', 'story', '[отметка AVA в сторис]');
    // 0.10.0: версия ответа на сторис и учёт в воронке (ссылки в ответе нет — клики не считаются)
    const ver = funnelSafe(() => funnel.pickVersion('story', m.key)) || 'v1';
    funnelSafe(() => funnel.record({ script: 'story', key: m.key, version: ver, lang: null, target: null }));
    return coins.onStory(m.key, meta, ver);
  }

  // ---------- вход ManyChat: /mc/inbound ----------
  // m — результат manychat.parseInbound. Складывает в inbox, ИИ ответит после AI_DEBOUNCE_SEC тишины.
  // Исключение — email для бонуса Instagram (контакт ждёт подарок): начисление и ответ сразу, без ИИ.
  function handleMcInbound(m) {
    const key = m.key;
    const meta = saveMcMeta(m);
    const ctx = { kind: 'mc', phone: key };
    // повтор: ManyChat не даёт id сообщения; тот же текст за MC_DUP_SEC — ретрай или повторный вызов правила, не новый вопрос
    const last = q.mcLastIn.get(key);
    if (m.text && last && last.text === m.text && now() - Date.parse(last.at) < MC.dupSec * 1000) {
      log('info', 'ManyChat: повтор того же текста — пропуск', ctx);
      return { status: 'dup' };
    }
    q.chatUpsert.run({ phone: key, inb: iso(), echo: null, out: null });
    if (m.botOff) { // поле bot_off в ManyChat (Влад ведёт диалог сам): бот молчит, DM воронки Spot отменяются
      silence(key);
      try { spot.onHandoff(key); } catch (e) { log('error', `Spot handoff (bot_off): ${e.message}`, ctx); }
    }
    q.msgAdd.run(key, iso(), 'in', null, m.text);
    // сообщение человека (не пустое, не STOP) → Spot (метка «Ads: Lead»); фоном, раз в сутки
    // channel для Spot — 'ig' для всех каналов ManyChat (контракт Spot: 'ig'|'wa'), реальный канал — в source ('ig'|'fb'|'tt')
    const leadRes = m.text && !isStop(m.text) ? reportLead({ channel: 'ig', source: m.ch || 'ig', mc: m.id, email: (q.kvGet.get(`mcemail:${key}`) || {}).v || null, at: iso() }) : null;
    let spotRes = null;
    try { spotRes = spot.onInbound(key, m.text, m.ch || 'ig'); } catch (e) { log('error', `Spot: ${e.message}`, ctx); }
    if (spotRes && spotRes.done) spotRes.done.catch(() => {});
    // ответ на предложение времени (A4 / A3+) — только черновик Владу, даже при MC_AI=auto
    const bonus = coins.onInbound(key, m.text, meta); // email для бонуса за сторис
    if (bonus && !bonus.toAi) {
      const id = q.inboxAdd.run(iso(), key, m.text, null, 'coins').lastInsertRowid;
      log('info', `ManyChat ${m.channel}: email для бонуса — без ИИ`, ctx);
      return { status: 'coins', id, done: bonus.done, lead: leadRes };
    }
    const status = aiModeFor(key) === 'off' ? 'human' : 'new';
    const id = q.inboxAdd.run(iso(), key, m.text, null, status).lastInsertRowid;
    log('info', `ManyChat ${m.channel}: входящее${status === 'human' ? ' (MC_AI=off — только сохранено)' : ''}`, ctx);
    return { status: 'stored', id, done: bonus ? bonus.done : null, lead: leadRes };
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
        if (phone) {
          q.chatUpsert.run({ phone, inb: null, echo: ev.at || iso(), out: null });
          q.msgAdd.run(phone, ev.at || iso(), 'out', 'app', String(ev.text || '').slice(0, 2000));
        }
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
        q.msgAdd.run(phone, ev.at || iso(), 'in', null, String(ev.text || '').slice(0, 2000));
        if (!ev.button) reportLead({ channel: 'wa', phone, at: ev.at || iso() }); // нажатие кнопки шаблона — не «сам написал»
        const status = cfg.AI === 'off' ? 'human' : 'new'; // new — ИИ ответит через AI_DEBOUNCE_SEC после последнего сообщения
        q.inboxAdd.run(iso(), phone, String(ev.text || '').slice(0, 2000), ev.messageId || null, status);
        out.push('inbound');
      } else if (ev.type === 'account') {
        log('warn', `состояние аккаунта WhatsApp: ${ev.text}`);
        out.push('account');
      } else out.push('other');
    }
    return out;
  }

  // ---------- ИИ-ответы ----------
  // Клиент часто пишет несколькими сообщениями подряд: ждём AI_DEBOUNCE_SEC тишины и отвечаем на всё разом.
  function tplText(row) {
    try { return `[шаблон ${row.template}] ${render(row.template, row.lang, JSON.parse(row.params)).slice(0, 400)}`; } catch { return `[шаблон ${row.template}]`; }
  }

  const ctxCache = { at: 0, list: null };
  async function upcomingFor(phone) {
    if (!ctxCache.list || now() - ctxCache.at > 10 * 60e3) {
      ctxCache.list = await wix.bookingsBetween(iso(now() - 12 * 3600e3), iso(now() + 120 * 24 * 3600e3));
      ctxCache.at = now();
    }
    return ctxCache.list.filter((b) => toE164(b.phone, b.countryCode || 'IL') === phone)
      .sort((a, b) => Date.parse(a.startDate) - Date.parse(b.startDate)).slice(0, 3);
  }

  // все ближайшие брони (кэш 10 мин, общий с upcomingFor) — для поиска записи по телефону/email (перенос, 0.9.0)
  async function upcomingAll() {
    if (!ctxCache.list || now() - ctxCache.at > 10 * 60e3) {
      ctxCache.list = await wix.bookingsBetween(iso(now() - 12 * 3600e3), iso(now() + 120 * 24 * 3600e3));
      ctxCache.at = now();
    }
    return ctxCache.list;
  }

  // «Данные из системы» для модели: время сейчас, запись клиента и ссылка переноса (если перенос онлайн ещё возможен)
  // язык, о котором клиент попросил (langSwitch); WhatsApp и ManyChat
  const langPref = (key) => { const v = (q.kvGet.get(`langpref:${key}`) || {}).v; return ['ru', 'en', 'he'].includes(v) ? v : null; };
  const lastOut = (key) => q.msgHistory.all(key, iso(now() - 7 * 24 * 3600e3), 30).find((m) => m.dir === 'out') || null;

  async function buildContext(phone) {
    if (isMcKey(phone)) return buildMcContext(phone);
    const tz = cfg.TIMEZONE;
    const lines = [`Сейчас: ${T.dayDate(iso(), 'ru', tz)} ${T.timeHM(iso(), tz)} (Израиль).`];
    if (langPref(phone)) lines.push(`Клиент попросил писать на языке: ${LANG_NAME_RU[langPref(phone)]} — отвечай только на нём, даже если пишет коротко.`);
    let name = '';
    try {
      const list = await upcomingFor(phone);
      if (!list.length) lines.push('Записей этого номера на ближайшие 4 месяца в системе не найдено (клиент мог записаться с другим номером).');
      for (const b of list) {
        name = name || b.firstName || '';
        const when = `${T.dayDate(b.startDate, 'ru', tz)} ${T.timeHM(b.startDate, tz)}`;
        let line = `Запись: ${b.service || 'съёмка'}, ${when}, статус ${b.status}${b.firstName ? `, имя ${b.firstName}` : ''}.`;
        const start = Date.parse(b.startDate);
        if (b.status === 'CONFIRMED' && start > now()) {
          if (start - now() >= cfg.RESCHEDULE_CUTOFF_H * 3600e3) {
            const code = crypto2.randomBytes(16).toString('base64url');
            q.linkAdd.run(code, b.id, cfg.DEFAULT_LANG, iso());
            line += ` Ссылка для бесплатного переноса: ${cfg.PUBLIC_URL}/b/${code}`;
          } else line += ' До съёмки меньше 24 ч — онлайн-перенос недоступен.';
        }
        lines.push(line);
      }
    } catch (e) { lines.push('Записи сейчас недоступны (ошибка чтения системы) — про запись клиента ничего не утверждай.'); log('warn', `ИИ: записи не прочитаны: ${e.message}`, { phone }); }
    return { text: lines.join('\n'), name };
  }

  // Instagram / Messenger: телефона нет — записи клиента не видны; правила канала идут в «Данные из системы»
  function buildMcContext(key) {
    const tz = cfg.TIMEZONE;
    const m = mcMeta(key);
    const label = m.channel === 'facebook' ? 'Facebook Messenger' : m.channel === 'tiktok' ? 'TikTok Direct Messages' : 'Instagram Direct';
    const who = [m.firstName && `имя ${m.firstName}${m.lastName ? ` ${m.lastName}` : ''}`, m.igUsername && `Instagram @${m.igUsername}`, m.language && `язык профиля ${m.language} (только подсказка — отвечай на языке сообщений клиента)`].filter(Boolean).join(', ');
    const lines = [`Сейчас: ${T.dayDate(iso(), 'ru', tz)} ${T.timeHM(iso(), tz)} (Израиль).`, mcRules(label, who)];
    const pref = langPref(key);
    if (pref) lines.push(`Клиент попросил писать на языке: ${LANG_NAME_RU[pref]} — отвечай только на нём, даже если пишет коротко.`);
    // клиент отвечает на приветствие B1: ссылка регистрации с IG25 на всех языках (чтобы повторить предложение на его языке)
    const ml = coins.minutesLink(key);
    if (lastOut(key) && lastOut(key).source === 'mc_welcome' && ml) {
      const wv = funnelSafe(() => funnel.lastVersion(key, 'welcome')) || 'm1';
      const combo = COMBO_VERSIONS.has(wv);
      lines.push(`Последнее сообщение студии — приветствие новому подписчику: подарок — бонусные минуты (платит за 15/30/45 минут, снимает 20/40/60), личная ссылка, предложение действует 24 часа с подписки (оплатить сейчас, записаться — в течение 3 месяцев): ${ml.url} .${combo ? ` Плюс регистрация на сайте даёт 25 AVA Coins, ими можно оплатить часть этой сессии: RU ${coins.followLink('ru', 'follow-m2')} · EN ${coins.followLink('en', 'follow-m2')} · HE ${coins.followLink('he', 'follow-m2')}.` : ' Коины IG25 этому клиенту не предлагай.'} Если клиент ответил на другом языке или без вопроса — повтори это предложение на его языке с этими же ссылками.`);
    } else if (lastOut(key) && lastOut(key).source === 'mc_welcome') {
      lines.push(`Последнее сообщение студии — приветствие новому подписчику (25 AVA Coins за регистрацию по ссылке). Если клиент ответил на другом языке или без вопроса — повтори это предложение на его языке со ссылкой: RU ${coins.followLink('ru')} · EN ${coins.followLink('en')} · HE ${coins.followLink('he')}.`);
    }
    return { text: lines.join('\n'), name: m.firstName || (m.igUsername ? `@${m.igUsername}` : '') };
  }
  // как показать чат Владу (Telegram, страница черновика)
  function chatInfo(key) {
    if (!isMcKey(key)) return { channel: 'whatsapp', label: 'WhatsApp', display: key, chatUrl: `https://wa.me/${String(key).replace(/\D/g, '')}` };
    const m = mcMeta(key);
    const ch = ['facebook', 'tiktok'].includes(m.channel) ? m.channel : 'instagram';
    const chatUrl = m.liveChatUrl || (ch === 'instagram' ? (m.igUsername ? `https://ig.me/m/${encodeURIComponent(m.igUsername)}` : 'https://www.instagram.com/direct/inbox/') : ch === 'tiktok' ? 'https://app.manychat.com/' : 'https://business.facebook.com/latest/inbox/');
    return { channel: ch, label: CHANNEL_LABEL[ch], display: m.igUsername ? `@${m.igUsername}` : key, chatUrl };
  }

  function draftLink(id) {
    const e = Math.floor(now() / 1000) + 24 * 3600;
    const s = crypto2.createHmac('sha256', cfg.ADMIN_KEY || 'no-key').update(`${id}.${e}`).digest('base64url').slice(0, 32);
    return `${cfg.PUBLIC_URL}/ai/d/${id}?e=${e}&s=${s}`;
  }
  function checkDraftLink(id, e, s) {
    if (!cfg.ADMIN_KEY || !e || !s || Number(e) * 1000 < now()) return false;
    const want = crypto2.createHmac('sha256', cfg.ADMIN_KEY).update(`${id}.${e}`).digest('base64url').slice(0, 32);
    return want.length === String(s).length && crypto2.timingSafeEqual(Buffer.from(want), Buffer.from(String(s)));
  }

  async function notify(fn, payload) {
    if (!notifier || !notifier[fn]) return;
    try { await notifier[fn](payload); } catch (e) { log('warn', `Telegram: ${e.message}`); }
  }

  async function handleAiBatch(phone) {
    const rows = q.inboxNewByPhone.all(phone);
    if (!rows.length) return null;
    const ids = rows.map((r) => r.id);
    const mark = (status, draft, note) => { for (const id of ids) q.inboxSet.run(status, draft, note, id); };
    const texts = rows.map((r) => r.text || '[вложение без текста]');
    let mode = aiModeFor(phone);
    const mc = isMcKey(phone);
    if (mode === 'off') { mark('human', null, 'ИИ выключен'); return 'off'; }
    if (humanActive(phone)) { mark('human', null, mc ? `Влад ведёт диалог (ответ/передача за последние ${cfg.HUMAN_SILENCE_HOURS} ч)` : `Влад отвечал из приложения за последние ${cfg.HUMAN_SILENCE_HOURS} ч`); return 'human'; }

    // просьба сменить язык запоминается до сборки контекста (контекст сообщает модели язык чата)
    const ls = batchLangSwitch(texts);
    if (ls.lang) { q.kvSet.run(`langpref:${phone}`, ls.lang); log('info', `язык чата → ${ls.lang} (просьба клиента)`, { phone }); }
    const { text: context, name } = await buildContext(phone);
    const ci = chatInfo(phone);
    const base = { phone: ci.display, name, texts, channel: ci.label, chatUrl: ci.chatUrl };

    // только вложения (голосовое, фото, файл) — модель их не видит
    if (rows.every((r) => !String(r.text || '').trim())) {
      const id = q.draftAdd.run(phone, iso(), 'handoff', JSON.stringify(ids), JSON.stringify(texts), '', JSON.stringify({ reason: 'вложение без текста' }), 'pending').lastInsertRowid;
      await notify('handoff', { ...base, reason: 'client sent a voice note / photo / file without text', urgency: 'normal', link: draftLink(id) });
      mark('handoff', null, 'вложение без текста');
      if (mc) await mcHandedOff(phone);
      return 'handoff';
    }
    // 0.9.1: просьба перейти на другой язык — запоминаем язык; ответ на приветствие B1 — повторяем его на этом языке (без модели)
    if (ls.lang) {
      const lo = lastOut(phone);
      if (ls.only && mc && lo && lo.source === 'mc_welcome') {
        // 0.10.0: версия ответа (lang) + версия приветствия, которое получил контакт; ссылка — /go/<token> при FUNNEL_REDIRECT=on.
        // Черновик (MC_AI=draft) учитывается как отправка только после «Send» Влада.
        const wv = funnelSafe(() => funnel.lastVersion(phone, 'welcome')) || 'v1';
        // 0.12.0: получил m1 — повторяем ту же личную ссылку бонусных минут (новую не создаём)
        const ml = MINUTES_VERSIONS.has(wv) ? coins.minutesLink(phone) : null;
        let link = ml ? ml.url : coins.followLink(ls.lang); let funnelId = null;
        const lv = funnelSafe(() => funnel.pickVersion('lang', phone)) || 'v1';
        const rec = funnelSafe(() => funnel.record({ script: 'lang', key: phone, version: lv, lang: ls.lang, target: link, status: 'pending', meta: { welcome: wv } }));
        if (rec) { link = rec.link; funnelId = rec.id; }
        const reply = (LANG_VERSIONS[lv] || LANG_VERSIONS.v1)(ls.lang, (WELCOME_VERSIONS[wv] || WELCOME)[ls.lang](link, coins.followLink(ls.lang, `follow-${WELCOME_VERSIONS[wv] ? wv : 'v1'}`)));
        return applyDecision(phone, { action: 'reply', reply, lang: ls.lang, urgency: 'normal', reason: '', rs: true, why: 'lang', funnelId }, { ids, texts, base, mode, mark, mc });
      }
    }
    // 0.9.0: просьба о переносе — реальные слоты из Wix (RESCHEDULE_SLOTS). null — не про перенос (или dry) → обычный ИИ
    if (resched.mode() !== 'off') {
      let r = null;
      try { r = await resched.onBatch(phone, rows.map((x) => x.text || '')); } catch (e) {
        log('error', `перенос: ${e.message}`, { phone });
        r = resched.mode() === 'on' ? { action: 'handoff', reply: RS_TEXT.handoff[rsLangOf(texts, cfg.DEFAULT_LANG)], reason: `reschedule flow error: ${String(e.message).slice(0, 80)}`, urgency: 'normal', rs: true } : null;
      }
      if (r) return applyDecision(phone, r, { ids, texts, base, mode, mark, mc });
    }
    if (!ai || !ai.configured()) { mark('ai_off', null, 'ключ модели не задан'); return 'ai_off'; }

    const since = iso(now() - 7 * 24 * 3600e3);
    // 0.11.1: отвечаем только на новые входящие (после последнего исходящего, из текущей пачки, после паузы > AI_NEW_GAP_HOURS);
    // всё старое — контекст с пометкой (баг 7.12: в авторежиме бот ответил и на вопрос недельной давности)
    const batchStartMs = Math.min(...rows.map((r) => Date.parse(r.at)).filter(Number.isFinite)) - 5000;
    const history = markNew(q.msgHistory.all(phone, since, 30).reverse().map((m) => ({ dir: m.dir, text: m.text, at: m.at })),
      { batchStartMs: Number.isFinite(batchStartMs) ? batchStartMs : null, gapMs: cfg.AI_NEW_GAP_HOURS * 3600e3 });
    const d = await ai.decide({ history, context });
    if (d.error) {
      log('error', `ИИ: ${d.error}`, { phone });
      const id = q.draftAdd.run(phone, iso(), 'handoff', JSON.stringify(ids), JSON.stringify(texts), '', JSON.stringify(d), 'pending').lastInsertRowid;
      await notify('handoff', { ...base, reason: `AI failed (${d.error.slice(0, 80)})`, urgency: 'normal', link: draftLink(id) });
      mark('ai_error', null, d.error.slice(0, 200));
      if (mc) await mcHandedOff(phone);
      return 'error';
    }
    if (d.action === 'none') { mark('no_reply', null, 'ответ не нужен'); return 'none'; }
    return applyDecision(phone, d, { ids, texts, base, mode, mark, mc });
  }

  // Что сделать с решением (ИИ или потока переноса): передача Владу, черновик или отправка клиенту.
  // d.rs — текст написал сервер (поток переноса): guard не нужен (текст «перенесли» сервер шлёт только из resched.decide после Wix),
  // но режим канала (draft/on) соблюдается так же, как для ответов ИИ.
  async function applyDecision(phone, d, { ids, texts, base, mode, mark, mc }) {
    const fset = (status, draftId = null) => { if (d.funnelId) funnelSafe(() => funnel.setStatus(d.funnelId, status, draftId)); };
    if (humanActive(phone)) { fset('cancelled'); mark('human', d.reply, 'Влад ответил, пока думал ИИ'); return 'human'; }
    const problem = d.rs ? null : guard(d.reply, { studioDigits: cfg.STUDIO_WA });

    if (d.action === 'handoff') {
      let ack = null;
      if (mode === 'on' && d.reply && !problem) {
        try { await sendTo(phone, d.reply, 'ИИ: передача Владу', 'ai'); ack = d.reply; } catch (e) { log('warn', `ИИ: сообщение о передаче не ушло: ${e.message}`, { phone }); }
      }
      const id = q.draftAdd.run(phone, iso(), 'handoff', JSON.stringify(ids), JSON.stringify(texts), ack ? '' : d.reply, JSON.stringify(d), 'pending').lastInsertRowid;
      await notify('handoff', { ...base, reason: d.reason, urgency: d.urgency, ack, link: draftLink(id) });
      mark('handoff', d.reply, `${d.urgency === 'urgent' ? 'URGENT: ' : ''}${d.reason}`.slice(0, 200));
      fset('cancelled');
      if (mc) await mcHandedOff(phone);
      return 'handoff';
    }

    // reply. 0.11.0: в авторежиме клиенту уходит только ответ, в котором модель уверена на 100% (sure);
    // иначе — тикет: черновик Владу в Telegram + очередь /tickets. Тексты сервера (d.rs) не проверяются.
    const unsure = mode === 'on' && !d.rs && d.sure === false;
    if (mode === 'draft' || problem || unsure) {
      const id = q.draftAdd.run(phone, iso(), 'draft', JSON.stringify(ids), JSON.stringify(texts), d.reply, JSON.stringify(d), 'pending').lastInsertRowid;
      fset('pending', id);
      await notify('draft', { ...base, reply: d.reply, link: draftLink(id), note: problem ? `held back: ${problem}` : unsure ? 'TICKET: bot not 100% sure — review and send' : (d.why === 'lang' ? 'client asked to switch language — welcome repeated' : d.rs ? 'reschedule flow (real Wix slots)' : null) });
      mark('drafted', d.reply, problem ? `проверка: ${problem}` : unsure ? 'не уверен на 100%: тикет Владу' : (d.why === 'lang' ? 'смена языка: черновик Владу' : d.rs ? 'перенос: черновик Владу' : 'черновик Владу'));
      return 'drafted';
    }
    const tag = d.why === 'lang' ? 'смена языка' : d.rs ? 'перенос' : null;
    await sendTo(phone, d.reply, tag || 'ИИ-ответ', d.why === 'lang' ? 'lang' : d.rs ? 'rs' : 'ai');
    fset('sent');
    mark('answered', d.reply, tag);
    return 'answered';
  }

  // Instagram / Messenger: ответы Влада из приложения сервер не видит — после передачи бот молчит в этом чате
  // HUMAN_SILENCE_HOURS (MC_HANDOFF_SILENCE) и, если задан MC_HANDOFF_TAG, ставит тег в ManyChat (условие в Default Reply)
  async function mcHandedOff(key) {
    try { spot.onHandoff(key); } catch (e) { log('error', `Spot handoff: ${e.message}`, { phone: key }); }
    if (MC.handoffSilence) silence(key);
    if (MC.handoffTag && manychat && manychat.configured()) {
      try { await manychat.addTag(mcId(key), MC.handoffTag); } catch (e) { log('warn', `ManyChat: тег «${MC.handoffTag}» не поставлен: ${e.message}`, { phone: key }); }
    }
  }

  // планировщик: чаты, где клиент замолчал на AI_DEBOUNCE_SEC
  let aiBusy = false;
  async function processAiDue() {
    if ((cfg.AI === 'off' && MC.AI === 'off') || aiBusy) return 0;
    aiBusy = true;
    let n = 0;
    try {
      for (const r of q.inboxPendingPhones.all(iso(now() - cfg.AI_DEBOUNCE_SEC * 1000))) {
        if (aiModeFor(r.phone) === 'off') continue; // режим выключили, пока сообщения ждали
        try { await handleAiBatch(r.phone); n++; } catch (e) {
          log('error', `ИИ: ${e.message}`, { phone: r.phone });
          for (const row of q.inboxNewByPhone.all(r.phone)) q.inboxSet.run('ai_error', null, String(e.message).slice(0, 200), row.id);
        }
      }
    } finally { aiBusy = false; }
    return n;
  }

  // совместимость: обработать чат этого входящего сразу, без ожидания
  async function handleInbox(id) {
    const m = q.inboxGet.get(id);
    return m ? handleAiBatch(m.phone) : null;
  }

  // Влад отправляет черновик (как есть или исправленный) со страницы /ai/d/<id>
  async function approveDraft(id, text) {
    const d = q.draftGet.get(id);
    if (!d) return { ok: false, error: 'черновик не найден' };
    if (d.status !== 'pending') return { ok: false, error: `уже ${d.status === 'sent' ? 'отправлен' : 'закрыт'}` };
    const body = String(text || '').trim();
    if (!body) return { ok: false, error: 'пустой текст' };
    if (!windowOpen(d.phone)) return { ok: false, error: isMcKey(d.phone) ? 'прошло 24 ч с последнего сообщения клиента — ответить можно только из приложения Instagram / ManyChat Live Chat' : 'прошло 24 ч с последнего сообщения клиента — ответить можно только из приложения' };
    await sendTo(d.phone, body.slice(0, isMcKey(d.phone) ? 1000 : 4000), 'ответ Влада через бота', 'owner');
    q.draftDone.run('sent', body, iso(), id);
    funnelSafe(() => funnel.onDraftDone(id, 'sent'));
    // Одобренный черновик — это ответ бота, а не «Влад ведёт диалог сам»: бот НЕ замолкает,
    // следующий вопрос клиента снова придёт черновиком (решение Влада 2.12.2026).
    // Текст изменён → после ответа (не задерживая отправку) ищем в правке общее правило (LEARN_FROM_EDITS).
    let learning = null;
    if (cfg.LEARN && learner && learner.configured() && changed(d.reply, body)) {
      learning = new Promise((r) => setImmediate(r)).then(() => learnFromEdit(d, body))
        .catch((e) => { log('error', `обучение: ${e.message}`, { phone: d.phone }); return { status: 'error' }; });
    }
    return { ok: true, learning };
  }

  // ---------- правила из правок Влада ----------
  const RULE_LINK_TTL = 7 * 24 * 3600;
  function sign(payload) { return crypto2.createHmac('sha256', cfg.ADMIN_KEY || 'no-key').update(payload).digest('base64url').slice(0, 32); }
  function checkSig(payload, e, s) {
    if (!cfg.ADMIN_KEY || !e || !s || Number(e) * 1000 < now()) return false;
    const want = sign(payload);
    return want.length === String(s).length && crypto2.timingSafeEqual(Buffer.from(want), Buffer.from(String(s)));
  }
  function ruleLink(id) { const e = Math.floor(now() / 1000) + RULE_LINK_TTL; return `${cfg.PUBLIC_URL}/ai/r/${id}?e=${e}&s=${sign(`rule.${id}.${e}`)}`; }
  function rulesLink() { const e = Math.floor(now() / 1000) + RULE_LINK_TTL; return `${cfg.PUBLIC_URL}/ai/rules?e=${e}&s=${sign(`rules.${e}`)}`; }
  const checkRuleLink = (id, e, s) => checkSig(`rule.${id}.${e}`, e, s);
  const checkRulesLink = (e, s) => checkSig(`rules.${e}`, e, s);
  const activeRules = () => activeRuleTexts(q, cfg.LEARN_LIMIT);

  async function learnFromEdit(d, body) {
    const history = q.msgHistory.all(d.phone, iso(now() - 7 * 24 * 3600e3), 40).reverse()
      .filter((m) => m.at <= d.created_at).slice(-12).map((m) => ({ dir: m.dir, text: m.text }));
    const x = await learner.extract({ history, draft: d.reply || '', final: body });
    if (x.error) { log('warn', `обучение: ${x.error}`, { phone: d.phone, ref: String(d.id) }); return { status: 'error' }; }
    if (x.kind !== 'rule') { log('info', 'обучение: частная правка, правила нет', { phone: d.phone, ref: String(d.id) }); return { status: 'none' }; }
    const c = checkRule(x.rule);
    if (c.error) { log('warn', `обучение: правило отклонено (${c.error})`, { phone: d.phone, ref: String(d.id), data: { rule: String(x.rule).slice(0, 300) } }); return { status: 'rejected', reason: c.error }; }
    const active = q.rulesActive.all();
    const dup = active.find((r) => similar(r.text, c.rule));
    if (dup) { log('info', `обучение: дубликат правила #${dup.id}`, { ref: String(d.id) }); return { status: 'duplicate', id: dup.id }; }
    const ruleId = Number(q.ruleAdd.run(c.rule, iso(), d.id).lastInsertRowid);
    log('info', `обучение: новое правило #${ruleId}`, { ref: String(d.id), data: { rule: c.rule } });
    const n = active.length + 1;
    const warn = n > cfg.LEARN_LIMIT ? `${n} active rules — over the limit of ${cfg.LEARN_LIMIT}; the oldest ${n - cfg.LEARN_LIMIT} are not used. Review the list.` : null;
    await notify('learned', { rule: c.rule, undoUrl: ruleLink(ruleId), allUrl: rulesLink(), warn });
    return { status: 'learned', id: ruleId, rule: c.rule };
  }
  function revokeRule(id) {
    const r = q.ruleRevoke.run(iso(), Number(id));
    if (r.changes) log('info', `правило #${id} отменено`);
    return r.changes > 0;
  }
  function listRules() { return q.rulesAll.all(500); }
  function skipDraft(id) {
    const d = q.draftGet.get(id);
    const r = q.draftDone.run('skipped', null, iso(), id);
    if (r.changes > 0) funnelSafe(() => funnel.onDraftDone(id, 'skipped'));
    // Instagram / Messenger: «отвечу сам» — ответ из приложения сервер не увидит, поэтому бот замолкает сразу
    if (r.changes > 0 && d && isMcKey(d.phone)) silence(d.phone);
    return { ok: r.changes > 0 };
  }
  // 0.11.0: очередь тикетов (черновики и передачи, которые ждут человека). Только счётчики, без имён и текстов —
  // отдаётся публично (GET /tickets), чтобы Claude мог подсвечивать очередь в начале ответов Владу.
  // «Живые» — моложе 24 ч (окно Instagram: позже ответ из черновика уже не уйдёт), остальное — stale.
  function ticketSummary() {
    const rows = q.draftsPending.all();
    const t = now(); let open = 0; let urgent = 0; let stale = 0; let oldest = null; const byChannel = {};
    for (const r of rows) {
      const age = t - Date.parse(r.created_at);
      if (age > 24 * 3600e3) { stale++; continue; }
      open++;
      let dec = {}; try { dec = JSON.parse(r.decision || '{}'); } catch { dec = {}; }
      if (dec.urgency === 'urgent') urgent++;
      const ch = isMcKey(r.phone) ? (mcMeta(r.phone).channel || 'instagram') : 'whatsapp';
      byChannel[ch] = (byChannel[ch] || 0) + 1;
      if (oldest === null || age > oldest) oldest = age;
    }
    return { open, urgent, oldestMin: oldest === null ? null : Math.round(oldest / 60000), stale, byChannel, at: iso() };
  }

  function draftView(id) {
    const d = q.draftGet.get(id);
    if (!d) return null;
    const history = q.msgHistory.all(d.phone, iso(now() - 7 * 24 * 3600e3), 12).reverse();
    const ci = chatInfo(d.phone);
    return { ...d, history, windowOpen: windowOpen(d.phone), phoneMasked: isMcKey(d.phone) ? ci.display : mask(d.phone), channel: ci.channel, channelLabel: ci.label, chatUrl: ci.chatUrl };
  }

  // ---------- перенос по просьбе клиента (0.9.0, RESCHEDULE_SLOTS) ----------
  const resched = createReschedule({ cfg, q, wix, now, log, notify, upcomingAll, isMcKey, chatInfo, sign,
    history: (key) => q.msgHistory.all(key, iso(now() - 7 * 24 * 3600e3), 30),
    mcEmail: (key) => (q.kvGet.get(`mcemail:${key}`) || {}).v || null });
  const decideReschedule = (id, action) => resched.decide(id, action, (...a) => sendTo(...a));
  const rescheduleView = (id) => resched.view(id);
  const checkRescheduleLink = (id, e, s) => checkSig(`rs.${id}.${e}`, e, s);

  // ---------- админка ----------
  // сброс тестового контакта ManyChat (админка, вручную): гость Spot, пометка «приветствие подавлено», отправленное приветствие B1,
  // задания воронок. Коины и Wix не трогаем. Только для тестовых аккаунтов — после сброса контакт снова получит приветствие/воронку.
  function resetMcContact(raw) {
    const id = String(raw || '').trim().replace(/^mc:/, '');
    if (!/^\d{3,30}$/.test(id)) return { ok: false, error: 'bad id' };
    const key = `mc:${id}`;
    const tx = store.db.transaction(() => ({
      spot: store.db.prepare('DELETE FROM mc_spot WHERE mc=?').run(id).changes,
      jobs: store.db.prepare('DELETE FROM mc_jobs WHERE mc=?').run(id).changes,
      suppressed: store.db.prepare('DELETE FROM kv WHERE k=?').run(`mcwelcome_suppressed:${key}`).changes,
      welcome: store.db.prepare("DELETE FROM messages WHERE phone=? AND source='mc_welcome'").run(key).changes,
    }));
    const r = tx();
    log('info', `ManyChat: тестовый контакт сброшен вручную (${JSON.stringify(r)})`, { phone: key });
    return { ok: true, id, ...r };
  }
  function unstop(raw) { const p = toE164(raw); if (!p) return false; q.stopDel.run(p); q.badDel.run(p); log('info', 'снят стоп-лист / пометка вручную', { phone: p }); return true; }

  function stats() {
    const since = iso(now() - 7 * 24 * 3600e3);
    const stuck = q.stuck.all(iso(now() - 10 * 60e3));
    return {
      mode: cfg.MODE, kinds: cfg.KINDS, ai: cfg.AI, mcAi: MC.AI, mcCoins: MC.coins ? MC.coins.mode : 'off', mcConfigured: Boolean(manychat && manychat.configured()), provider: provider.name, providerConfigured: provider.configured(),
      allowlist: [...allowlist].map(mask), counts: q.countByStatus.all(since), stuck: stuck.length,
      stoplist: q.stopAll.all().map((r) => ({ ...r, phone: mask(r.phone) })),
      bad: q.badAll.all().map((r) => ({ ...r, phone: mask(r.phone) })),
      lastReconcile: (q.kvGet.get('last_reconcile') || {}).v || null,
      learn: cfg.LEARN ? 'on' : 'off', learnedRules: q.rulesActive.all().length,
      mcSpot: spot.counts(),
      reschedule: { mode: resched.mode(), recent: q.rsRecent.all(20).map((r) => ({ id: r.id, chat: isMcKey(r.chat) ? r.chat : mask(r.chat), status: r.status, at: r.updated_at, error: r.error })) },
    };
  }

  return { enqueue, processDue, planReminder, handleWixReminder, planConfirm, handleWixConfirm, resolveReschedule, reconcile, reconcileDue, handleEvents, handleInbox,
    funnel, funnelReport: (o) => funnel.report(o), funnelClick: (t, o) => funnel.click(t, o),
    processFunnelWeekly: async () => { try { return funnel.weeklyDue() ? await funnel.runWeekly() : null; } catch (e) { log('error', `воронка: сводка: ${e.message}`); return null; } },
    ai, handleAiBatch, processAiDue, handleMcInbound, handleMcFollow, handleMcStory, handleSpotScan, handleSpotClick, handleSpotRegistered, processSpotDue, processLeadDue: () => lead.processDue(), leadCounts: () => lead.counts(), spotCounts: () => spot.counts(), spotInspect: () => spot.inspect, mcMeta, chatInfo, approveDraft, skipDraft, draftView, ticketSummary, checkDraftLink, draftLink, buildContext,
    sendText, windowOpen, humanActive, unstop, resetMcContact, stats, log, isStop,
    learnFromEdit, activeRules, revokeRule, listRules, ruleLink, rulesLink, checkRuleLink, checkRulesLink,
    decideReschedule, rescheduleView, checkRescheduleLink };
}

module.exports = { createService, isStop, STOP_REPLY };
