// HTTP-входы: /wa/send, /wa/wix, /wa/webhook, /health, /admin
const crypto = require('crypto');
const express = require('express');
const { KINDS } = require('./templates');
const { renderAdmin } = require('./admin');

function safeEq(a, b) {
  const A = Buffer.from(String(a || '')), B = Buffer.from(String(b || ''));
  return A.length > 0 && A.length === B.length && crypto.timingSafeEqual(A, B);
}

// bookingId может прийти в query или где угодно в теле шага Wix «Send an HTTP request»
function findValue(obj, names, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return null;
  for (const n of names) if (typeof obj[n] === 'string' && obj[n]) return obj[n];
  if (obj.booking && typeof obj.booking.id === 'string') return obj.booking.id;
  for (const v of Object.values(obj)) {
    const r = findValue(v, names, depth + 1);
    if (r) return r;
  }
  return null;
}

// Служебные страницы кнопки «выбрать новое время», когда перенести через Wix нельзя или не получилось
const PAGES = {
  late: {
    he: ['לא ניתן להעביר את הסשן באופן עצמאי', 'שינוי מועד ללא עלות אפשרי עד 24 שעות לפני הסשן. כתבו לנו בוואטסאפ ונבדוק מה אפשר לעשות.'],
    en: ["This session can't be moved online anymore", 'Free rescheduling is available up to 24 hours before the session. Message us on WhatsApp and we will see what we can do.'],
    ru: ['Перенести съёмку онлайн уже нельзя', 'Бесплатный перенос возможен не позднее чем за 24 часа до начала. Напишите нам в WhatsApp — посмотрим, что можно сделать.'],
  },
  inactive: {
    he: ['ההזמנה הזו כבר לא פעילה', 'אם ההזמנה בוטלה או שהסשן כבר עבר — אפשר להזמין מועד חדש באתר או לכתוב לנו בוואטסאפ.'],
    en: ['This booking is no longer active', 'If it was cancelled or the session has passed, you can book a new time on our site or message us on WhatsApp.'],
    ru: ['Эта запись уже неактивна', 'Если запись отменена или съёмка уже прошла — запишитесь заново на сайте или напишите нам в WhatsApp.'],
  },
  chat: {
    he: ['לא הצלחנו לפתוח את דף שינוי המועד', 'כתבו לנו בוואטסאפ את המועד שנוח לכם ונעביר את הסשן.'],
    en: ["We couldn't open the rescheduling page", 'Message us on WhatsApp with a time that suits you and we will move your session.'],
    ru: ['Не получилось открыть страницу переноса', 'Напишите нам в WhatsApp удобное время — перенесём съёмку.'],
  },
  notfound: {
    he: ['הקישור לא נמצא', 'כתבו לנו בוואטסאפ ונעזור.'],
    en: ['Link not found', 'Message us on WhatsApp and we will help.'],
    ru: ['Ссылка не найдена', 'Напишите нам в WhatsApp — поможем.'],
  },
};
const BTN = { he: ['כתבו לנו בוואטסאפ', 'להזמנה באתר'], en: ['Message us on WhatsApp', 'Book on the site'], ru: ['Написать в WhatsApp', 'Записаться на сайте'] };
const escHtml = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function infoPage(kind, lang, cfg) {
  const l = ['he', 'en', 'ru'].includes(lang) ? lang : 'he';
  const [title, text] = (PAGES[kind] || PAGES.chat)[l];
  const book = `${cfg.SITE_URL}${l === 'en' ? '' : `/${l}`}/book-online`;
  return `<!DOCTYPE html><html lang="${l}" dir="${l === 'he' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>AVA</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:440px;margin:12vh auto;padding:0 20px;color:#111;line-height:1.5}h1{font-size:22px}a{display:block;text-align:center;padding:14px;margin:12px 0;border-radius:10px;text-decoration:none}.p{background:#111;color:#fff}.s{border:1px solid #111;color:#111}</style></head>
<body><p><b>self / AVA / photography</b></p><h1>${escHtml(title)}</h1><p>${escHtml(text)}</p>
<a class="p" href="https://wa.me/${escHtml(cfg.STUDIO_WA)}">${escHtml(BTN[l][0])}</a>${kind === 'inactive' ? `<a class="s" href="${escHtml(book)}">${escHtml(BTN[l][1])}</a>` : ''}</body></html>`;
}

