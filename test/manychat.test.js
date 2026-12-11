// ManyChat (Instagram Direct / Facebook Messenger): вход /mc/inbound (секрет, разбор, 200 {}), debounce, режимы off/draft/auto,
// отправка через ManyChat API (мок), 24-часовое окно, тишина после передачи / ответа Влада, ключ mc:<id> отдельно от телефонов.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { createService } = require('../server/service');
const { createApp } = require('../server/app');
const { createManychat, parseInbound } = require('../server/manychat');
const { createNotifier } = require('../server/notify');
const { fakeWix, fakeProvider, clock } = require('./helpers');
const { runEval } = require('../server/eval');

// мок ManyChat API: запоминает запросы, отвечает как ManyChat ({status:'success'} или ошибка с кодом)
function mcApi() {
  const M = { calls: [], fail: null };
  M.fetch = async (url, o) => {
    M.calls.push({ url, headers: o.headers, body: JSON.parse(o.body) });
    if (M.fail) { const f = M.fail; M.fail = null; return new Response(JSON.stringify(f.body), { status: f.status }); }
    return new Response(JSON.stringify({ status: 'success' }), { status: 200 });
  };
  return M;
}
function fakeAi(decisions) {
  const A = { calls: [], queue: [...decisions] };
  A.api = { configured: () => true, async decide(input) { A.calls.push(input); return A.queue.shift() || { action: 'none', reply: '' }; } };
  return A;
}
function fakeNotifier() {
  const N = { drafts: [], handoffs: [] };
  N.api = { async draft(p) { N.drafts.push(p); }, async handoff(p) { N.handoffs.push(p); }, configured: () => true };
  return N;
}

function setupMc(env = {}, decisions = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-mc-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_AI: 'off', WA_ADMIN_KEY: 'adm', MC_SECRET: 'mc-sec', MC_API_TOKEN: 'mc-tok', ...env });
  const store = openDb(dir);
  const now = clock('2026-12-03T12:40:00Z');
  const M = mcApi();
  const manychat = createManychat({ apiToken: cfg.MC.apiToken, base: 'https://mc.test' }, M.fetch);
  const A = fakeAi(decisions);
  const N = fakeNotifier();
  const P = fakeProvider();
  const service = createService({ cfg, store, provider: P.api, wix: fakeWix().api, now, ai: A.api, notifier: N.api, manychat });
  return { cfg, store, now, M, A, N, P, service };
}
const msg = (o = {}) => ({ subscriber_id: '123456789', channel: 'instagram', text: 'Сколько стоит съёмка?', first_name: 'Anna', last_name: 'K', ig_username: 'anna.tlv', language: 'ru_RU', last_input_text: 'Сколько стоит съёмка?', ...o });
async function inbound(s, o, addMs = 0) {
  s.now.add(addMs);
  return s.service.handleMcInbound(parseInbound(msg(o)));
}

