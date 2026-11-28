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
    if (kind !== 'reminder') return res.json({ ok: false, status: 'skipped', reason: `вид ${kind} через Wix ещё не сделан` });
    if (!/^[0-9a-f-]{36}$/i.test(bookingId)) {
      service.log('warn', 'Wix: нет bookingId в запросе', { kind });
      return res.json({ ok: false, status: 'skipped', reason: 'no bookingId' }); // 200 — чтобы Wix не повторял
    }
    try {
      res.json(await service.handleWixReminder(bookingId));
    } catch (e) {
      service.log('error', `Wix: ${e.message}`, { kind, ref: bookingId });
      res.json({ ok: false, status: 'error', reason: 'wix read failed — ночная сверка подхватит' });
    }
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
