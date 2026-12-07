// 0.11.1: бот отвечает только на новые сообщения клиента; старые вопросы (отвеченные или нет) — только контекст.
// Баг 7.12.2026 (MC_AI=auto, тестовый чат Влада): на вопрос про Full Body бот ответил и на вопрос, заданный несколько дней назад.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { createService } = require('../server/service');
const { createManychat, parseInbound } = require('../server/manychat');
const { fakeWix, fakeProvider, clock } = require('./helpers');
const { markNew, toMessages, createAi, SYSTEM_RULES } = require('../server/ai');

const H = 3600e3; const D = 24 * H;

function setupMc(env = {}, decisions = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-old-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_AI: 'off', WA_ADMIN_KEY: 'adm', MC_SECRET: 's', MC_API_TOKEN: 't', ...env });
  const store = openDb(dir);
  const now = clock('2026-12-03T09:00:00Z');
  const sent = [];
  const manychat = createManychat({ apiToken: cfg.MC.apiToken, base: 'https://mc.test' }, async (url, o) => { sent.push(JSON.parse(o.body)); return new Response('{"status":"success"}', { status: 200 }); });
  const A = { calls: [], queue: [...decisions] };
  const ai = { configured: () => true, async decide(i) { A.calls.push(i); return A.queue.shift() || { action: 'none', reply: '' }; } };
  const notifier = { async draft() {}, async handoff() {}, configured: () => true };
  const service = createService({ cfg, store, provider: fakeProvider().api, wix: fakeWix().api, now, ai, notifier, manychat });
  return { cfg, store, now, A, sent, service };
}
async function say(s, text, addMs = 0) {
  s.now.add(addMs);
  await s.service.handleMcInbound(parseInbound({ subscriber_id: '1984328554', channel: 'instagram', text, last_input_text: text, first_name: 'Vlad' }));
}
async function flush(s) { s.now.add(45e3); await s.service.processAiDue(); }
const lastUser = (history) => { const m = toMessages(history); return m[m.length - 1]; };
const newTexts = (history) => history.filter((h) => h.isNew).map((h) => h.text);

test('старый отвеченный вопрос + новый вопрос через дни → новым помечен только новый; старый остаётся контекстом до ответа студии', async () => {
  const s = setupMc({ MC_AI: 'auto' }, [
    { action: 'reply', reply: 'Парковка — у Тахана.', sure: true },
    { action: 'reply', reply: 'Full Body 30 минут — 360 ₪.', sure: true },
  ]);
  await say(s, 'Где можно припарковаться?');
  await flush(s);
  await say(s, 'Сколько стоит Full Body?', 4 * D);
  await flush(s);
  assert.equal(s.A.calls.length, 2);
  const h = s.A.calls[1].history;
  assert.deepEqual(newTexts(h), ['Сколько стоит Full Body?']);
  const m = toMessages(h);
  assert.equal(m[0].content, 'Где можно припарковаться?');
  assert.equal(m[1].role, 'assistant');
  assert.match(m[2].content, /^\[НОВОЕ сообщение клиента — ответь только на него; всё выше — контекст\]\nСколько стоит Full Body\?$/);
  assert.doesNotMatch(m[2].content, /припарковаться/);
});

test('старый НЕотвеченный вопрос (тикет, Влад ответил вне сервера) + новый через 3 дня → отвечаем только на новый, старый помечен «только контекст»', async () => {
  const s = setupMc({ MC_AI: 'auto' }, [
    { action: 'reply', reply: 'Может быть, 75 ₪?', sure: false }, // тикет: клиенту ничего, Влад ответил из ManyChat (серверу не видно)
    { action: 'reply', reply: 'Full Body 30 минут — 360 ₪.', sure: true },
  ]);
  await say(s, 'Сколько стоит красный фон?');
  await flush(s);
  assert.equal(s.sent.length, 0, 'тикет — клиенту ничего');
  await say(s, 'А сколько стоит Full Body?', 3 * D);
  await flush(s);
  const h = s.A.calls[1].history;
  assert.deepEqual(newTexts(h), ['А сколько стоит Full Body?']);
  const u = lastUser(h);
  assert.equal(toMessages(h).length, 1, 'одна реплика клиента: старый блок + новый блок');
  assert.match(u.content, /^\[Старые сообщения клиента \(примерно 3 дн\. назад\) — только контекст[^\]]*НЕ отвечай на них, если клиент не спросил снова\]\nСколько стоит красный фон\?\n\n\[НОВОЕ сообщение клиента — ответь только на него; всё выше — контекст\]\nА сколько стоит Full Body\?$/);
  assert.equal(s.sent.length, 1, 'ответ на новый вопрос ушёл');
});

test('клиент повторил старый вопрос → он в блоке НОВОЕ (модель отвечает); правило про повтор есть в промпте', async () => {
  const s = setupMc({ MC_AI: 'auto' }, [{ action: 'reply', reply: 'x', sure: false }, { action: 'reply', reply: 'y', sure: true }]);
  await say(s, 'Сколько стоит красный фон?');
  await flush(s);
  await say(s, 'Так сколько всё-таки стоит красный фон?', 2 * D);
  await flush(s);
  const u = lastUser(s.A.calls[1].history);
  assert.match(u.content, /\[НОВОЕ сообщение клиента[^\]]*\]\nТак сколько всё-таки стоит красный фон\?$/);
  assert.match(SYSTEM_RULES, /отвечай ТОЛЬКО на новые сообщения клиента/);
  assert.match(SYSTEM_RULES, /не повторяй ответы на вопросы, на которые уже ответили/);
  assert.match(SYSTEM_RULES, /клиент спросил это снова в новом сообщении \(тогда отвечай\)/);
});