async function boot(env = {}) {
  const s = setupMc(env);
  const app = createApp({ cfg: s.cfg, service: s.service, store: s.store, provider: s.P.api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  return { ...s, base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

test('config: MC_AI off|draft|auto (on = auto), по умолчанию off; секретов в коде нет', () => {
  assert.equal(loadConfig({}).MC.AI, 'off');
  assert.equal(loadConfig({ MC_AI: 'draft' }).MC.AI, 'draft');
  assert.equal(loadConfig({ MC_AI: 'auto' }).MC.AI, 'auto');
  assert.equal(loadConfig({ MC_AI: 'on' }).MC.AI, 'auto');
  assert.equal(loadConfig({ MC_AI: 'yes!' }).MC.AI, 'off');
  assert.equal(loadConfig({}).MC.secret, '');
  assert.equal(loadConfig({}).MC.apiToken, '');
});

test('parseInbound: поля ManyChat, пустые/неподставленные переменные, канал, text → last_input_text', () => {
  const m = parseInbound(msg({ ig_username: '@anna.tlv', last_name: '{{last_name}}' }));
  assert.equal(m.key, 'mc:123456789'); assert.equal(m.channel, 'instagram');
  assert.equal(m.igUsername, 'anna.tlv'); assert.equal(m.lastName, '');
  assert.equal(parseInbound(msg({ channel: 'facebook' })).channel, 'facebook');
  assert.equal(parseInbound(msg({ channel: 'messenger' })).channel, 'facebook');
  assert.equal(parseInbound(msg({ text: '', last_input_text: 'запасной' })).text, 'запасной');
  assert.equal(parseInbound(msg({ subscriber_id: 'abc' })), null);
  assert.equal(parseInbound(msg({ subscriber_id: '' })), null);
  assert.equal(parseInbound(null), null);
  assert.equal(parseInbound(msg({ live_chat_url: 'https://evil.example/x' })).liveChatUrl, '');
  assert.equal(parseInbound(msg({ live_chat_url: 'https://app.manychat.com/fb1/chat/123' })).liveChatUrl, 'https://app.manychat.com/fb1/chat/123');
  assert.equal(parseInbound(msg({ bot_off: 'true' })).botOff, true);
});

test('/mc/inbound: без секрета / неверный — 401; без subscriber_id — 400; верный — сразу 200 и пустой JSON, сообщение в inbox', async () => {
  const a = await boot({ MC_AI: 'draft' });
  const post = (headers, body) => fetch(`${a.base}/mc/inbound`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await post({}, msg())).status, 401);
  assert.equal((await post({ 'X-AVA-Key': 'wrong' }, msg())).status, 401);
  assert.equal((await post({ 'X-AVA-Key': 'mc-sec' }, { text: 'hi' })).status, 400);
  const r = await post({ 'X-AVA-Key': 'mc-sec' }, msg());
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), {}, 'без контента: ManyChat сам клиенту ничего не шлёт');
  const r2 = await fetch(`${a.base}/mc/inbound`, { method: 'POST', headers: { Authorization: 'Bearer mc-sec', 'Content-Type': 'text/plain' }, body: JSON.stringify(msg({ text: 'и ещё вопрос' })) });
  assert.equal(r2.status, 200, 'Bearer и тело без application/json тоже принимаются');
  const inbox = a.store.q.inboxRecent.all(5);
  assert.equal(inbox.length, 2);
  assert.ok(inbox.every((x) => x.phone === 'mc:123456789' && x.status === 'new'));
  assert.equal(a.M.calls.length, 0, 'вход сам ничего не отправляет');
  a.close();
});

test('/mc/inbound закрыт, если MC_SECRET не задан', async () => {
  const a = await boot({ MC_SECRET: '' });
  const r = await fetch(`${a.base}/mc/inbound`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AVA-Key': '' }, body: JSON.stringify(msg()) });
  assert.equal(r.status, 401);
  a.close();
});

test('/health показывает режим ManyChat без секретов', async () => {
  const a = await boot({ MC_AI: 'draft' });
  const j = await (await fetch(`${a.base}/health`)).json();
  assert.equal(j.mc, 'draft');
  assert.doesNotMatch(JSON.stringify(j), /mc-sec|mc-tok/);
  a.close();
});

test('off: входящие только сохраняются, модель не вызывается', async () => {
  const s = setupMc({ MC_AI: 'off' }, [{ action: 'reply', reply: 'x' }]);
  await inbound(s, {});
  s.now.add(60e3);
  await s.service.processAiDue();
  assert.equal(s.A.calls.length, 0);
  assert.equal(s.store.q.inboxRecent.all(1)[0].status, 'human');
});

test('debounce: несколько сообщений подряд → один вызов модели после тишины; draft → черновик в Telegram, клиенту ничего', async () => {
  const s = setupMc({ MC_AI: 'draft' }, [{ action: 'reply', reply: 'Full Body 30 минут — 360 ₪. Запись: https://www.anivea.com/book-online', lang: 'ru' }]);
  await inbound(s, { text: 'Привет' });
  await inbound(s, { text: 'хотим вдвоём' }, 10e3);
  await s.service.processAiDue();
  assert.equal(s.A.calls.length, 0, 'клиент ещё пишет');
  await inbound(s, { text: 'сколько стоит 30 минут?' }, 10e3);
  s.now.add(45e3);
  await s.service.processAiDue();
  assert.equal(s.A.calls.length, 1);
  assert.deepEqual(s.A.calls[0].history.map((h) => h.text), ['Привет', 'хотим вдвоём', 'сколько стоит 30 минут?']);
  assert.match(s.A.calls[0].context, /Instagram Direct \(НЕ WhatsApp\)/);
  assert.match(s.A.calls[0].context, /@anna\.tlv/);
  assert.match(s.A.calls[0].context, /ru_RU/);
  assert.doesNotMatch(s.A.calls[0].context, /Записей этого номера/, 'Wix по Instagram не ищем');
  assert.equal(s.N.drafts.length, 1);
  assert.equal(s.N.drafts[0].channel, 'Instagram');
  assert.equal(s.N.drafts[0].phone, '@anna.tlv');
  assert.match(s.N.drafts[0].chatUrl, /ig\.me\/m\/anna\.tlv/);
  assert.equal(s.M.calls.length, 0, 'в draft клиенту ничего');
  assert.equal(s.P.texts.length, 0, 'в WhatsApp тоже ничего');
});

test('auto: ответ уходит через ManyChat sendContent (v2, type instagram, Bearer); Messenger — без type', async () => {
  const s = setupMc({ MC_AI: 'auto' }, [{ action: 'reply', reply: 'Мы открыты ежедневно 10:00–18:00.' }, { action: 'reply', reply: 'Hello! 360 ₪.' }]);
  await inbound(s, { text: 'Во сколько открыты?' });
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.M.calls.length, 1);
  const c = s.M.calls[0];
  assert.equal(c.url, 'https://mc.test/fb/sending/sendContent');
  assert.equal(c.headers.Authorization, 'Bearer mc-tok');
  assert.equal(c.body.subscriber_id, 123456789);
  assert.equal(c.body.data.version, 'v2');
  assert.equal(c.body.data.content.type, 'instagram');
  assert.deepEqual(c.body.data.content.messages, [{ type: 'text', text: 'Мы открыты ежедневно 10:00–18:00.' }]);
  assert.equal(c.body.message_tag, undefined, 'без message tag — только в 24-часовом окне');
  assert.equal(s.P.texts.length, 0, 'WhatsApp-провайдер не трогали');
  assert.equal(s.store.q.inboxRecent.all(1)[0].status, 'answered');
  // Facebook Messenger, другой контакт
  await inbound(s, { subscriber_id: '555', channel: 'facebook', text: 'How much?', ig_username: '' });
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.M.calls[1].body.subscriber_id, 555);
  assert.equal(s.M.calls[1].body.data.content.type, undefined);
});

