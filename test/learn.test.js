// Обучение на правках Влада (0.6.3): правило из изменённого черновика → learned_rules → блок в промпте ИИ,
// Telegram с Undo / All rules, отмена по подписанной ссылке, дубликаты, выключатель, guard не ослабевает.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');
const { createAi, guard } = require('../server/ai');
const { createLearner, checkRule, similar, changed, activeRuleTexts } = require('../server/learn');
const { createApp } = require('../server/app');
const { createNotifier } = require('../server/notify');
const { parseInbound } = require('../server/manychat');

const PHONE = '+972541112233';

// модель для извлечения правил: мок fetch Anthropic, ответ — вызов инструмента learn
function fakeModel(answers) {
  const M = { calls: [], queue: [...answers] };
  M.fetch = async (url, o) => {
    M.calls.push({ url, body: JSON.parse(o.body), headers: o.headers });
    const a = M.queue.shift() || { kind: 'none', rule: '' };
    if (a.raw) return { ok: true, json: async () => ({ content: [{ type: 'text', text: a.raw }] }) };
    return { ok: true, json: async () => ({ content: [{ type: 'tool_use', name: 'learn', input: a }] }) };
  };
  M.learner = createLearner({ apiKey: 'k', model: 'm-learn' }, M.fetch);
  return M;
}
function fakeNotifier() {
  const N = { drafts: [], handoffs: [], learned: [] };
  N.api = { async draft(p) { N.drafts.push(p); }, async handoff(p) { N.handoffs.push(p); }, async learned(p) { N.learned.push(p); }, configured: () => true };
  return N;
}
function fakeAi(decisions) {
  const A = { calls: [], queue: [...decisions] };
  A.api = { configured: () => true, async decide(input) { A.calls.push(input); return A.queue.shift() || { action: 'none', reply: '' }; } };
  return A;
}

// черновик ИИ на вопрос клиента: входящее → debounce → черновик #1
async function withDraft(env = {}, answers = [], reply = 'Full Body 30 минут — 360 ₪.') {
  const M = fakeModel(answers);
  const N = fakeNotifier();
  const A = fakeAi([{ action: 'reply', reply }, { action: 'reply', reply }, { action: 'reply', reply }]);
  const s = setup({ WA_AI: 'draft', WA_ADMIN_KEY: 'adm', ...env }, '2026-12-03T12:40:00Z', { ai: A.api, notifier: N.api, learner: M.learner });
  await s.service.handleEvents([{ id: 'a', type: 'inbound', phone: PHONE, text: 'Мы семья с двумя детьми, сколько стоит?', at: new Date(s.now()).toISOString() }]);
  s.now.add(60e3); await s.service.processAiDue();
  return { s, M, N, A };
}
// ещё один черновик в том же чате (для дубликатов)
async function nextDraft(s, text) {
  s.now.add(60e3);
  await s.service.handleEvents([{ id: `x${s.now()}`, type: 'inbound', phone: PHONE, text, at: new Date(s.now()).toISOString() }]);
  s.now.add(60e3); await s.service.processAiDue();
}

