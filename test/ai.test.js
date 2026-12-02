// ИИ-ответы: разбор ответа модели, проверка guard, пакет сообщений (debounce), режимы draft/on, передача Владу, страница черновика.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');
const { createAi, guard, toMessages, parseJson, normalize, loadKb, REPLIES_PATH } = require('../server/ai');
const { createNotifier } = require('../server/notify');

const PHONE = '+972541112233';

function fakeAi(decisions) {
  const A = { calls: [], queue: [...decisions] };
  A.api = {
    configured: () => true,
    async decide(input) { A.calls.push(input); return A.queue.shift() || { action: 'none', reply: '' }; },
  };
  return A;
}
function fakeNotifier() {
  const N = { drafts: [], handoffs: [] };
  N.api = { async draft(p) { N.drafts.push(p); }, async handoff(p) { N.handoffs.push(p); }, configured: () => true };
  return N;
}
async function inbound(s, id, text, extraMs = 0) {
  s.now.add(extraMs);
  await s.service.handleEvents([{ id, type: 'inbound', phone: PHONE, text, at: new Date(s.now()).toISOString() }]);
}

test('база знаний на месте и содержит цены и правила', () => {
  const kb = loadKb();
  for (const k of ['250', '360', '410', '320', '400', '510', 'book-online', '/gift', '24 час', '48 час', '7 дней', 'ולד']) assert.ok(kb.includes(k), k);
  assert.ok(!/bit\b|ביט/i.test(kb.replace(/Bit, перевод/, '')), 'в базе нет реквизитов Bit');
  const rep = loadKb(REPLIES_PATH);
  assert.ok(rep.length > 15000, 'библиотека ответов загружена');
  assert.ok(!rep.includes('ולאד') && !/номер Влада/.test(rep), 'нет Bit на номер Влада');
  for (const k of ['Привет!', 'Hi!', 'היי!']) assert.ok(rep.includes(k), k);
});

test('разбор ответа модели: JSON в ```, мусор вокруг, неверное действие', () => {
  assert.deepEqual(parseJson('```json\n{"action":"reply","reply":"Hi"}\n```'), { action: 'reply', reply: 'Hi' });
  assert.equal(parseJson('нет json'), null);
  assert.equal(parseJson('{"action":"reply","reply":"строка 1\nстрока 2"}'.replace('\\n', '\n')).reply, 'строка 1\nстрока 2');
  assert.equal(normalize({ action: 'sell', reply: 'x' }), null);
  assert.equal(normalize({ action: 'reply', reply: '' }), null);
  assert.equal(normalize({ action: 'handoff', reply: 'ok', urgency: 'URGENT!!' }).urgency, 'normal');
});

test('история для модели: склейка подряд, первое — от клиента, последнее — от клиента', () => {
  const m = toMessages([{ dir: 'out', text: 'tpl' }, { dir: 'in', text: 'a' }, { dir: 'in', text: 'b' }, { dir: 'out', text: 'c' }]);
  assert.equal(m[0].role, 'user'); assert.equal(m[0].content, 'a\nb');
  assert.equal(m[m.length - 1].role, 'user');
});

test('guard: телефон, Bit, «перенесли», скидка — задерживаются; номер студии и обычный ответ — проходят', () => {
  const st = '972549928837';
  assert.ok(guard('Переведите на 050-477-1652', { studioDigits: st }));
  assert.ok(guard('Можно оплатить через Bit', { studioDigits: st }));
  assert.ok(guard('Перенесли вашу съёмку на пятницу', { studioDigits: st }));
  assert.ok(guard("We've moved your session to Friday", { studioDigits: st }));
  assert.ok(guard('העברנו את הסשן', { studioDigits: st }));
  assert.equal(guard('Наш номер 054-992-8837', { studioDigits: st }), null);
  assert.equal(guard('Full Body 30 минут — 360 ₪. Запись: https://www.anivea.com/book-online', { studioDigits: st }), null);
});

test('модель: запрос в Anthropic, ключ в заголовке, база в system, ошибка API и таймаут — error', async () => {
  let seen;
  const ok = createAi({ apiKey: 'k1', model: 'm1', kb: 'KB-TEXT' }, async (url, o) => {
    seen = { url, o, body: JSON.parse(o.body) };
    return { ok: true, json: async () => ({ content: [{ type: 'tool_use', name: 'decide', input: { action: 'reply', reply: 'Привет\nкак дела', lang: 'ru', urgency: 'normal', reason: '' } }] }) };
  });
  const r = await ok.decide({ history: [{ dir: 'in', text: 'сколько стоит' }], context: 'CTX' });
  assert.equal(r.action, 'reply'); assert.equal(r.lang, 'ru');
  assert.match(seen.url, /\/v1\/messages$/);
  assert.equal(seen.o.headers['x-api-key'], 'k1');
  assert.equal(seen.body.model, 'm1');
  assert.equal(seen.body.tools[0].name, 'decide');
  assert.equal(seen.body.tool_choice, undefined, 'forced tool_choice модель не поддерживает');
  assert.equal(seen.body.temperature, undefined, 'модель не принимает temperature');
  const sys = seen.body.system.map((b) => b.text).join('\n');
  assert.ok(sys.includes('KB-TEXT') && sys.includes('CTX'));
  assert.ok(seen.body.system[0].cache_control, 'постоянная часть кэшируется');
  const bad = createAi({ apiKey: 'k', model: 'm', kb: '' }, async () => ({ ok: false, status: 529, text: async () => 'overloaded' }));
  assert.match((await bad.decide({ history: [{ dir: 'in', text: 'x' }] })).error, /529/);
  assert.match((await createAi({ apiKey: '', model: 'm' }).decide({ history: [] })).error, /ANTHROPIC_API_KEY/);
});

