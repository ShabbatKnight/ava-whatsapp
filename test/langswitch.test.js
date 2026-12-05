// 0.9.1: просьба клиента перейти на другой язык (случай 5.12.2026: «Русский язык пожалуйста» в ответ на иврит-приветствие B1 → ИИ промолчал).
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
const { detectLangSwitch, batchLangSwitch } = require('../server/langSwitch');

function setupMc(env = {}, decisions = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-ls-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_AI: 'off', WA_ADMIN_KEY: 'adm', MC_SECRET: 'mc-sec', MC_API_TOKEN: 'mc-tok', ...env });
  const store = openDb(dir);
  const now = clock('2026-12-05T18:37:00Z');
  const M = { calls: [] };
  const manychat = createManychat({ apiToken: cfg.MC.apiToken, base: 'https://mc.test' }, async (url, o) => { M.calls.push({ url, body: JSON.parse(o.body) }); return new Response(JSON.stringify({ status: 'success' }), { status: 200 }); });
  const A = { calls: [], queue: [...decisions] };
  const ai = { configured: () => true, async decide(i) { A.calls.push(i); return A.queue.shift() || { action: 'none', reply: '' }; } };
  const N = { drafts: [], handoffs: [] };
  const notifier = { async draft(p) { N.drafts.push(p); }, async handoff(p) { N.handoffs.push(p); }, configured: () => true };
  const service = createService({ cfg, store, provider: fakeProvider().api, wix: fakeWix().api, now, ai, notifier, manychat });
  return { cfg, store, now, M, A, N, service };
}
const meta = { subscriber_id: '874950788', channel: 'instagram', first_name: 'Alyona', last_name: 'Kirgin', ig_username: 'alyonakirgin' };
const follow = (s) => s.service.handleMcFollow(parseInbound(meta));
const say = (s, text) => s.service.handleMcInbound(parseInbound({ ...meta, text, last_input_text: text }));

test('detectLangSwitch: RU/EN/HE в любом алфавите; длинный текст и два языка — null', () => {
  assert.equal(detectLangSwitch('Русский язык пожалуйста'), 'ru');
  assert.equal(detectLangSwitch('можно по-русски?'), 'ru');
  assert.equal(detectLangSwitch('English please'), 'en');
  assert.equal(detectLangSwitch('אפשר באנגלית?'), 'en', 'с приставкой ב');
  assert.equal(detectLangSwitch('אנגלית בבקשה'), 'en');
  assert.equal(detectLangSwitch('אפשר ברוסית?'), 'ru');
  assert.equal(detectLangSwitch('Можно на иврите'), 'he');
  assert.equal(detectLangSwitch('на русском или английском?'), null);
  assert.equal(detectLangSwitch('Сколько стоит съёмка?'), null);
  assert.equal(detectLangSwitch('Здравствуйте! Я хотела бы записать маму, она говорит только по-русски, есть ли у вас администратор, который…'), null);
  assert.deepEqual(batchLangSwitch(['Привет', 'по-русски пожалуйста']), { lang: 'ru', only: false });
  assert.deepEqual(batchLangSwitch(['🙂', 'Русский язык пожалуйста']), { lang: 'ru', only: true });
});

test('ответ на приветствие B1 «Русский язык пожалуйста» → приветствие по-русски (ссылка /ru + IG25), без модели; язык запомнен', async () => {
  const s = setupMc({ MC_AI: 'draft' });
  const w = follow(s);
  assert.equal(w.lang, 'he');
  s.now.add(3 * 60e3);
  await say(s, 'Русский язык пожалуйста');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.A.calls.length, 0, 'модель не вызывалась');
  assert.equal(s.N.drafts.length, 1, 'MC_AI=draft → черновик Владу');
  const r = s.N.drafts[0].reply;
  assert.match(r, /^Конечно! Спасибо, что подписались на AVA/);
  assert.match(r, /anivea\.com\/ru\/account\/my-account\?promo=IG25/);
  assert.equal((s.store.q.kvGet.get('langpref:mc:874950788') || {}).v, 'ru');
});

test('auto: уходит клиенту; дальше модель получает «Клиент попросил писать на языке: русский»', async () => {
  const s = setupMc({ MC_AI: 'auto' }, [{ action: 'reply', reply: 'Full Body 30 минут — 360 ₪.', lang: 'ru' }]);
  follow(s); s.now.add(60e3);
  await say(s, 'Русский язык пожалуйста');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.M.calls.length, 1);
  assert.match(s.M.calls[0].body.data.content.messages[0].text, /^Конечно!/);
  await say(s, 'Сколько стоит?');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.A.calls.length, 1);
  assert.match(s.A.calls[0].context, /Клиент попросил писать на языке: русский/);
});

test('просьба + вопрос → отвечает модель (с подсказкой языка); не после приветствия → тоже модель', async () => {
  const s = setupMc({ MC_AI: 'draft' }, [{ action: 'reply', reply: 'x', lang: 'ru' }]);
  follow(s); s.now.add(60e3);
  await say(s, 'По-русски можно? Сколько стоит семейная съёмка?');
  s.now.add(60e3); await s.service.processAiDue();
  assert.equal(s.A.calls.length, 1);
  assert.match(s.A.calls[0].context, /язык.*русский/);
  assert.match(s.A.calls[0].context, /приветствие новому подписчику/);
});