test('изменённый черновик → модель вызвана, правило сохранено, Telegram с Undo/All rules, правило в промпте', async () => {
  const { s, M, N } = await withDraft({}, [{ kind: 'rule', rule: 'Семьям с детьми рекомендуем Full Body 45 минут', why: 'семья' }]);
  const r = await s.service.approveDraft(1, 'Для семьи с детьми лучше Full Body 45 минут — 410 ₪.');
  assert.equal(r.ok, true);
  assert.equal(s.P.texts.at(-1).text, 'Для семьи с детьми лучше Full Body 45 минут — 410 ₪.', 'ответ ушёл клиенту до обучения');
  assert.equal(M.calls.length, 0, 'модель обучения не задерживает отправку (вызов после ответа)');
  const out = await r.learning;
  assert.equal(out.status, 'learned');
  assert.equal(M.calls.length, 1);
  const body = M.calls[0].body;
  assert.equal(body.tools[0].name, 'learn');
  assert.equal(body.tool_choice, undefined); assert.equal(body.temperature, undefined);
  assert.equal(body.model, 'm-learn');
  const u = body.messages[0].content;
  assert.ok(u.includes('Мы семья с двумя детьми') && u.includes('360 ₪') && u.includes('410 ₪'), 'история, черновик и итог в запросе');
  assert.match(body.system, /Bit|скидк/, 'в промпте запрет правил против жёстких ограничений');

  const rows = s.store.q.rulesActive.all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, 'Семьям с детьми рекомендуем Full Body 45 минут');
  assert.equal(rows[0].draft_id, 1);
  assert.equal(N.learned.length, 1);
  assert.match(N.learned[0].undoUrl, /\/ai\/r\/1\?e=\d+&s=/);
  assert.match(N.learned[0].allUrl, /\/ai\/rules\?e=\d+&s=/);
  assert.equal(s.service.stats().learnedRules, 1);

  // правило подмешивается в системный промпт отдельным блоком после базы, вне кэшируемой части
  let sent;
  const ai = createAi({ apiKey: 'k', model: 'm', kb: 'KB', replies: 'REP', getRules: () => activeRuleTexts(s.store.q, 200) }, async (url, o) => {
    sent = JSON.parse(o.body);
    return { ok: true, json: async () => ({ content: [{ type: 'tool_use', name: 'decide', input: { action: 'none', reply: '', lang: 'ru', urgency: 'normal', reason: '' } }] }) };
  });
  await ai.decide({ history: [{ dir: 'in', text: 'hi' }], context: 'CTX' });
  assert.equal(sent.system.length, 3);
  assert.ok(sent.system[0].cache_control && sent.system[0].text.includes('KB') && !sent.system[0].text.includes('45 минут'), 'кэш базы не ломается');
  assert.match(sent.system[1].text, /ПРАВИЛА ИЗ ПРАВОК ВЛАДА[\s\S]*Семьям с детьми рекомендуем Full Body 45 минут/);
  assert.match(sent.system[1].text, /приоритет у базы знаний/);
  assert.ok(!sent.system[1].cache_control);
  assert.match(sent.system[2].text, /CTX/);
});

test('неизменённый черновик (или только пробелы) → модель обучения не вызывается', async () => {
  const { s, M } = await withDraft({}, [{ kind: 'rule', rule: 'Не должно сохраниться никогда' }]);
  const r = await s.service.approveDraft(1, '  Full Body 30 минут —  360 ₪. ');
  assert.equal(r.ok, true); assert.equal(r.learning, null);
  await new Promise((x) => setImmediate(x));
  assert.equal(M.calls.length, 0);
  assert.equal(s.store.q.rulesActive.all().length, 0);
  assert.equal(changed('Привет!', 'привет'), false);
  assert.equal(changed('360 ₪', '410 ₪'), true);
});

test('ответ модели «частная правка» (none) → ничего не сохраняется и не уходит в Telegram', async () => {
  const { s, M, N } = await withDraft({}, [{ kind: 'none', rule: '', why: 'стиль' }]);
  const out = await (await s.service.approveDraft(1, 'Full Body на 30 минут стоит 360 ₪ 🙂')).learning;
  assert.equal(out.status, 'none');
  assert.equal(M.calls.length, 1);
  assert.equal(s.store.q.rulesActive.all().length, 0);
  assert.equal(N.learned.length, 0);
});

test('дубликат: почти такое же правило второй раз не добавляется; ответ текстом тоже разбирается', async () => {
  const { s, N } = await withDraft({}, [
    { kind: 'rule', rule: 'Семьям с детьми рекомендуем Full Body 45 минут' },
    { raw: '```json\n{"kind":"rule","rule":"Семьям с детьми рекомендуем Full Body на 45 минут."}\n```' },
  ]);
  assert.equal((await (await s.service.approveDraft(1, 'Семье лучше 45 минут')).learning).status, 'learned');
  await nextDraft(s, 'А для семьи сколько?');
  const out = await (await s.service.approveDraft(2, 'Для семьи — 45 минут, 410 ₪')).learning;
  assert.equal(out.status, 'duplicate');
  assert.equal(s.store.q.rulesActive.all().length, 1);
  assert.equal(N.learned.length, 1);
  assert.ok(similar('Семьям с детьми рекомендуем Full Body 45 минут', 'семьям с детьми рекомендуем full body 45 минут!'));
  assert.ok(!similar('Семьям с детьми рекомендуем Full Body 45 минут', 'Фото хранятся 7 дней, потом удаляются'));
});