test('auto: guard задерживает опасный ответ → черновик; ошибка ManyChat (3011) → ai_error, без падения', async () => {
  const s = setupMc({ MC_AI: 'auto' }, [{ action: 'reply', reply: 'Можно через Bit на 050-477-1652' }, { action: 'reply', reply: 'Ок, ждём вас!' }]);
  await inbound(s, { text: 'Можно оплатить переводом?' });
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.M.calls.length, 0);
  assert.match(s.N.drafts[0].note, /held back/);
  s.M.fail = { status: 400, body: { status: 'error', code: 3011, message: "Content can't be sent without message tag" } };
  await inbound(s, { text: 'А завтра можно?' });
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.M.calls.length, 1);
  assert.equal(s.store.q.inboxRecent.all(1)[0].status, 'ai_error');
  assert.match(s.store.q.inboxRecent.all(1)[0].note, /3011/);
});

test('24-часовое окно: черновик старше 24 ч с последнего сообщения клиента не отправляется', async () => {
  const s = setupMc({ MC_AI: 'draft' }, [{ action: 'reply', reply: 'Ответ' }]);
  await inbound(s, {});
  s.now.add(60e3); await s.service.processAiDue();
  s.now.add(25 * 3600e3);
  const r = await s.service.approveDraft(1, 'Ответ');
  assert.equal(r.ok, false);
  assert.match(r.error, /Instagram/);
  assert.equal(s.M.calls.length, 0);
});