test('несколько новых сообщений подряд (пачка) → все новые, в одном блоке', async () => {
  const s = setupMc({ MC_AI: 'auto' }, [{ action: 'reply', reply: 'ok', sure: true }]);
  await say(s, 'Привет');
  await say(s, 'хотим вдвоём', 10e3);
  await say(s, 'сколько стоит 30 минут?', 10e3);
  await flush(s);
  const h = s.A.calls[0].history;
  assert.deepEqual(newTexts(h), ['Привет', 'хотим вдвоём', 'сколько стоит 30 минут?']);
  assert.equal(lastUser(h).content, '[НОВОЕ сообщение клиента]\nПривет\nхотим вдвоём\nсколько стоит 30 минут?');
});

test('markNew: пауза > 6 ч между входящими без ответа студии — старое контекст; < 6 ч — всё новое; настройка WA_AI_NEW_GAP_HOURS', () => {
  const t0 = Date.parse('2026-12-07T01:00:00Z');
  const at = (ms) => new Date(t0 + ms).toISOString();
  const hist = [
    { dir: 'in', text: 'старый вопрос', at: at(0) },
    { dir: 'in', text: 'уточнение', at: at(H) },
    { dir: 'in', text: 'новый вопрос', at: at(8 * H) },
  ];
  assert.deepEqual(newTexts(markNew(hist)), ['новый вопрос']);
  assert.deepEqual(newTexts(markNew(hist, { gapMs: 12 * H })), ['старый вопрос', 'уточнение', 'новый вопрос']);
  const close = [{ dir: 'in', text: 'a', at: at(0) }, { dir: 'in', text: 'b', at: at(5 * H) }];
  assert.deepEqual(newTexts(markNew(close)), ['a', 'b']);
  assert.match(lastUser(markNew(hist)).content, /^\[Старые сообщения клиента \(примерно 7 ч назад\)[^\]]*\]\nстарый вопрос\nуточнение\n\n\[НОВОЕ[^\]]*\]\nновый вопрос$/);
  assert.equal(loadConfig({}).AI_NEW_GAP_HOURS, 6);
  assert.equal(loadConfig({ WA_AI_NEW_GAP_HOURS: '3' }).AI_NEW_GAP_HOURS, 3);
});

test('markNew: любое исходящее (эхо приложения WhatsApp, ответ Влада через бота, шаблон) отделяет новое; входящие до начала пачки — контекст', () => {
  const at = (h) => new Date(Date.parse('2026-12-07T08:00:00Z') + h * H).toISOString();
  const hist = [
    { dir: 'in', text: 'q1', at: at(0) },
    { dir: 'out', text: 'ответ из приложения', at: at(0.5) },
    { dir: 'in', text: 'q2 (черновик не отправлен)', at: at(1) },
    { dir: 'in', text: 'q3', at: at(2) },
  ];
  assert.deepEqual(newTexts(markNew(hist)), ['q2 (черновик не отправлен)', 'q3']);
  assert.deepEqual(newTexts(markNew(hist, { batchStartMs: Date.parse(at(1.5)) })), ['q3']);
  // ничего не подошло (часы разошлись) — новым считается последнее входящее
  assert.deepEqual(newTexts(markNew(hist, { batchStartMs: Date.parse(at(10)) })), ['q3']);
  // без пометок toMessages работает как раньше
  assert.equal(toMessages(hist)[toMessages(hist).length - 1].content, 'q2 (черновик не отправлен)\nq3');
});

test('в запрос к модели уходят пометки: старое — контекст, новое — последним (настоящий decide с мок-fetch)', async () => {
  let body;
  const ai = createAi({ apiKey: 'k', model: 'm', kb: 'KB' }, async (u, o) => { body = JSON.parse(o.body); return { ok: true, json: async () => ({ content: [{ type: 'tool_use', name: 'decide', input: { action: 'reply', reply: '360 ₪', lang: 'ru', urgency: 'normal', reason: '', sure: true } }] }) }; });
  const at = (d) => new Date(Date.parse('2026-12-01T10:00:00Z') + d * D).toISOString();
  const history = markNew([{ dir: 'in', text: 'старый', at: at(0) }, { dir: 'in', text: 'Full Body?', at: at(6) }], { batchStartMs: Date.parse(at(6)) - 5000 });
  await ai.decide({ history, context: 'CTX' });
  const last = body.messages[body.messages.length - 1].content;
  assert.ok(last.indexOf('старый') < last.indexOf('[НОВОЕ'), 'старое — до пометки нового');
  assert.match(last, /примерно 6 дн\. назад/);
  assert.ok(body.system[0].text.includes('отвечай ТОЛЬКО на новые сообщения клиента'));
});