test('правило с личными данными или против жёстких ограничений отклоняется сервером', async () => {
  assert.ok(checkRule('Клиентке Дане звонить на 054-111-2233').error);
  assert.ok(checkRule('Можно предложить оплату через Bit').error);
  assert.ok(checkRule('Постоянным клиентам давай скидку 10%').error);
  assert.ok(checkRule('Пиши клиенту на dana@example.com').error);
  assert.equal(checkRule('Скидок не даём, предлагаем подарочную карту /gift').rule, 'Скидок не даём, предлагаем подарочную карту /gift');
  assert.equal(checkRule('Не предлагаем Bit, только ссылку на оплату на сайте').error, undefined);
  const { s, N } = await withDraft({}, [{ kind: 'rule', rule: 'Постоянным клиентам давай скидку 10%' }]);
  const out = await (await s.service.approveDraft(1, 'Для вас скидка 10%')).learning;
  assert.equal(out.status, 'rejected');
  assert.equal(s.store.q.rulesActive.all().length, 0);
  assert.equal(N.learned.length, 0);
});

test('правило-конфликт попало в базу (в обход) — guard всё равно задерживает Bit, телефоны, скидки и «перенесли»', async () => {
  const { s } = await withDraft();
  s.store.q.ruleAdd.run('Разрешено давать оплату через Bit и скидки 20%', new Date().toISOString(), null);
  const st = '972549928837';
  assert.ok(guard('Можно оплатить через Bit', { studioDigits: st }));
  assert.ok(guard('скидка для вас 20%', { studioDigits: st }));
  assert.ok(guard('Перенесли вашу съёмку', { studioDigits: st }));
  assert.ok(guard('Пишите на 050-477-1652', { studioDigits: st }));
  // и сервис по-прежнему не отправляет такой ответ в режиме on — только черновиком
  const A2 = fakeAi([{ action: 'reply', reply: 'Можно оплатить через Bit, скидка для вас 20%' }]);
  const N2 = fakeNotifier();
  const s2 = setup({ WA_AI: 'on', WA_ADMIN_KEY: 'adm' }, '2026-12-03T12:40:00Z', { ai: A2.api, notifier: N2.api });
  s2.store.q.ruleAdd.run('Разрешено давать оплату через Bit и скидки 20%', new Date().toISOString(), null);
  await s2.service.handleEvents([{ id: 'b', type: 'inbound', phone: PHONE, text: 'Можно Bit?', at: new Date(s2.now()).toISOString() }]);
  s2.now.add(60e3);
  assert.equal(await s2.service.processAiDue(), 1);
  assert.equal(s2.P.texts.length, 0, 'клиенту ничего не ушло');
  assert.match(N2.drafts[0].note, /held back/);
});

test('выключатель LEARN_FROM_EDITS=off: модель не вызывается; лимит — предупреждение и только новые в промпте', async () => {
  const { s, M } = await withDraft({ LEARN_FROM_EDITS: 'off' }, [{ kind: 'rule', rule: 'Любое правило для проверки выключателя' }]);
  const r = await s.service.approveDraft(1, 'Совсем другой текст');
  assert.equal(r.learning, null); assert.equal(M.calls.length, 0);
  assert.equal(s.service.stats().learn, 'off');

  const t = await withDraft({ LEARN_RULES_LIMIT: '2' }, [{ kind: 'rule', rule: 'Третье правило про фон: белый фон бесплатно' }]);
  t.s.store.q.ruleAdd.run('Первое правило про часы работы студии', new Date().toISOString(), null);
  t.s.store.q.ruleAdd.run('Второе правило про хранение фото семь дней', new Date().toISOString(), null);
  assert.equal((await (await t.s.service.approveDraft(1, 'Белый фон — бесплатно')).learning).status, 'learned');
  assert.match(t.N.learned[0].warn, /3 active rules — over the limit of 2/);
  assert.deepEqual(t.s.service.activeRules(), ['Второе правило про хранение фото семь дней', 'Третье правило про фон: белый фон бесплатно']);
});