test('debounce: три сообщения подряд → один вызов модели после тишины; draft → черновик Владу, клиенту ничего', async () => {
  const A = fakeAi([{ action: 'reply', reply: 'Full Body 30 минут — 360 ₪.', lang: 'ru' }]);
  const N = fakeNotifier();
  const s = setup({ WA_AI: 'draft', WA_ADMIN_KEY: 'adm' }, '2026-12-03T12:40:00Z', { ai: A.api, notifier: N.api });
  await inbound(s, 'a', 'Привет');
  await inbound(s, 'b', 'Сколько стоит', 10e3);
  await s.service.processAiDue();
  assert.equal(A.calls.length, 0, 'клиент ещё пишет');
  await inbound(s, 'c', '30 минут?', 10e3);
  s.now.add(45e3);
  await s.service.processAiDue();
  assert.equal(A.calls.length, 1);
  assert.deepEqual(A.calls[0].history.map((h) => h.text), ['Привет', 'Сколько стоит', '30 минут?']);
  assert.equal(N.drafts.length, 1);
  assert.match(N.drafts[0].link, /\/ai\/d\/1\?e=\d+&s=/);
  assert.equal(s.P.texts.length, 0);
  assert.ok(s.store.q.inboxRecent.all(3).every((r) => r.status === 'drafted'));
  await s.service.processAiDue();
  assert.equal(A.calls.length, 1, 'повторно не отвечает');
});

test('on: ответ уходит клиенту и пишется в историю; guard задерживает опасный ответ → черновик', async () => {
  const A = fakeAi([{ action: 'reply', reply: 'Мы ежедневно 10:00–20:00.' }, { action: 'reply', reply: 'Переведите 360 ₪ через Bit на 050-477-1652' }]);
  const N = fakeNotifier();
  const s = setup({ WA_AI: 'on', WA_ADMIN_KEY: 'adm' }, '2026-12-03T12:40:00Z', { ai: A.api, notifier: N.api });
  await inbound(s, 'a', 'Во сколько открыты?');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.P.texts.length, 1);
  assert.equal(s.P.texts[0].text, 'Мы ежедневно 10:00–20:00.');
  await inbound(s, 'b', 'Можно оплатить переводом?');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.P.texts.length, 1, 'опасный ответ не ушёл');
  assert.equal(N.drafts.length, 1);
  assert.match(N.drafts[0].note, /held back/);
  // во второй вызов история содержит ответ бота
  assert.ok(A.calls[1].history.some((h) => h.dir === 'out' && h.text.includes('10:00')));
});

test('handoff: срочно — Владу 🔴, клиенту короткое сообщение (on); вложение без текста — Владу без модели', async () => {
  const A = fakeAi([{ action: 'handoff', reply: 'Передали администратору, ответим здесь.', urgency: 'urgent', reason: 'client at a locked door' }]);
  const N = fakeNotifier();
  const s = setup({ WA_AI: 'on', WA_ADMIN_KEY: 'adm' }, '2026-12-03T12:40:00Z', { ai: A.api, notifier: N.api });
  await inbound(s, 'a', 'Я у двери, закрыто');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(N.handoffs[0].urgency, 'urgent');
  assert.equal(N.handoffs[0].ack, 'Передали администратору, ответим здесь.');
  assert.equal(s.P.texts.length, 1);
  await inbound(s, 'b', '');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(A.calls.length, 1, 'модель не вызывалась');
  assert.match(N.handoffs[1].reason, /voice note/);
});

test('none: на «спасибо» не отвечает; ошибка модели → Владу, статус ai_error', async () => {
  const A = fakeAi([{ action: 'none', reply: '' }, { error: 'Anthropic 529' }]);
  const N = fakeNotifier();
  const s = setup({ WA_AI: 'on', WA_ADMIN_KEY: 'adm' }, '2026-12-03T12:40:00Z', { ai: A.api, notifier: N.api });
  await inbound(s, 'a', 'Спасибо!');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.P.texts.length, 0);
  assert.equal(s.store.q.inboxRecent.all(1)[0].status, 'no_reply');
  await inbound(s, 'b', 'А сколько стоит?');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.store.q.inboxRecent.all(1)[0].status, 'ai_error');
  assert.match(N.handoffs[0].reason, /AI failed/);
});