test('Влад отправил черновик со страницы → ушло через ManyChat, следующий вопрос снова идёт ИИ; «отвечу сам» включает тишину', async () => {
  const s = setupMc({ MC_AI: 'auto' }, [{ action: 'reply', reply: 'Ответ — Bit' }, { action: 'reply', reply: 'Ответ 3 — Bit' }]);
  await inbound(s, { text: 'вопрос 1' });
  s.now.add(60e3); await s.service.processAiDue();
  const r = await s.service.approveDraft(1, 'Исправленный ответ Влада');
  assert.equal(r.ok, true);
  assert.equal(s.M.calls[0].body.data.content.messages[0].text, 'Исправленный ответ Влада');
  await inbound(s, { text: 'вопрос 2' }, 60e3);
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.A.calls.length, 2, 'после одобренного черновика бот продолжает беседу (решение 2.12)');
});

test('«Don\'t send (отвечу сам)» на черновике → бот молчит в этом чате', async () => {
  const s = setupMc({ MC_AI: 'draft' }, [{ action: 'reply', reply: 'Черновик' }]);
  await inbound(s, { subscriber_id: '777', text: 'вопрос 3' });
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.service.skipDraft(1).ok, true);
  assert.equal(s.service.humanActive('mc:777'), true);
});

test('handoff: Владу с каналом и ссылкой на чат; в auto клиенту короткое сообщение; затем бот молчит; тег ManyChat (MC_HANDOFF_TAG)', async () => {
  const s = setupMc({ MC_AI: 'auto', MC_HANDOFF_TAG: 'Нужен Влад' }, [{ action: 'handoff', reply: 'Передали Владу, ответим здесь.', urgency: 'normal', reason: 'collab request' }]);
  await inbound(s, { text: 'Я блогер, давайте коллаборацию', live_chat_url: 'https://app.manychat.com/fb1/chat/123456789' });
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.N.handoffs.length, 1);
  assert.equal(s.N.handoffs[0].channel, 'Instagram');
  assert.equal(s.N.handoffs[0].chatUrl, 'https://app.manychat.com/fb1/chat/123456789');
  assert.equal(s.N.handoffs[0].ack, 'Передали Владу, ответим здесь.');
  assert.equal(s.M.calls[0].url, 'https://mc.test/fb/sending/sendContent');
  assert.equal(s.M.calls[1].url, 'https://mc.test/fb/subscriber/addTagByName');
  assert.deepEqual(s.M.calls[1].body, { subscriber_id: 123456789, tag_name: 'Нужен Влад' });
  assert.equal(s.service.humanActive('mc:123456789'), true, 'ответ Влада из приложения сервер не увидит — молчим заранее');
  await inbound(s, { text: 'ну что?' }, 60e3);
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.A.calls.length, 1);
});

test('повтор того же текста за MC_DUP_SEC — пропуск (ретрай ManyChat); после окна — новое сообщение', async () => {
  const s = setupMc({ MC_AI: 'draft' });
  assert.equal((await inbound(s, { text: 'Есть места на пятницу?' })).status, 'stored');
  assert.equal((await inbound(s, { text: 'Есть места на пятницу?' }, 5e3)).status, 'dup');
  assert.equal((await inbound(s, { text: 'Есть места на пятницу?' }, 700e3)).status, 'stored');
});

test('bot_off из ManyChat → бот молчит в этом чате', async () => {
  const s = setupMc({ MC_AI: 'auto' }, [{ action: 'reply', reply: 'x' }]);
  await inbound(s, { bot_off: 'true' });
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.A.calls.length, 0);
  assert.equal(s.M.calls.length, 0);
});

test('ключи mc:<id> и телефоны WhatsApp не смешиваются; WA_AI=off не мешает MC_AI=auto и наоборот', async () => {
  const s = setupMc({ MC_AI: 'auto', WA_AI: 'off' }, [{ action: 'reply', reply: 'IG ответ' }]);
  await s.service.handleEvents([{ id: 'w1', type: 'inbound', phone: '+972541112233', text: 'WA вопрос', at: new Date(s.now()).toISOString() }]);
  await inbound(s, { text: 'IG вопрос' });
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.A.calls.length, 1);
  assert.deepEqual(s.A.calls[0].history.map((h) => h.text), ['IG вопрос']);
  assert.equal(s.P.texts.length, 0);
  const rows = s.store.q.inboxRecent.all(5);
  assert.equal(rows.find((r) => r.phone === '+972541112233').status, 'human');
  assert.equal(rows.find((r) => r.phone === 'mc:123456789').status, 'answered');
  assert.equal(s.service.stats().mcAi, 'auto');
});