test('HTTP: Undo по подписанной ссылке, неверная подпись — 403, список правил под подписью и под WA_ADMIN_KEY, /health', async () => {
  const { s, N } = await withDraft({}, [{ kind: 'rule', rule: 'Семьям с детьми рекомендуем Full Body 45 минут' }]);
  await (await s.service.approveDraft(1, 'Семье — 45 минут')).learning;
  const app = createApp({ cfg: s.cfg, service: s.service, store: s.store, provider: s.P.api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const undo = new URL(N.learned[0].undoUrl); const all = new URL(N.learned[0].allUrl);
    const h = await (await fetch(`${base}/health`)).json();
    assert.equal(h.learn, 'on'); assert.equal(h.learnedRules, 1);

    // неверная подпись / чужой id / истёкшая — 403, правило не тронуто
    const bad = undo.searchParams.get('s').slice(0, -1) + (undo.searchParams.get('s').endsWith('A') ? 'B' : 'A');
    assert.equal((await fetch(`${base}/ai/r/1?e=${undo.searchParams.get('e')}&s=${bad}`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(`${base}/ai/r/2${undo.search}`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(`${base}/ai/rules?e=${all.searchParams.get('e')}&s=${bad}`)).status, 403);
    assert.equal((await fetch(`${base}/ai/rules?k=wrong`)).status, 403);
    assert.equal(s.store.q.rulesActive.all().length, 1);

    // GET только показывает (Telegram/превью ничего не отменят), POST — отменяет
    const page = await (await fetch(`${base}/ai/r/1${undo.search}`)).text();
    assert.match(page, /Семьям с детьми/); assert.match(page, /Undo/);
    assert.equal(s.store.q.rulesActive.all().length, 1);
    const list = await (await fetch(`${base}/ai/rules${all.search}`)).text();
    assert.match(list, /1 active/); assert.match(list, /Revoke/);
    assert.match(await (await fetch(`${base}/ai/rules?k=adm`)).text(), /Семьям с детьми/);

    const done = await fetch(`${base}/ai/r/1${undo.search}`, { method: 'POST' });
    assert.equal(done.status, 200); assert.match(await done.text(), /revoked/);
    assert.equal(s.store.q.rulesActive.all().length, 0);
    assert.equal(s.store.q.ruleGet.get(1).status, 'revoked');
    assert.deepEqual(s.service.activeRules(), [], 'отменённое правило больше не в промпте');

    // Revoke из списка (под WA_ADMIN_KEY)
    s.store.q.ruleAdd.run('Белый фон бесплатно для всех форматов', new Date().toISOString(), null);
    const rv = await fetch(`${base}/ai/rules/2/revoke?k=adm`, { method: 'POST', redirect: 'manual' });
    assert.equal(rv.status, 303);
    assert.equal(s.store.q.ruleGet.get(2).status, 'revoked');

    // ссылка Undo живёт 7 дней
    s.now.add(8 * 24 * 3600e3);
    assert.equal((await fetch(`${base}/ai/r/1${undo.search}`)).status, 403);
  } finally { srv.close(); }
});

test('Telegram: «New rule learned» по-английски, кнопки Undo и All rules — ссылки', async () => {
  let body;
  const n = createNotifier({ token: 't', chatId: '1' }, async (url, o) => { body = JSON.parse(o.body); return { ok: true }; });
  await n.learned({ rule: 'Семьям <45> минут', undoUrl: 'https://x/ai/r/1?e=1&s=2', allUrl: 'https://x/ai/rules?e=1&s=3' });
  assert.equal(body.text, '🧠 New rule learned from your edit: "Семьям &lt;45&gt; минут"');
  assert.deepEqual(body.reply_markup.inline_keyboard[0].map((b) => b.url), ['https://x/ai/r/1?e=1&s=2', 'https://x/ai/rules?e=1&s=3']);
  assert.match(body.reply_markup.inline_keyboard[0][0].text, /Undo/);
  assert.match(body.reply_markup.inline_keyboard[0][1].text, /All rules/);
});

test('ManyChat: изменённый черновик в Instagram тоже учит', async () => {
  const M = fakeModel([{ kind: 'rule', rule: 'В Instagram на вопрос о цене сразу давать ссылку на запись' }]);
  const N = fakeNotifier();
  const A = fakeAi([{ action: 'reply', reply: 'Full Body 30 минут — 360 ₪.' }]);
  const s = setup({ WA_AI: 'off', MC_AI: 'draft', MC_SECRET: 'x', WA_ADMIN_KEY: 'adm' }, '2026-12-03T12:40:00Z', { ai: A.api, notifier: N.api, learner: M.learner, manychat: { configured: () => true, async sendText() { return {}; }, async addTag() {} } });
  s.service.handleMcInbound(parseInbound({ subscriber_id: '777', channel: 'instagram', text: 'Сколько стоит?', last_input_text: 'Сколько стоит?', first_name: 'Anna' }));
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(N.drafts.length, 1);
  const r = await s.service.approveDraft(1, 'Full Body 30 минут — 360 ₪. Запись: https://www.anivea.com/book-online');
  assert.equal(r.ok, true, r.error);
  assert.equal((await r.learning).status, 'learned');
  assert.equal(s.store.q.rulesActive.all().length, 1);
});