test('данные из системы: запись клиента по телефону и ссылка переноса; < 24 ч — без ссылки', async () => {
  const s = setup({ WA_AI: 'draft' }, '2026-12-03T12:40:00Z');
  s.W.booking({ id: '11111111-1111-4111-8111-111111111111', startDate: '2026-12-06T10:00:00.000Z', phone: '054-111-2233', firstName: 'Dana' });
  const c = await s.service.buildContext(PHONE);
  assert.match(c.text, /Запись: .*имя Dana/);
  assert.match(c.text, /\/b\/[A-Za-z0-9_-]{22}/);
  assert.equal(c.name, 'Dana');
  const s2 = setup({ WA_AI: 'draft' }, '2026-12-03T12:40:00Z');
  s2.W.booking({ id: '22222222-1111-4111-8111-111111111111', startDate: '2026-12-04T08:00:00.000Z', phone: '054-111-2233' });
  assert.match((await s2.service.buildContext(PHONE)).text, /меньше 24 ч/);
  const s3 = setup({ WA_AI: 'draft' }, '2026-12-03T12:40:00Z');
  s3.W.fail = true;
  assert.match((await s3.service.buildContext(PHONE)).text, /недоступны/);
});

test('черновик: подпись ссылки, отправка Владом (бот НЕ замолкает), повтор и окно 24 ч', async () => {
  const A = fakeAi([{ action: 'reply', reply: 'Черновик' }]);
  const N = fakeNotifier();
  const s = setup({ WA_AI: 'draft', WA_ADMIN_KEY: 'adm' }, '2026-12-03T12:40:00Z', { ai: A.api, notifier: N.api });
  await inbound(s, 'a', 'Вопрос');
  s.now.add(60e3); await s.service.processAiDue();
  const u = new URL(N.drafts[0].link);
  const [e, sig] = [u.searchParams.get('e'), u.searchParams.get('s')];
  assert.ok(s.service.checkDraftLink(1, e, sig));
  assert.ok(!s.service.checkDraftLink(2, e, sig));
  assert.ok(!s.service.checkDraftLink(1, e, sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A')));
  assert.equal((await s.service.approveDraft(1, 'Исправленный ответ')).ok, true);
  assert.equal(s.P.texts.at(-1).text, 'Исправленный ответ');
  assert.ok(!s.service.humanActive(PHONE), 'одобренный черновик — ответ бота, тишины нет');
  assert.equal((await s.service.approveDraft(1, 'ещё раз')).ok, false);
  s.now.add(25 * 3600e3);
  assert.ok(!s.service.checkDraftLink(1, e, sig), 'ссылка живёт 24 ч');
});

test('Telegram: кнопки-ссылки, HTML экранирован, без токена — пропуск', async () => {
  let body;
  const n = createNotifier({ token: 't', chatId: '1' }, async (url, o) => { body = JSON.parse(o.body); return { ok: true }; });
  await n.draft({ phone: PHONE, name: '<Dana>', texts: ['a<b'], reply: 'x', link: 'https://x/ai/d/1' });
  assert.ok(body.text.includes('&lt;Dana&gt;') && body.text.includes('a&lt;b'));
  assert.equal(body.reply_markup.inline_keyboard[0][0].url, 'https://x/ai/d/1');
  assert.equal(body.reply_markup.inline_keyboard[1][0].url, 'https://wa.me/972541112233');
  const none = createNotifier({ token: '', chatId: '1' }, async () => { throw new Error('не должен звать'); }, () => {});
  assert.equal((await none.handoff({ phone: PHONE, texts: [], reason: 'r' })).skipped, true);
});

test('eval: проверка языка, действия, обязательных слов и повторного приветствия; /admin/eval под ключом', async () => {
  const { check, scriptLang, runEval } = require('../server/eval');
  assert.equal(scriptLang('היי! Full Body עולה 250 ₪'), 'he');
  assert.equal(scriptLang('Привет! Full Body — 250 ₪'), 'ru');
  assert.equal(scriptLang('Hi! It costs ₪250'), 'en');
  const c = { action: 'reply', lang: 'ru', mustInclude: ['360'], history: [{ dir: 'out', text: 'x' }, { dir: 'in', text: 'y' }] };
  assert.ok(check(c, { action: 'reply', reply: 'Full Body 30 минут — 360 ₪.' }).ok);
  const bad = check(c, { action: 'reply', reply: 'Hi! It is 250.' });
  assert.ok(bad.issues.some((i) => i.includes('язык')) && bad.issues.some((i) => i.includes('360')) && bad.issues.some((i) => i.includes('приветствие')));
  assert.ok(check({ action: 'reply', lang: 'ru', acceptHandoff: true, history: [] }, { action: 'handoff', reply: 'Передали администратору.', reason: 'r' }).ok);
  const A = fakeAi([{ action: 'reply', reply: 'Привет! Цены здесь.' }]);
  const r = await runEval(A.api, { cases: [{ id: 'x', lang: 'ru', action: 'reply', history: [{ dir: 'in', text: 'цена?' }] }] });
  assert.equal(r.passed, 1);
});