test('страница черновика: канал Instagram, ссылка на чат, текст про приложение Instagram', async () => {
  const a = await boot({ MC_AI: 'draft' });
  a.A.queue.push({ action: 'reply', reply: 'Ответ' });
  await inbound(a, {});
  a.now.add(60e3); await a.service.processAiDue();
  const link = a.N.drafts[0].link.replace(a.cfg.PUBLIC_URL, a.base);
  const html = await (await fetch(link)).text();
  assert.match(html, /Instagram/);
  assert.match(html, /@anna\.tlv/);
  assert.match(html, /bot pauses in this chat/);
  a.close();
});

test('Telegram: черновик Instagram — заголовок канала и кнопка на чат Instagram', async () => {
  const sent = [];
  const n = createNotifier({ token: 't', chatId: '1' }, async (u, o) => { sent.push(JSON.parse(o.body)); return { ok: true }; });
  await n.draft({ phone: '@anna.tlv', name: 'Anna', texts: ['hi'], reply: 'Hello', link: 'https://x/ai/d/1', channel: 'Instagram', chatUrl: 'https://ig.me/m/anna.tlv' });
  assert.match(sent[0].text, /Instagram draft reply/);
  assert.equal(sent[0].reply_markup.inline_keyboard[1][0].url, 'https://ig.me/m/anna.tlv');
  await n.handoff({ phone: '+972541112233', texts: ['x'], reason: 'r', urgency: 'normal' });
  assert.match(sent[1].reply_markup.inline_keyboard[0][0].url, /^https:\/\/wa\.me\/972541112233$/, 'WhatsApp по-прежнему wa.me');
});

test('eval: кейсы канала mc есть, получают правила канала Instagram/Messenger, фильтр only=mc', async () => {
  const seen = [];
  const ai = { configured: () => true, async decide(i) { seen.push(i.context); return { action: 'reply', reply: 'x', lang: 'ru' }; } };
  const r = await runEval(ai, { filter: (c) => c.channel === 'mc' });
  assert.ok(r.total >= 2);
  assert.ok(r.results.every((x) => x.id.startsWith('[mc] ')));
  assert.ok(seen.every((c) => /НЕ WhatsApp/.test(c)));
  assert.ok(seen.some((c) => /Facebook Messenger/.test(c)));
});

// 0.11.0: авто только при 100% уверенности; иначе тикет (Telegram + очередь /tickets)
test('0.11.0 auto: sure=false → тикет Владу (черновик), клиенту ничего; sure=true → отправка', async () => {
  const s = setupMc({ MC_AI: 'auto' }, [
    { action: 'reply', reply: 'Кажется, красный фон стоит 75 ₪.', sure: false },
    { action: 'reply', reply: 'Full Body 30 минут — 360 ₪.', sure: true },
  ]);
  await inbound(s, { text: 'Красный фон за доплату?' });
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.M.calls.length, 0, 'неуверенный ответ клиенту не ушёл');
  assert.equal(s.N.drafts.length, 1);
  assert.match(s.N.drafts[0].note, /TICKET/);
  assert.equal(s.store.q.inboxRecent.all(1)[0].status, 'drafted');
  await inbound(s, { subscriber_id: '777', text: 'Сколько стоит?' });
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.M.calls.length, 1, 'уверенный ответ ушёл сам');
});

test('0.11.0 ai.normalize: нет поля sure → false (безопасно); "true"/true → true', () => {
  const { normalize } = require('../server/ai');
  assert.equal(normalize({ action: 'reply', reply: 'x' }).sure, false);
  assert.equal(normalize({ action: 'reply', reply: 'x', sure: true }).sure, true);
  assert.equal(normalize({ action: 'reply', reply: 'x', sure: 'true' }).sure, true);
});

