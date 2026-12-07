// SQLite на томе Railway (/data). Ключ дублей — sends.key UNIQUE, пишется ДО отправки.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

function openDb(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'whatsapp.db'));
  db.pragma('journal_mode = WAL');
  db.exec(`
CREATE TABLE IF NOT EXISTS sends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT UNIQUE NOT NULL,          -- kind:ref (в dry — dry|kind:ref)
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  phone TEXT NOT NULL,
  lang TEXT NOT NULL,
  template TEXT NOT NULL,
  params TEXT NOT NULL,              -- JSON
  button TEXT,
  meta TEXT,                         -- JSON: bookingId, startDate…
  status TEXT NOT NULL,              -- scheduled | sending | sent | failed | dry | cancelled | stale
  send_at TEXT NOT NULL,
  attempts INTEGER DEFAULT 0,
  provider_id TEXT,
  delivery TEXT,                     -- sent | delivered | read | delivery_failed …
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sends_due ON sends(status, send_at);
CREATE INDEX IF NOT EXISTS sends_provider ON sends(provider_id);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL, level TEXT NOT NULL, kind TEXT, ref TEXT, phone TEXT, msg TEXT NOT NULL, data TEXT
);
CREATE TABLE IF NOT EXISTS stoplist (phone TEXT PRIMARY KEY, reason TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bad_numbers (phone TEXT PRIMARY KEY, code TEXT, detail TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chats (phone TEXT PRIMARY KEY, last_inbound_at TEXT, last_echo_at TEXT, last_api_out_at TEXT);
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, phone TEXT NOT NULL, text TEXT, msg_id TEXT,
  status TEXT NOT NULL,              -- new | human | drafted | ai_stub | answered | skipped
  draft TEXT, note TEXT
);
-- переписка для ИИ: in — клиент; out — студия (app — Влад из приложения, ai — бот, tpl — шаблон, owner — Влад через бота)
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, at TEXT NOT NULL, dir TEXT NOT NULL, source TEXT, text TEXT
);
CREATE INDEX IF NOT EXISTS messages_phone ON messages(phone, at);
-- черновики ИИ и передачи: Влад открывает /ai/d/<id>, правит и отправляет
CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, created_at TEXT NOT NULL, kind TEXT NOT NULL, -- draft | handoff
  inbox_ids TEXT, client_texts TEXT, reply TEXT, decision TEXT, status TEXT NOT NULL, -- pending | sent | skipped
  sent_text TEXT, done_at TEXT
);
CREATE TABLE IF NOT EXISTS webhook_seen (id TEXT PRIMARY KEY, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
-- коды кнопки «выбрать новое время» (confirm): /b/<code> → бронь; сама ссылка Wix строится в момент нажатия
-- бонусы Instagram (ManyChat): подписка — раз на аккаунт и раз на email; сторис — раз в MC_STORY_DAYS
CREATE TABLE IF NOT EXISTS mc_coins (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, mc_key TEXT NOT NULL, email TEXT, kind TEXT NOT NULL, -- follow | story
  amount INTEGER NOT NULL, status TEXT NOT NULL,   -- awarding | ok | failed | refused
  idem TEXT, error TEXT, wix_contact TEXT, wix_account TEXT, updated_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS mc_coins_follow_key ON mc_coins(mc_key) WHERE kind='follow' AND status IN ('ok','awarding');
CREATE UNIQUE INDEX IF NOT EXISTS mc_coins_follow_email ON mc_coins(email) WHERE kind='follow' AND status IN ('ok','awarding');
CREATE INDEX IF NOT EXISTS mc_coins_story ON mc_coins(kind, status, at);
-- правила из правок Влада (0.6.3): подмешиваются в системный промпт ИИ, пока status='active'
CREATE TABLE IF NOT EXISTS learned_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, created_at TEXT NOT NULL, draft_id INTEGER,
  status TEXT NOT NULL DEFAULT 'active', -- active | revoked
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS learned_rules_status ON learned_rules(status, id);
-- воронка A (0.8.0): гость Spot через Instagram. Один ряд на контакт ManyChat (subscriber id).
CREATE TABLE IF NOT EXISTS mc_spot (
  mc TEXT PRIMARY KEY, scan_at TEXT, click_at TEXT, last_at TEXT, reg_at TEXT,
  event_id TEXT, name TEXT, lang TEXT, gallery_url TEXT, gift_url TEXT, closes_at TEXT, email_opt_out INTEGER DEFAULT 0,
  stopped_at TEXT, stop_reason TEXT, replied_a4_at TEXT, name_conflict INTEGER DEFAULT 0, gift_deadline TEXT, marketing INTEGER DEFAULT 1, offer_url TEXT, no_deadline INTEGER DEFAULT 0,
  prev_reg_at TEXT, prev_event_id TEXT, prev_closes_at TEXT, prev_marketing INTEGER, prev_opt INTEGER, -- прошлая регистрация (письма её цепочки)
  last_click_at TEXT, -- последнее нажатие кнопки в этом визите (повторное нажатие сдвигает A3)
  last_opt INTEGER, last_marketing INTEGER, -- согласия последней регистрации (вторая почта пары) — только для оценки её писем
  last_reg_at TEXT, -- последняя регистрация того же события (повтор формы / пара): d0 = last_reg_at + 5 мин
  channel TEXT, -- 0.8.3: канал ManyChat текущего визита: ig | fb | tt (NULL = ig, записи до 0.8.3)
  updated_at TEXT NOT NULL
);
-- серверные сообщения воронок A (A1n, A2n, A3, A4) и B (B3). key UNIQUE (spot:<mc>:<step> / follow:<mc>:B3) — раз на гостя;
-- status: scheduled | sending | sent | dry | skipped | cancelled | failed. sending ставится ДО отправки.
CREATE TABLE IF NOT EXISTS mc_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, mc TEXT NOT NULL, step TEXT NOT NULL,
  status TEXT NOT NULL, send_at TEXT, desired_at TEXT, reason TEXT, meta TEXT, variant TEXT,
  sent_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS mc_jobs_due ON mc_jobs(status, send_at);
CREATE INDEX IF NOT EXISTS mc_jobs_mc ON mc_jobs(mc);
-- 0.8.2: «человек сам написал» → ava-spot-server POST /api/spot/lead (метка Wix «Ads: Lead» ставит Spot).
-- key UNIQUE lead:<channel>:<mc|phone>:<день по Израилю> — один вызов на человека в сутки.
-- status: pending | sending | matched | unmatched | rejected (4xx, без повторов) | failed (повторы кончились)
CREATE TABLE IF NOT EXISTS lead_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, channel TEXT NOT NULL, who TEXT NOT NULL, body TEXT NOT NULL,
  status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next_at TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  source TEXT -- 0.8.3: реальный канал ig | fb | tt | wa (channel для Spot у ManyChat всегда 'ig')
);
CREATE INDEX IF NOT EXISTS lead_reports_due ON lead_reports(status, next_at);
-- 0.9.0: перенос по просьбе клиента в чате. Одна строка — одна попытка переноса в одном чате (chat = телефон E.164 или mc:<id>).
-- status: need_contact (ждём телефон/email) | offered (варианты отправлены) | requested (запрос Владу) | confirming | done |
--         failed | declined | link (≥ 24 ч — дана ссылка самопереноса) | handoff | expired
CREATE TABLE IF NOT EXISTS reschedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL, booking_id TEXT, old_start TEXT, lang TEXT NOT NULL,
  offers TEXT, chosen TEXT, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reschedules_chat ON reschedules(chat, id);
-- 0.10.0: аналитика воронок ManyChat. Одна строка — одно сообщение скрипта контакту (welcome / story / lang) с версией текста.
-- token — короткий код для /go/<token> (клик однозначно = контакт + версия). status: sent | pending (черновик Владу) | skipped | cancelled
CREATE TABLE IF NOT EXISTS funnel_sends (
  id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT UNIQUE NOT NULL, mc_key TEXT NOT NULL, script TEXT NOT NULL, version TEXT NOT NULL,
  lang TEXT, target TEXT, redirect INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, draft_id INTEGER, meta TEXT,
  created_at TEXT NOT NULL, sent_at TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS funnel_sends_sent ON funnel_sends(script, status, sent_at);
CREATE INDEX IF NOT EXISTS funnel_sends_key ON funnel_sends(mc_key, script);
CREATE INDEX IF NOT EXISTS funnel_sends_draft ON funnel_sends(draft_id);
-- клики /go/<token>: все (первый и повторные); bot=1 — превью ссылок / роботы / HEAD (в конверсию не идут)
CREATE TABLE IF NOT EXISTS funnel_clicks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL, at TEXT NOT NULL, bot INTEGER NOT NULL DEFAULT 0, ua TEXT, ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS funnel_clicks_token ON funnel_clicks(token, at);
CREATE TABLE IF NOT EXISTS links (
  code TEXT PRIMARY KEY, booking_id TEXT NOT NULL, lang TEXT NOT NULL, created_at TEXT NOT NULL,
  clicks INTEGER DEFAULT 0, last_click_at TEXT, last_target TEXT
);
`);

  // миграция: колонка name_conflict (базы, созданные ранними сборками 0.8.0)
  const spotCols = db.prepare('PRAGMA table_info(mc_spot)').all().map((c) => c.name);
  for (const [c, def] of [['name_conflict', 'INTEGER DEFAULT 0'], ['gift_deadline', 'TEXT'], ['marketing', 'INTEGER DEFAULT 1'], ['offer_url', 'TEXT'], ['no_deadline', 'INTEGER DEFAULT 0'], ['prev_reg_at', 'TEXT'], ['prev_event_id', 'TEXT'], ['prev_closes_at', 'TEXT'], ['prev_marketing', 'INTEGER'], ['prev_opt', 'INTEGER'], ['last_reg_at', 'TEXT'], ['last_click_at', 'TEXT'], ['last_opt', 'INTEGER'], ['last_marketing', 'INTEGER'], ['channel', 'TEXT']]) if (!spotCols.includes(c)) db.exec(`ALTER TABLE mc_spot ADD COLUMN ${c} ${def}`);
  const leadCols = db.prepare('PRAGMA table_info(lead_reports)').all().map((c) => c.name);
  if (!leadCols.includes('source')) db.exec('ALTER TABLE lead_reports ADD COLUMN source TEXT');

  const q = {
    insertSend: db.prepare(`INSERT OR IGNORE INTO sends (key,kind,ref,phone,lang,template,params,button,meta,status,send_at,created_at,updated_at)
      VALUES (@key,@kind,@ref,@phone,@lang,@template,@params,@button,@meta,@status,@send_at,@now,@now)`),
    getSendByKey: db.prepare('SELECT * FROM sends WHERE key=?'),
    getSend: db.prepare('SELECT * FROM sends WHERE id=?'),
    due: db.prepare("SELECT * FROM sends WHERE status='scheduled' AND send_at<=? ORDER BY send_at LIMIT 50"),
    claim: db.prepare("UPDATE sends SET status='sending', attempts=attempts+1, updated_at=? WHERE id=? AND status='scheduled'"),
    setStatus: db.prepare('UPDATE sends SET status=?, error=?, updated_at=? WHERE id=?'),
    reschedule: db.prepare("UPDATE sends SET status='scheduled', send_at=?, error=?, updated_at=? WHERE id=?"),
    markSent: db.prepare("UPDATE sends SET status='sent', provider_id=?, delivery='queued', error=NULL, updated_at=? WHERE id=?"),
    byProvider: db.prepare('SELECT * FROM sends WHERE provider_id=?'),
    setDelivery: db.prepare('UPDATE sends SET delivery=?, error=COALESCE(?, error), updated_at=? WHERE id=?'),
    recentSends: db.prepare('SELECT * FROM sends ORDER BY id DESC LIMIT ?'),
    countByStatus: db.prepare('SELECT kind, status, delivery, COUNT(*) n FROM sends WHERE created_at>=? GROUP BY kind, status, delivery'),
    stuck: db.prepare("SELECT * FROM sends WHERE status='sending' AND updated_at<?"),

    event: db.prepare('INSERT INTO events (at,level,kind,ref,phone,msg,data) VALUES (?,?,?,?,?,?,?)'),
    events: db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?'),

    stopGet: db.prepare('SELECT * FROM stoplist WHERE phone=?'),
    stopAdd: db.prepare('INSERT OR REPLACE INTO stoplist (phone,reason,at) VALUES (?,?,?)'),
    stopDel: db.prepare('DELETE FROM stoplist WHERE phone=?'),
    stopAll: db.prepare('SELECT * FROM stoplist ORDER BY at DESC'),

    badGet: db.prepare('SELECT * FROM bad_numbers WHERE phone=?'),
    badAdd: db.prepare('INSERT OR REPLACE INTO bad_numbers (phone,code,detail,at) VALUES (?,?,?,?)'),
    badDel: db.prepare('DELETE FROM bad_numbers WHERE phone=?'),
    badAll: db.prepare('SELECT * FROM bad_numbers ORDER BY at DESC'),

    chatGet: db.prepare('SELECT * FROM chats WHERE phone=?'),
    chatUpsert: db.prepare(`INSERT INTO chats (phone,last_inbound_at,last_echo_at,last_api_out_at) VALUES (@phone,@inb,@echo,@out)
      ON CONFLICT(phone) DO UPDATE SET
        last_inbound_at=COALESCE(@inb,last_inbound_at), last_echo_at=COALESCE(@echo,last_echo_at), last_api_out_at=COALESCE(@out,last_api_out_at)`),

    inboxAdd: db.prepare('INSERT INTO inbox (at,phone,text,msg_id,status) VALUES (?,?,?,?,?)'),
    inboxSet: db.prepare('UPDATE inbox SET status=?, draft=COALESCE(?,draft), note=? WHERE id=?'),
    inboxGet: db.prepare('SELECT * FROM inbox WHERE id=?'),
    inboxRecent: db.prepare('SELECT * FROM inbox ORDER BY id DESC LIMIT ?'),

    inboxNewByPhone: db.prepare("SELECT * FROM inbox WHERE phone=? AND status='new' ORDER BY id"),
    inboxPendingPhones: db.prepare("SELECT phone, MAX(at) last FROM inbox WHERE status='new' GROUP BY phone HAVING MAX(at)<=?"),

    msgAdd: db.prepare('INSERT INTO messages (phone,at,dir,source,text) VALUES (?,?,?,?,?)'),
    msgHasSource: db.prepare('SELECT 1 x FROM messages WHERE phone=? AND source=? LIMIT 1'),
    mcLastIn: db.prepare("SELECT at, text FROM messages WHERE phone=? AND dir='in' ORDER BY id DESC LIMIT 1"),
    msgHistory: db.prepare('SELECT * FROM messages WHERE phone=? AND at>=? ORDER BY id DESC LIMIT ?'),

    draftAdd: db.prepare('INSERT INTO drafts (phone,created_at,kind,inbox_ids,client_texts,reply,decision,status) VALUES (?,?,?,?,?,?,?,?)'),
    draftGet: db.prepare('SELECT * FROM drafts WHERE id=?'),
    draftDone: db.prepare("UPDATE drafts SET status=?, sent_text=?, done_at=? WHERE id=? AND status='pending'"),
    draftsRecent: db.prepare('SELECT * FROM drafts ORDER BY id DESC LIMIT ?'),
    draftsPending: db.prepare("SELECT id, phone, created_at, kind, decision FROM drafts WHERE status='pending' ORDER BY id"),

    seen: db.prepare('INSERT OR IGNORE INTO webhook_seen (id,at) VALUES (?,?)'),
    kvGet: db.prepare('SELECT v FROM kv WHERE k=?'),
    kvSet: db.prepare('INSERT OR REPLACE INTO kv (k,v) VALUES (?,?)'),

    coinsAdd: db.prepare('INSERT INTO mc_coins (at,mc_key,email,kind,amount,status,idem) VALUES (?,?,?,?,?,?,?)'),
    coinsSet: db.prepare('UPDATE mc_coins SET status=?, error=?, wix_contact=COALESCE(?,wix_contact), wix_account=COALESCE(?,wix_account), updated_at=? WHERE id=?'),
    coinsFollowByKey: db.prepare("SELECT * FROM mc_coins WHERE kind='follow' AND status IN ('ok','awarding') AND mc_key=? LIMIT 1"),
    coinsFollowByEmail: db.prepare("SELECT * FROM mc_coins WHERE kind='follow' AND status IN ('ok','awarding') AND email=? LIMIT 1"),
    coinsStoryRecentByKey: db.prepare("SELECT * FROM mc_coins WHERE kind='story' AND status IN ('ok','awarding') AND mc_key=? AND at>=? ORDER BY id DESC LIMIT 1"),
    coinsStoryRecentByEmail: db.prepare("SELECT * FROM mc_coins WHERE kind='story' AND status IN ('ok','awarding') AND email=? AND at>=? ORDER BY id DESC LIMIT 1"),
    coinsRecent: db.prepare('SELECT * FROM mc_coins ORDER BY id DESC LIMIT ?'),
    switchTemplate: db.prepare('UPDATE sends SET template=?, button=?, error=?, updated_at=? WHERE id=?'),
    ruleAdd: db.prepare("INSERT INTO learned_rules (text,created_at,draft_id,status) VALUES (?,?,?,'active')"),
    ruleGet: db.prepare('SELECT * FROM learned_rules WHERE id=?'),
    rulesActive: db.prepare("SELECT * FROM learned_rules WHERE status='active' ORDER BY id"),
    rulesAll: db.prepare('SELECT * FROM learned_rules ORDER BY id DESC LIMIT ?'),
    ruleRevoke: db.prepare("UPDATE learned_rules SET status='revoked', revoked_at=? WHERE id=? AND status='active'"),
    ruleByDraft: db.prepare('SELECT * FROM learned_rules WHERE draft_id=?'),
    spotGet: db.prepare('SELECT * FROM mc_spot WHERE mc=?'),
    // channel (0.8.3): канал визита — скан и нажатие приходят из автоматизации своего канала (ig | fb | tt)
    spotScan: db.prepare(`INSERT INTO mc_spot (mc,scan_at,last_at,channel,updated_at) VALUES (@mc,@at,@at,@ch,@at)
      ON CONFLICT(mc) DO UPDATE SET scan_at=@at, click_at=NULL, last_click_at=NULL, last_at=@at, channel=@ch, updated_at=@at`),
    spotClick: db.prepare(`INSERT INTO mc_spot (mc,click_at,last_click_at,last_at,channel,updated_at) VALUES (@mc,@at,@at,@at,@ch,@at)
      ON CONFLICT(mc) DO UPDATE SET click_at=COALESCE(click_at,@at), last_click_at=@at, last_at=@at, channel=@ch, updated_at=@at`),
    // src из Spot (/mc/spot/registered, mc-status) — подтверждение канала
    spotSetCh: db.prepare('UPDATE mc_spot SET channel=?, updated_at=? WHERE mc=?'),
    spotLast: db.prepare('UPDATE mc_spot SET last_at=?, updated_at=? WHERE mc=?'),
    // STOP навсегда — и до первого скана (строка создаётся)
    spotStopAny: db.prepare(`INSERT INTO mc_spot (mc,stopped_at,stop_reason,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(mc) DO UPDATE SET stopped_at=COALESCE(stopped_at,excluded.stopped_at), stop_reason=COALESCE(stop_reason,excluded.stop_reason), updated_at=excluded.updated_at`),
    spotReg: db.prepare(`INSERT INTO mc_spot (mc,reg_at,last_reg_at,last_opt,last_marketing,event_id,name,lang,gallery_url,gift_url,closes_at,email_opt_out,marketing,gift_deadline,offer_url,no_deadline,updated_at)
      VALUES (@mc,@reg_at,@reg_at,@opt,@marketing,@event_id,@name,@lang,@gallery_url,@gift_url,@closes_at,@opt,@marketing,@gift_deadline,@offer_url,@no_deadline,@now)
      ON CONFLICT(mc) DO UPDATE SET
        -- то же событие (повтор формы): первая регистрация побеждает; другое имя → name_conflict (тексты без имени)
        name_conflict=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id
          THEN (CASE WHEN name IS NOT NULL AND @name IS NOT NULL AND lower(trim(name))<>lower(trim(@name)) THEN 1 ELSE name_conflict END) ELSE 0 END,
        name=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id THEN COALESCE(name,@name) ELSE @name END,
        lang=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id THEN COALESCE(lang,@lang) ELSE @lang END,
        gallery_url=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id THEN COALESCE(gallery_url,@gallery_url) ELSE @gallery_url END,
        gift_url=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id THEN COALESCE(gift_url,@gift_url) ELSE @gift_url END,
        closes_at=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id THEN COALESCE(closes_at,@closes_at) ELSE @closes_at END,
        -- согласия не сливаются: остаются от первой регистрации (при отправке решает mc-status по владельцу mc);
        -- согласия повторной регистрации (вторая почта) — в last_opt / last_marketing, только для оценки её писем (правило 4)
        email_opt_out=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id THEN email_opt_out ELSE @opt END,
        marketing=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id THEN COALESCE(marketing,@marketing) ELSE @marketing END,
        last_opt=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id AND @reg_at < COALESCE(last_reg_at,reg_at) THEN last_opt ELSE @opt END,
        last_marketing=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id AND @reg_at < COALESCE(last_reg_at,reg_at) THEN last_marketing ELSE @marketing END,
        -- новое событие: прошлая регистрация уходит в prev_* (её письма ещё идут)
        prev_reg_at=CASE WHEN reg_at IS NOT NULL AND event_id IS NOT @event_id THEN reg_at ELSE prev_reg_at END,
        prev_event_id=CASE WHEN reg_at IS NOT NULL AND event_id IS NOT @event_id THEN event_id ELSE prev_event_id END,
        prev_closes_at=CASE WHEN reg_at IS NOT NULL AND event_id IS NOT @event_id THEN closes_at ELSE prev_closes_at END,
        prev_marketing=CASE WHEN reg_at IS NOT NULL AND event_id IS NOT @event_id THEN marketing ELSE prev_marketing END,
        prev_opt=CASE WHEN reg_at IS NOT NULL AND event_id IS NOT @event_id THEN email_opt_out ELSE prev_opt END,
        no_deadline=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id THEN no_deadline ELSE @no_deadline END,
        offer_url=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id THEN COALESCE(offer_url,@offer_url) ELSE @offer_url END,
        gift_deadline=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id THEN gift_deadline ELSE @gift_deadline END, -- дедлайн — от первой регистрации
        replied_a4_at=CASE WHEN event_id IS @event_id THEN replied_a4_at ELSE NULL END,
        -- время последней регистрации (повтор того же события — max; новое событие — заново); данные первой не трогаем
        last_reg_at=CASE WHEN reg_at IS NOT NULL AND event_id IS @event_id THEN MAX(COALESCE(last_reg_at,reg_at),@reg_at) ELSE @reg_at END,
        reg_at=CASE WHEN event_id IS @event_id THEN COALESCE(reg_at,@reg_at) ELSE @reg_at END,
        event_id=@event_id, updated_at=@now`),
    spotStop: db.prepare('UPDATE mc_spot SET stopped_at=COALESCE(stopped_at,?), stop_reason=COALESCE(stop_reason,?), updated_at=? WHERE mc=?'),
    spotReplied: db.prepare('UPDATE mc_spot SET replied_a4_at=?, updated_at=? WHERE mc=? AND replied_a4_at IS NULL'),
    spotCounts: db.prepare(`SELECT COUNT(scan_at) scans, COUNT(click_at) clicks, COUNT(reg_at) registered, COUNT(replied_a4_at) repliedA4,
      COUNT(stopped_at) stopped FROM mc_spot WHERE updated_at>=?`),
    spotCountsByCh: db.prepare(`SELECT COALESCE(channel,'ig') ch, COUNT(scan_at) scans, COUNT(click_at) clicks, COUNT(reg_at) registered, COUNT(replied_a4_at) repliedA4,
      COUNT(stopped_at) stopped FROM mc_spot WHERE updated_at>=? GROUP BY COALESCE(channel,'ig')`),
    jobAdd: db.prepare(`INSERT OR IGNORE INTO mc_jobs (key,mc,step,status,send_at,desired_at,reason,meta,created_at,updated_at)
      VALUES (@key,@mc,@step,@status,@send_at,@desired_at,@reason,@meta,@now,@now)`),
    jobGet: db.prepare('SELECT * FROM mc_jobs WHERE key=?'),
    jobById: db.prepare('SELECT * FROM mc_jobs WHERE id=?'),
    jobsDue: db.prepare("SELECT * FROM mc_jobs WHERE status='scheduled' AND send_at<=? ORDER BY send_at LIMIT 50"),
    jobPlan: db.prepare("UPDATE mc_jobs SET status=?, send_at=?, desired_at=?, reason=?, meta=COALESCE(?,meta), updated_at=? WHERE id=? AND status IN ('scheduled','skipped')"),
    jobClaim: db.prepare("UPDATE mc_jobs SET status='sending', updated_at=? WHERE id=? AND status='scheduled' AND send_at<=?"),
    jobDone: db.prepare('UPDATE mc_jobs SET status=?, reason=?, variant=COALESCE(?,variant), sent_at=COALESCE(?,sent_at), updated_at=? WHERE id=?'),
    jobRetry: db.prepare("UPDATE mc_jobs SET status='scheduled', send_at=?, reason=?, updated_at=? WHERE id=? AND status='sending'"),
    jobMeta: db.prepare('UPDATE mc_jobs SET meta=?, updated_at=? WHERE id=?'), // 0.11.2: счётчик пересчётов (защита от цикла)
    jobCancel: db.prepare("UPDATE mc_jobs SET status='cancelled', reason=?, updated_at=? WHERE key=? AND status IN ('scheduled','skipped')"),
    // все задания контакта (правило 4 — другие сообщения этому человеку)
    jobsByMc: db.prepare('SELECT * FROM mc_jobs WHERE mc=?'),
    // наши обычные исходящие в чат (ИИ, черновики Влада, сторис, коины, приветствие) — кроме сообщений воронки (source='spot')
    msgOutSince: db.prepare("SELECT at, source FROM messages WHERE phone=? AND dir='out' AND (source IS NULL OR source<>'spot') AND at>=?"),
    // последнее реально отправленное серверное DM воронки A (A1i/A3/A4) — для d0 в Spot (раунд 14: d0 ≥ lastDmAt + 30 мин)
    jobLastDm: db.prepare("SELECT MAX(sent_at) at FROM mc_jobs WHERE mc=? AND step IN ('A1i','A3','A4') AND status='sent'"),
    jobCounts: db.prepare('SELECT step, status, COUNT(*) n FROM mc_jobs WHERE created_at>=? GROUP BY step, status'),
    jobsStuck: db.prepare("SELECT * FROM mc_jobs WHERE status='sending' AND updated_at<?"),
    leadAdd: db.prepare(`INSERT OR IGNORE INTO lead_reports (key,channel,source,who,body,status,next_at,created_at,updated_at)
      VALUES (@key,@channel,@source,@who,@body,'pending',@now,@now,@now)`),
    leadGet: db.prepare('SELECT * FROM lead_reports WHERE key=?'),
    leadClaim: db.prepare("UPDATE lead_reports SET status='sending', tries=tries+1, updated_at=? WHERE id=? AND status='pending'"),
    leadDone: db.prepare('UPDATE lead_reports SET status=?, error=?, next_at=NULL, updated_at=? WHERE id=?'),
    leadRetry: db.prepare("UPDATE lead_reports SET status='pending', error=?, next_at=?, updated_at=? WHERE id=?"),
    leadDue: db.prepare("SELECT * FROM lead_reports WHERE status='pending' AND next_at<=? ORDER BY id LIMIT 50"),
    leadStuck: db.prepare("SELECT * FROM lead_reports WHERE status='sending' AND updated_at<?"),
    leadCounts: db.prepare('SELECT channel, source, status, COUNT(*) n FROM lead_reports WHERE created_at>=? GROUP BY channel, source, status'),
    rsAdd: db.prepare('INSERT INTO reschedules (chat,booking_id,old_start,lang,offers,status,created_at,updated_at) VALUES (@chat,@booking_id,@old_start,@lang,@offers,@status,@now,@now)'),
    rsGet: db.prepare('SELECT * FROM reschedules WHERE id=?'),
    rsLast: db.prepare('SELECT * FROM reschedules WHERE chat=? ORDER BY id DESC LIMIT 1'),
    rsSet: db.prepare('UPDATE reschedules SET status=?, error=?, updated_at=? WHERE id=?'),
    rsUpdate: db.prepare('UPDATE reschedules SET booking_id=@booking_id, old_start=@old_start, lang=@lang, offers=@offers, status=@status, updated_at=@now WHERE id=@id'),
    rsChoose: db.prepare("UPDATE reschedules SET chosen=?, status='requested', updated_at=? WHERE id=? AND status='offered'"),
    rsClaim: db.prepare("UPDATE reschedules SET status=?, updated_at=? WHERE id=? AND status='requested'"),
    rsRecent: db.prepare('SELECT * FROM reschedules ORDER BY id DESC LIMIT ?'),
    funnelAdd: db.prepare(`INSERT INTO funnel_sends (token,mc_key,script,version,lang,target,redirect,status,draft_id,meta,created_at,sent_at,updated_at)
      VALUES (@token,@mc_key,@script,@version,@lang,@target,@redirect,@status,@draft_id,@meta,@now,@sent_at,@now)`),
    funnelByToken: db.prepare('SELECT * FROM funnel_sends WHERE token=?'),
    funnelById: db.prepare('SELECT * FROM funnel_sends WHERE id=?'),
    funnelSetStatus: db.prepare("UPDATE funnel_sends SET status=@status, sent_at=CASE WHEN @status='sent' THEN COALESCE(sent_at,@now) ELSE sent_at END, draft_id=COALESCE(@draft_id,draft_id), updated_at=@now WHERE id=@id AND status IN ('pending','sent')"),
    funnelByDraft: db.prepare("SELECT * FROM funnel_sends WHERE draft_id=? AND status='pending'"),
    funnelLastVersion: db.prepare("SELECT version FROM funnel_sends WHERE mc_key=? AND script=? AND status='sent' ORDER BY id DESC LIMIT 1"),
    funnelSentBetween: db.prepare("SELECT * FROM funnel_sends WHERE status='sent' AND sent_at>=? AND sent_at<=? ORDER BY id"),
    funnelClickAdd: db.prepare('INSERT INTO funnel_clicks (token,at,bot,ua,ip_hash) VALUES (?,?,?,?,?)'),
    funnelClicks: db.prepare('SELECT * FROM funnel_clicks WHERE token=? ORDER BY id'),
    funnelClicksBetween: db.prepare(`SELECT c.*, s.mc_key, s.id send_id FROM funnel_clicks c JOIN funnel_sends s ON s.token=c.token
      WHERE c.bot=0 AND c.at>=? AND c.at<? ORDER BY c.at`),
    // входящие клиента (не отметки сторис) — для «ответил» и поиска email
    msgInAfter: db.prepare("SELECT at, text FROM messages WHERE phone=? AND dir='in' AND source IS NULL AND at>? AND at<=? ORDER BY id"),
    msgInAll: db.prepare("SELECT at, text FROM messages WHERE phone=? AND dir='in' AND source IS NULL ORDER BY id"),
    coinsStoryOkBetween: db.prepare("SELECT * FROM mc_coins WHERE mc_key=? AND kind='story' AND status='ok' AND at>=? AND at<=? ORDER BY id"),
    linkAdd: db.prepare('INSERT OR IGNORE INTO links (code,booking_id,lang,created_at) VALUES (?,?,?,?)'),
    linkGet: db.prepare('SELECT * FROM links WHERE code=?'),
    linkClick: db.prepare('UPDATE links SET clicks=clicks+1, last_click_at=?, last_target=? WHERE code=?'),
  };
  return { db, q, close: () => db.close() };
}

module.exports = { openDb };
