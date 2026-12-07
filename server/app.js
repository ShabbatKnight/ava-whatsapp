// HTTP-входы: /wa/send, /wa/wix, /wa/webhook, /health, /admin
const crypto = require('crypto');
const express = require('express');
const { KINDS } = require('./templates');
const { renderAdmin } = require('./admin');
const { runEval, renderEval } = require('./eval');
const { parseInbound } = require('./manychat');
const { renderFunnel } = require('./funnel');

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


// Страница черновика ИИ для Влада (по подписанной ссылке из Telegram, 24 ч). Админский интерфейс — на английском.
function draftPage(v, q, msg) {
  const rtl = (t) => (/[֐-׿]/.test(t || '') ? ' dir="rtl"' : '');
  const who = { in: 'Client', app: 'You (app)', ai: 'Bot', tpl: 'Template', owner: 'You (bot page)', sys: 'System' };
  const hist = v.history.map((m) => `<div class="m ${m.dir}"><small>${escHtml(m.dir === 'in' ? who.in : (who[m.source] || 'Studio'))} · ${escHtml(String(m.at).slice(5, 16).replace('T', ' '))}</small><div${rtl(m.text)}>${escHtml(m.text || '[attachment]')}</div></div>`).join('');
  let dec = {}; try { dec = JSON.parse(v.decision || '{}'); } catch { /* */ }
  const closed = v.status !== 'pending';
  const qs = `e=${encodeURIComponent(q.e)}&s=${encodeURIComponent(q.s)}`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>AVA · draft</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:16px auto;padding:0 14px;color:#111}h1{font-size:18px}.m{padding:8px 10px;border-radius:10px;margin:6px 0;background:#f2f2f2}.m.out{background:#e6f4ea;margin-left:40px}.m.in{margin-right:40px}small{color:#666}textarea{width:100%;box-sizing:border-box;min-height:140px;font:16px system-ui;padding:10px;border-radius:10px;border:1px solid #999}button{width:100%;padding:14px;margin:8px 0;border-radius:10px;border:0;font-size:16px}.send{background:#111;color:#fff}.skip{background:#eee}.note{background:#fff7d6;padding:8px 10px;border-radius:8px}.ok{background:#e6f4ea;padding:8px 10px;border-radius:8px}</style></head>
<body><p><b>self / AVA / photography</b> · ${escHtml(v.channelLabel || 'WhatsApp')}${v.chatUrl ? ` · <a href="${escHtml(v.chatUrl)}">open chat</a>` : ''}</p><h1>${v.kind === 'handoff' ? 'Handoff' : 'Draft reply'} · ${escHtml(v.phoneMasked)}</h1>
${msg ? `<p class="${msg.ok ? 'ok' : 'note'}">${escHtml(msg.text)}</p>` : ''}
${dec.reason ? `<p class="note">Reason: ${escHtml(dec.reason)}</p>` : ''}
<h3>Conversation (last 7 days)</h3>${hist || '<p>—</p>'}
${closed ? `<p class="ok">Status: ${escHtml(v.status)}${v.sent_text ? ` — sent: «${escHtml(v.sent_text)}»` : ''}</p>` : !v.windowOpen ? `<p class="note">More than 24 h since the client's last message — reply from ${v.channel && v.channel !== 'whatsapp' ? 'the Instagram app or ManyChat Live Chat' : 'the WhatsApp Business app'}.</p>` : `
<form method="post" action="/ai/d/${v.id}?${qs}"><h3>Reply to send</h3><textarea name="text"${rtl(v.reply)}>${escHtml(v.reply || '')}</textarea>
<button class="send" name="action" value="send">Send to client</button><button class="skip" name="action" value="skip">Don't send (I'll reply in the app)${v.channel && v.channel !== 'whatsapp' ? ` — bot pauses in this chat` : ''}</button></form>`}
</body></html>`;
}

// Страницы правил из правок Влада (UI на английском): одно правило (Undo из Telegram) и список активных
const PAGE_CSS = 'body{font-family:system-ui,-apple-system,sans-serif;max-width:600px;margin:16px auto;padding:0 14px;color:#111}h1{font-size:18px}.r{padding:10px 12px;border-radius:10px;margin:8px 0;background:#f2f2f2}.r.revoked{opacity:.5}small{color:#666}button{padding:10px 14px;border-radius:10px;border:0;font-size:15px;background:#111;color:#fff}.ok{background:#e6f4ea;padding:8px 10px;border-radius:8px}form{margin:6px 0 0}';
function rulePage(rule, qs, msg) {
  const active = rule.status === 'active';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>AVA · rule</title><style>${PAGE_CSS}</style></head>
<body><p><b>self / AVA / photography</b> · AI rules</p><h1>Rule #${rule.id}</h1>${msg ? `<p class="ok">${escHtml(msg)}</p>` : ''}
<div class="r${active ? '' : ' revoked'}"><div>${escHtml(rule.text)}</div><small>learned ${escHtml(String(rule.created_at).slice(0, 16).replace('T', ' '))} UTC${rule.draft_id ? ` · from draft #${rule.draft_id}` : ''} · ${escHtml(rule.status)}</small></div>
${active ? `<form method="post" action="/ai/r/${rule.id}?${qs}"><button>Undo — revoke this rule</button></form>` : '<p>This rule is not used by the bot.</p>'}
</body></html>`;
}
function rulesPage(rules, qs, msg) {
  const act = rules.filter((r) => r.status === 'active');
  const rows = act.map((r) => `<div class="r"><div>${escHtml(r.text)}</div><small>#${r.id} · ${escHtml(String(r.created_at).slice(0, 10))}${r.draft_id ? ` · draft #${r.draft_id}` : ''}</small>
<form method="post" action="/ai/rules/${r.id}/revoke?${qs}"><button>Revoke</button></form></div>`).join('');
  const old = rules.filter((r) => r.status !== 'active').slice(0, 30).map((r) => `<div class="r revoked"><div>${escHtml(r.text)}</div><small>#${r.id} · revoked ${escHtml(String(r.revoked_at || '').slice(0, 10))}</small></div>`).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>AVA · AI rules</title><style>${PAGE_CSS}</style></head>
<body><p><b>self / AVA / photography</b> · AI rules</p><h1>Rules learned from your edits · ${act.length} active</h1>${msg ? `<p class="ok">${escHtml(msg)}</p>` : ''}
<p><small>The bot follows these on top of the knowledge base. On conflict the knowledge base and hard limits win.</small></p>
${rows || '<p>No active rules yet.</p>'}${old ? `<h3>Recently revoked</h3>${old}` : ''}</body></html>`;
}

// 0.9.0: страница подтверждения переноса для Влада (ссылка из Telegram, подписана, RESCHEDULE_OFFER_TTL_H). GET ничего не меняет.
function reschedulePage(v, qs, msg) {
  const open = v.status === 'requested';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>AVA · reschedule</title><style>${PAGE_CSS}.d{background:#e8f0fe}</style></head>
<body><p><b>self / AVA / photography</b> · Reschedule request #${v.id}${v.mode !== 'on' ? ` · mode ${escHtml(v.mode)} (Wix will not be changed)` : ''}</p><h1>${escHtml(v.display)}</h1>${msg ? `<p class="ok">${escHtml(msg)}</p>` : ''}
<div class="r"><small>Now</small><div>${escHtml(v.oldWhen)}</div></div><div class="r d"><small>Client picked</small><div><b>${escHtml(v.newWhen)}</b></div></div>
<p><small>On confirm the server re-reads the booking and checks the slot is still free, then moves the booking in Wix (Wix emails the client). Only after Wix returns the new time does the bot write to the client «moved». Status: ${escHtml(v.status)}${v.error ? ` — ${escHtml(v.error)}` : ''}</small></p>
${open ? `<form method="post" action="/rs/${v.id}?${qs}"><button name="action" value="confirm">✅ Confirm — move in Wix</button></form>
<form method="post" action="/rs/${v.id}?${qs}"><button name="action" value="decline" style="background:#eee;color:#111">Decline — I'll reply to the client myself</button></form>` : ''}
</body></html>`;
}

function createApp({ cfg, service, store, provider }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.get('/health', (req, res) => res.json({ ok: true, version: cfg.VERSION, mode: cfg.MODE, kinds: cfg.KINDS, provider: provider.name, providerConfigured: provider.configured(), mc: cfg.MC ? cfg.MC.AI : 'off',
    mcCoins: cfg.MC && cfg.MC.coins ? cfg.MC.coins.mode : 'off', learn: cfg.LEARN ? 'on' : 'off', learnedRules: store.q.rulesActive.all().length,
    mcSpot: service.spotCounts ? service.spotCounts() : { mode: 'off' },
    funnel: cfg.FUNNEL ? { redirect: cfg.FUNNEL.redirect ? 'on' : 'off', weekly: cfg.FUNNEL.weekly ? 'on' : 'off', terminal: cfg.PAY_SALES && cfg.PAY_SALES.url && cfg.PAY_SALES.token ? 'on' : 'off' } : { redirect: 'off', weekly: 'off', terminal: 'off' }, leadReport: service.leadCounts ? service.leadCounts() : { mode: 'off' }, rescheduleSlots: cfg.RESCHEDULE ? cfg.RESCHEDULE.mode : 'off' }));

  // 0.11.0: очередь тикетов — только счётчики (без имён, текстов и ссылок), поэтому без ключа
  app.get('/tickets', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(service.ticketSummary ? service.ticketSummary() : { open: 0 }); });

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

  // ---------- ManyChat: Instagram Direct / Facebook Messenger ----------
  // Default Reply → External Request POST сюда, заголовок X-AVA-Key: <MC_SECRET>. Отвечаем сразу 200 с пустым JSON {}
  // (без контента — ManyChat сам ничего клиенту не шлёт), ответ ИИ уходит позже через ManyChat API.
  app.post('/mc/inbound', express.json({ type: () => true, limit: '64kb' }), (req, res) => {
    const auth = req.get('x-ava-key') || String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!cfg.MC || !cfg.MC.secret || !safeEq(auth, cfg.MC.secret)) {
      service.log('warn', 'ManyChat: неверный или пустой ключ — отклонено');
      return res.status(401).json({});
    }
    const m = parseInbound(req.body);
    if (!m) { service.log('warn', 'ManyChat: тело без subscriber_id'); return res.status(400).json({}); }
    try {
      const r = service.handleMcInbound(m);
      if (r && r.done) r.done.catch((e) => service.log('error', `ManyChat бонус: ${e.message}`));
    } catch (e) { service.log('error', `ManyChat вход: ${e.message}`); }
    res.status(200).json({});
  });

  // ---------- ManyChat: бонусы Instagram ----------
  // /mc/follow — «Say hi to new followers»: External Request ДО сообщения, ответ {welcome, lang} →
  //   Response mapping $.welcome → поле ava_welcome → Send Message {{ava_welcome}}. Синхронно, без Wix (быстро).
  // /mc/story — триггер Story Mention: сразу 200 {}, начисление/вопрос про почту — через ManyChat API после ответа.
  const mcAuth = (req, res) => {
    const auth = req.get('x-ava-key') || String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!cfg.MC || !cfg.MC.secret || !safeEq(auth, cfg.MC.secret)) {
      service.log('warn', 'ManyChat: неверный или пустой ключ — отклонено');
      res.status(401).json({});
      return null;
    }
    const m = parseInbound(req.body);
    if (!m) { service.log('warn', 'ManyChat: тело без subscriber_id'); res.status(400).json({}); return null; }
    return m;
  };
  app.post('/mc/follow', express.json({ type: () => true, limit: '64kb' }), (req, res) => {
    const m = mcAuth(req, res); if (!m) return;
    // 0.12.0: версия m1 отвечает Promise (ссылка из терминала) — ждём; v1 — как раньше, синхронно
    Promise.resolve().then(() => service.handleMcFollow(m)).then((r) => res.json(r)).catch((e) => {
      service.log('error', `ManyChat follow: ${e.message}`);
      res.status(500).json({});
    });
  });
  app.post('/mc/story', express.json({ type: () => true, limit: '64kb' }), (req, res) => {
    const m = mcAuth(req, res); if (!m) return;
    res.status(200).json({});
    Promise.resolve().then(() => service.handleMcStory(m)).catch((e) => service.log('error', `ManyChat story: ${e.message}`));
  });

  // ---------- воронка Spot × Instagram (MC_SPOT) ----------
  // /mc/spot/scan  — External Request в начале A1 (Ref-ссылка Spot), X-AVA-Key; тело {id}
  // /mc/spot/click — External Request на кнопке A1 перед A2, X-AVA-Key; тело {id}
  // Ответ сразу 200 {} (ManyChat ничего не шлёт из ответа); при MC_SPOT=off — тоже 200 {}, ничего не делаем.
  for (const [path, fn] of [['/mc/spot/scan', 'handleSpotScan'], ['/mc/spot/click', 'handleSpotClick']]) {
    app.post(path, express.json({ type: () => true, limit: '64kb' }), (req, res) => {
      const m = mcAuth(req, res); if (!m) return;
      try { service[fn](m); } catch (e) { service.log('error', `${path}: ${e.message}`); }
      res.status(200).json({});
    });
  }
  // /mc/spot/registered — ava-spot-server после формы гостя с mc. Authorization: Bearer WA_INTERNAL_TOKEN.
  // Тело { mc, eventId, name, lang, galleryUrl, giftUrl, closesAt, regAt, emailOptOut, marketing, giftDeadline, offerUrl } → { ok, duplicate, deadline, lastDmAt, A3, A4 }
  // A2r («вы зарегистрированы» + галерея, MC_SPOT_CONFIRM) уходит асинхронно после ответа и в lastDmAt не входит (d0 не сдвигается).
  app.post('/mc/spot/registered', (req, res) => {
    const auth = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!cfg.INTERNAL_TOKEN || !safeEq(auth, cfg.INTERNAL_TOKEN)) return res.status(401).json({ ok: false, error: 'unauthorized' });
    try {
      const r = service.handleSpotRegistered(req.body);
      res.status(r.status).json(r.json);
    } catch (e) {
      service.log('error', `/mc/spot/registered: ${e.message}`);
      res.status(500).json({ ok: false, error: 'internal' });
    }
  });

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


  // ---------- 0.10.0: трекинг ссылки в приветствии / смене языка (FUNNEL_REDIRECT=on) ----------
  // /go/<token> → 302 на ту же ссылку регистрации (promo, utm — как в тексте без трекинга). Клик пишется до редиректа.
  // Неизвестный токен — на обычную страницу регистрации с IG25 (клиент не должен упереться в ошибку).
  const goHandler = (req, res) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').set('X-Robots-Tag', 'noindex');
    let r = null;
    try { r = service.funnelClick(req.params.token, { ua: req.get('user-agent') || '', ip: req.ip || '', method: req.method }); } catch (e) { service.log('error', `воронка /go: ${e.message}`); }
    const fallback = `${cfg.SITE_URL}/he${(cfg.MC && cfg.MC.coins && cfg.MC.coins.signupPath) || '/account/my-account'}?promo=${encodeURIComponent((cfg.MC && cfg.MC.coins && cfg.MC.coins.followPromo) || 'IG25')}&utm_source=instagram&utm_medium=instagram&utm_campaign=follow-b1`;
    res.redirect(302, (r && r.target) || fallback);
  };
  app.get('/go/:token', goHandler);
  app.head('/go/:token', goHandler);

  // ---------- перенос < 24 ч: Влад подтверждает (0.9.0) ----------
  app.get('/rs/:id', (req, res) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
    const id = Number(req.params.id);
    if (!service.checkRescheduleLink(id, req.query.e, req.query.s)) return res.status(403).send('Link expired or invalid.');
    const v = service.rescheduleView(id);
    if (!v) return res.status(404).send('Not found');
    res.send(reschedulePage(v, `e=${encodeURIComponent(req.query.e)}&s=${encodeURIComponent(req.query.s)}`));
  });
  app.post('/rs/:id', express.urlencoded({ extended: false }), async (req, res) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
    const id = Number(req.params.id);
    if (!service.checkRescheduleLink(id, req.query.e, req.query.s)) return res.status(403).send('Link expired or invalid.');
    let r;
    try { r = await service.decideReschedule(id, String((req.body || {}).action || '')); } catch (e) { r = { ok: false, error: e.message }; }
    const v = service.rescheduleView(id);
    if (!v) return res.status(404).send('Not found');
    const msg = r.ok ? (r.status === 'done' ? `Moved in Wix.${r.clientNotified ? ' Client notified.' : ' Client NOT notified in chat — write to them.'}` : r.status === 'dry' ? 'DRY: nothing changed in Wix.' : 'Declined — the client was told nothing.') : `Not done: ${r.error}`;
    res.send(reschedulePage(v, `e=${encodeURIComponent(req.query.e)}&s=${encodeURIComponent(req.query.s)}`, msg));
  });

  // ---------- черновики ИИ: Влад проверяет и отправляет ----------
  app.get('/ai/d/:id', (req, res) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
    const id = Number(req.params.id);
    if (!service.checkDraftLink(id, req.query.e, req.query.s)) return res.status(403).send('Link expired or invalid. Open the chat in the WhatsApp Business app.');
    const v = service.draftView(id);
    if (!v) return res.status(404).send('Draft not found');
    res.send(draftPage(v, req.query));
  });
  app.post('/ai/d/:id', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const id = Number(req.params.id);
    if (!service.checkDraftLink(id, req.query.e, req.query.s)) return res.status(403).send('Link expired or invalid.');
    let r;
    try {
      r = req.body.action === 'skip' ? service.skipDraft(id) : await service.approveDraft(id, req.body.text);
    } catch (e) { service.log('error', `черновик ${id}: ${e.message}`); r = { ok: false, error: e.message }; }
    const v = service.draftView(id);
    const text = r.ok ? (req.body.action === 'skip' ? 'Closed without sending.' : 'Sent to the client ✅') : `Not sent: ${r.error}`;
    res.send(draftPage(v, req.query, { ok: r.ok, text }));
  });

  // ---------- правила из правок Влада: Undo (подписанная ссылка 7 дней) и список (подпись или WA_ADMIN_KEY) ----------
  app.get('/ai/r/:id', (req, res) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
    const id = Number(req.params.id);
    if (!service.checkRuleLink(id, req.query.e, req.query.s)) return res.status(403).send('Link expired or invalid.');
    const rule = store.q.ruleGet.get(id);
    if (!rule) return res.status(404).send('Rule not found');
    res.send(rulePage(rule, `e=${encodeURIComponent(req.query.e)}&s=${encodeURIComponent(req.query.s)}`));
  });
  app.post('/ai/r/:id', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const id = Number(req.params.id);
    if (!service.checkRuleLink(id, req.query.e, req.query.s)) return res.status(403).send('Link expired or invalid.');
    const done = service.revokeRule(id);
    const rule = store.q.ruleGet.get(id);
    if (!rule) return res.status(404).send('Rule not found');
    res.send(rulePage(rule, `e=${encodeURIComponent(req.query.e)}&s=${encodeURIComponent(req.query.s)}`, done ? 'Rule revoked — the bot no longer uses it.' : 'Already revoked.'));
  });
  const rulesOk = (req) => service.checkRulesLink(req.query.e, req.query.s) || (cfg.ADMIN_KEY && safeEq(req.query.k, cfg.ADMIN_KEY));
  const rulesQs = (req) => (req.query.k ? `k=${encodeURIComponent(req.query.k)}` : `e=${encodeURIComponent(req.query.e)}&s=${encodeURIComponent(req.query.s)}`);
  app.get('/ai/rules', (req, res) => {
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
    if (!rulesOk(req)) return res.status(403).send('Link expired or invalid.');
    res.send(rulesPage(service.listRules(), rulesQs(req), req.query.m === 'revoked' ? 'Rule revoked.' : null));
  });
  app.post('/ai/rules/:id/revoke', (req, res) => {
    if (!rulesOk(req)) return res.status(403).send('Link expired or invalid.');
    service.revokeRule(Number(req.params.id));
    res.redirect(303, `/ai/rules?${rulesQs(req)}&m=revoked`);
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
  // 0.10.0: воронки ManyChat по скриптам и версиям (Wix — только чтение, кэш FUNNEL_WIX_CACHE_MIN)
  app.get('/admin/funnel', async (req, res) => {
    if (!adminOk(req)) return res.status(401).send('admin key required: /admin/funnel?k=…');
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 7));
    try {
      const rep = await service.funnelReport({ days });
      res.set('Cache-Control', 'no-store').send(renderFunnel(rep, { key: req.query.k || '', days }));
    } catch (e) { service.log('error', `воронка: отчёт: ${e.message}`); res.status(500).send('report failed'); }
  });
  app.get('/admin/funnel.json', async (req, res) => {
    if (!adminOk(req)) return res.status(401).end();
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 7));
    try { res.set('Cache-Control', 'no-store').json(await service.funnelReport({ days })); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });
  app.get('/admin/stats.json', (req, res) => (adminOk(req) ? res.json(service.stats()) : res.status(401).end()));
  app.post('/admin/unstop', (req, res) => {
    if (!adminOk(req)) return res.status(401).end();
    service.unstop(req.body.phone);
    res.redirect(303, `/admin?k=${encodeURIComponent(req.query.k)}`);
  });
  // сброс тестового контакта ManyChat (поле в админке): mc id из ManyChat → снова «новый» для Spot и приветствия
  app.post('/admin/mc-reset', express.urlencoded({ extended: false }), (req, res) => {
    if (!adminOk(req)) return res.status(401).end();
    const r = service.resetMcContact((req.body || {}).mc);
    res.status(r.ok ? 200 : 400).set('Cache-Control', 'no-store').type('text/plain').send(JSON.stringify(r));
  });
  // проверка ИИ на наборе переписок настоящей моделью (клиентам ничего не уходит); ~26 запросов к модели
  let evalBusy = false;
  app.get('/admin/eval', async (req, res) => {
    if (!adminOk(req)) return res.status(401).end();
    if (!service.ai || !service.ai.configured()) return res.status(400).send('ANTHROPIC_API_KEY not set');
    if (evalBusy) return res.status(429).send('eval already running');
    evalBusy = true;
    // ?only=mc — только кейсы Instagram/Messenger (2–3 запроса к модели вместо ~30)
    const filter = req.query.only === 'mc' ? (c) => c.channel === 'mc' : null;
    try { res.set('Cache-Control', 'no-store').send(renderEval(await runEval(service.ai, { studioDigits: cfg.STUDIO_WA, filter }))); } catch (e) { res.status(500).send(String(e.message)); } finally { evalBusy = false; }
  });
  app.post('/admin/reconcile', async (req, res) => {
    if (!adminOk(req)) return res.status(401).end();
    try { res.json(await service.reconcile()); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  return app;
}

module.exports = { createApp, findValue };
