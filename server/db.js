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
CREATE TABLE IF NOT EXISTS links (
  code TEXT PRIMARY KEY, booking_id TEXT NOT NULL, lang TEXT NOT NULL, created_at TEXT NOT NULL,
  clicks INTEGER DEFAULT 0, last_click_at TEXT, last_target TEXT
);
`);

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
    mcLastIn: db.prepare("SELECT at, text FROM messages WHERE phone=? AND dir='in' ORDER BY id DESC LIMIT 1"),
    msgHistory: db.prepare('SELECT * FROM messages WHERE phone=? AND at>=? ORDER BY id DESC LIMIT ?'),

    draftAdd: db.prepare('INSERT INTO drafts (phone,created_at,kind,inbox_ids,client_texts,reply,decision,status) VALUES (?,?,?,?,?,?,?,?)'),
    draftGet: db.prepare('SELECT * FROM drafts WHERE id=?'),
    draftDone: db.prepare("UPDATE drafts SET status=?, sent_text=?, done_at=? WHERE id=? AND status='pending'"),
    draftsRecent: db.prepare('SELECT * FROM drafts ORDER BY id DESC LIMIT ?'),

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
    linkAdd: db.prepare('INSERT OR IGNORE INTO links (code,booking_id,lang,created_at) VALUES (?,?,?,?)'),
    linkGet: db.prepare('SELECT * FROM links WHERE code=?'),
    linkClick: db.prepare('UPDATE links SET clicks=clicks+1, last_click_at=?, last_target=? WHERE code=?'),
  };
  return { db, q, close: () => db.close() };
}

module.exports = { openDb };