function createApp({ cfg, service, store, provider }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.get('/health', (req, res) => res.json({ ok: true, version: cfg.VERSION, mode: cfg.MODE, kinds: cfg.KINDS, provider: provider.name, providerConfigured: provider.configured() }));

  // ---------- вебхук провайдера: сырое тело нужно для подписи ----------
  app.post('/wa/webhook', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
    const raw = req.body || Buffer.alloc(0);
    if (!provider.verifyWebhook(raw, req.headers)) {
      service.log('warn', 'вебхук: неверная подпись — отклонён');
      return res.status(401).json({ ok: false });
    }
    let json;
    try { json = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ ok: false }); }
    res.json({ ok: true }); // Telnyx ждёт ответ ≤ 2 с — обрабатываем после ответа
    setImmediate(() => service.handleEvents(provider.parseWebhook(json)).catch((e) => service.log('error', `вебхук: ${e.message}`)));
  });

  app.use(express.json({ limit: '256kb' }));
  app.use(express.urlencoded({ extended: false }));

  // ---------- общий вход для терминала, галерей, Spot ----------
  app.post('/wa/send', async (req, res) => {
    const auth = req.get('x-wa-key') || String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!cfg.INTERNAL_TOKEN || !safeEq(auth, cfg.INTERNAL_TOKEN)) return res.status(401).json({ ok: false, error: 'unauthorized' });
    const { kind, ref, to, lang, vars } = req.body || {};
    const def = KINDS[kind];
    if (!def || !def.api) return res.status(400).json({ ok: false, error: `вид ${kind} нельзя через /wa/send` });
    if (!ref || !/^[\w:.\-/]{1,120}$/.test(String(ref))) return res.status(400).json({ ok: false, error: 'неверный ref' });
    try {
      const r = service.enqueue({ kind, ref: String(ref), phone: to, lang, vars: vars || {} });
      res.status(r.status === 'error' ? 400 : 200).json(r);
    } catch (e) {
      service.log('error', `/wa/send: ${e.message}`, { kind, ref });
      res.status(500).json({ ok: false, error: 'internal' });
    }
  });

  // ---------- шаг автоматизации Wix «Send an HTTP request» ----------
  app.all('/wa/wix', async (req, res) => {
    if (!cfg.WIX_SECRET || !safeEq(req.query.k, cfg.WIX_SECRET)) return res.status(403).json({ ok: false });
    const kind = String(req.query.kind || (req.body && req.body.kind) || '');
    const bookingId = String(req.query.bookingId || findValue(req.body, ['bookingId', 'booking_id']) || '');
    const handlers = { reminder: service.handleWixReminder, confirm: service.handleWixConfirm };
    if (!handlers[kind]) return res.json({ ok: false, status: 'skipped', reason: `вид ${kind} через Wix ещё не сделан` });
    if (!/^[0-9a-f-]{36}$/i.test(bookingId)) {
      service.log('warn', 'Wix: нет bookingId в запросе', { kind });
      return res.json({ ok: false, status: 'skipped', reason: 'no bookingId' }); // 200 — чтобы Wix не повторял
    }
    try {
      res.json(await handlers[kind](bookingId));
    } catch (e) {
      service.log('error', `Wix: ${e.message}`, { kind, ref: bookingId });
      res.json({ ok: false, status: 'error', reason: 'wix read failed — ночная сверка подхватит' });
    }
  });

  // ---------- кнопка «выбрать новое время» из подтверждения брони ----------
  // Открыта: код 128 бит, сам по себе ничего не даёт, кроме перехода на страницу переноса этой брони.
  app.get('/b/:code', async (req, res) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(req.params.code)) return res.status(404).send(infoPage('notfound', cfg.DEFAULT_LANG, cfg));
    let r;
    try { r = await service.resolveReschedule(req.params.code); } catch (e) {
      service.log('error', `перенос: ${e.message}`);
      r = { page: 'chat', lang: cfg.DEFAULT_LANG };
    }
    if (r.url) return res.redirect(302, r.url);
    res.status(r.page === 'notfound' ? 404 : 200).send(infoPage(r.page, r.lang, cfg));
  });

  // ---------- админка ----------
  const adminOk = (req) => cfg.ADMIN_KEY && safeEq(req.query.k || req.get('x-admin-key'), cfg.ADMIN_KEY);
  app.get('/admin', (req, res) => {
    if (!adminOk(req)) return res.status(401).send('нужен ключ: /admin?k=…');
    res.set('Cache-Control', 'no-store').send(renderAdmin({
      stats: service.stats(), events: store.q.events.all(200), sends: store.q.recentSends.all(200),
      inbox: store.q.inboxRecent.all(50), key: req.query.k, cfg,
    }));
  });
  app.get('/admin/stats.json', (req, res) => (adminOk(req) ? res.json(service.stats()) : res.status(401).end()));
  app.post('/admin/unstop', (req, res) => {
    if (!adminOk(req)) return res.status(401).end();
    service.unstop(req.body.phone);
    res.redirect(303, `/admin?k=${encodeURIComponent(req.query.k)}`);
  });
  app.post('/admin/reconcile', async (req, res) => {
    if (!adminOk(req)) return res.status(401).end();
    try { res.json(await service.reconcile()); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  return app;
}

module.exports = { createApp, findValue };