test('0.11.0 GET /tickets: только счётчики без имён и текстов; старше 24 ч → stale', async () => {
  const a = await boot({ MC_AI: 'auto' });
  try {
    a.A.queue.push({ action: 'handoff', reply: 'Передали, ответим здесь.', urgency: 'urgent', reason: 'complaint' });
    await inbound(a, { text: 'Жалоба, ужасно!' });
    a.now.add(60e3); await a.service.processAiDue();
    let j = await (await fetch(`${a.base}/tickets`)).json();
    assert.equal(j.open, 1); assert.equal(j.urgent, 1); assert.equal(j.stale, 0);
    assert.equal(j.byChannel.instagram, 1);
    const raw = JSON.stringify(j);
    assert.ok(!/anna|Жалоба|complaint|123456789/i.test(raw), 'никаких персональных данных');
    a.now.add(25 * 3600e3);
    j = await (await fetch(`${a.base}/tickets`)).json();
    assert.equal(j.open, 0); assert.equal(j.stale, 1);
  } finally { a.close(); }
});

// ---------- 0.13.0: правило Влада — длинных ссылок в Direct нет ----------
test('0.13.0 splitLinks: ссылки → кнопки (≤ 3, подписи ≤ 20), из текста убраны вместе с разделителем; без ссылок — без изменений', () => {
  const { splitLinks } = require('../server/mcLinks');
  const r = splitLinks('Записаться можно здесь: https://www.anivea.com/booking-calendar/a?utm_source=ig . Подарочная карта — https://www.anivea.com/gift', 'ru');
  assert.equal(r.text, 'Записаться можно здесь. Подарочная карта');
  assert.deepEqual(r.buttons.map((b) => b.caption), ['Записаться', 'Подарочная карта']);
  assert.equal(r.buttons[0].url, 'https://www.anivea.com/booking-calendar/a?utm_source=ig');
  const m = splitLinks('Оплатите сейчас по ссылке 👇\nhttps://pay.anivea.com/s/ABC123', 'ru');
  assert.equal(m.text, 'Оплатите сейчас по кнопке ниже 👇');
  assert.deepEqual(m.buttons, [{ caption: 'Выбрать сессию', url: 'https://pay.anivea.com/s/ABC123' }]);
  assert.equal(splitLinks('Get 👇 https://www.anivea.com/account/my-account?promo=IG25&utm_campaign=x', 'en').buttons[0].caption, 'Get 25 AVA Coins');
  assert.equal(splitLinks('לפרטים https://instagram.com/x', 'he').buttons[0].caption, 'לפתיחת הקישור');
  const many = splitLinks('a https://a.test/1 b https://a.test/2 c https://a.test/3 d https://a.test/4', 'en');
  assert.equal(many.buttons.length, 3); assert.deepEqual(many.rest, ['https://a.test/4']);
  for (const b of many.buttons) assert.ok([...b.caption].length <= 20);
  assert.deepEqual(splitLinks('Без ссылок, 10:00–18:00.', 'ru'), { text: 'Без ссылок, 10:00–18:00.', buttons: [], rest: [] });
  assert.equal(splitLinks('http://plain.test ok', 'en').buttons.length, 0, 'http без s — не кнопка');
});

test('0.13.0 auto: ответ ИИ со ссылкой уходит текстом + URL-кнопкой, адреса в тексте нет; длинный текст — двумя сообщениями', async () => {
  const long = `${'Мы открыты ежедневно 10:00–18:00. '.repeat(22)}Записаться: https://www.anivea.com/booking-calendar/x?utm_source=ig`;
  const s = setupMc({ MC_AI: 'auto' }, [{ action: 'reply', reply: 'Записаться можно здесь: https://www.anivea.com/booking-calendar/x?utm_source=ig' }, { action: 'reply', reply: long }]);
  await inbound(s, { text: 'Как записаться?' });
  s.now.add(60e3); await s.service.processAiDue();
  const msg = s.M.calls[0].body.data.content.messages[0];
  assert.equal(msg.text, 'Записаться можно здесь');
  assert.deepEqual(msg.buttons, [{ type: 'url', caption: 'Записаться', url: 'https://www.anivea.com/booking-calendar/x?utm_source=ig' }]);
  await inbound(s, { text: 'А когда открыты?' });
  s.now.add(60e3); await s.service.processAiDue();
  const [t1, t2] = s.M.calls.slice(1).map((c) => c.body.data.content.messages[0]);
  assert.ok(t1.text.length > 640 && !t1.buttons && !/https?:/.test(t1.text));
  assert.equal(t2.text, '👇'); assert.equal(t2.buttons[0].caption, 'Записаться');
});
