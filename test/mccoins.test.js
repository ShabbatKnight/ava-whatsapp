// Бонусы Instagram через ManyChat: приветствие подписчику (/mc/follow), email → Wix Loyalty, отметка в сторис (/mc/story).
// Wix и ManyChat — моки fetch (настоящий loyalty.js проверяется на путях и телах запросов).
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
const { createLoyalty, guidFrom, isGuid } = require('../server/loyalty');
const { extractEmail, textLang, WELCOME_OTHER_LINE } = require('../server/mcCoins');
const { fakeWix, fakeProvider, clock } = require('./helpers');

const CID = '11111111-2222-4333-8444-555555555555';
const AID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

// мок Wix: контакты по email, счета лояльности, начисления
function wixApi() {
  const W = { calls: [], contacts: new Map(), accounts: new Map(), earned: [], fail: null, seq: 0 };
  W.fetch = async (url, o) => {
    const u = new URL(url); const body = o.body ? JSON.parse(o.body) : null;
    W.calls.push({ method: o.method, path: u.pathname + u.search, body, headers: o.headers });
    const json = (j, st = 200) => new Response(JSON.stringify(j), { status: st });
    if (W.fail && u.pathname.includes(W.fail.path)) return new Response(W.fail.text || 'boom', { status: W.fail.status || 500 });
    if (u.pathname === '/contacts/v4/contacts/query') {
      const id = W.contacts.get(body.query.filter['info.emails.email']);
      return json({ contacts: id ? [{ id }] : [] });
    }
    if (u.pathname === '/contacts/v4/contacts' && o.method === 'POST') {
      const id = `${String(++W.seq).padStart(8, '0')}-2222-4333-8444-555555555555`;
      W.contacts.set(body.info.emails.items[0].email, id);
      return json({ contact: { id } });
    }
    if (u.pathname === '/loyalty-accounts/v1/accounts/fetch-by') {
      const a = W.accounts.get(u.searchParams.get('contactId'));
      return a ? json({ account: { id: a } }) : json({ message: 'not found' }, 404);
    }
    if (u.pathname === '/loyalty-accounts/v1/accounts' && o.method === 'POST') {
      const id = `${String(++W.seq).padStart(8, '0')}-bbbb-4ccc-8ddd-eeeeeeeeeeee`;
      W.accounts.set(body.contactId, id);
      return json({ account: { id } });
    }
    const m = u.pathname.match(/^\/loyalty-accounts\/v1\/accounts\/([^/]+)\/earn-points$/);
    if (m) { W.earned.push({ account: m[1], ...body }); return json({ account: { id: m[1] } }); }
    return json({ message: `unexpected ${u.pathname}` }, 404);
  };
  return W;
}
function mcApi() {
  const M = { calls: [] };
  M.fetch = async (url, o) => { M.calls.push({ url, body: JSON.parse(o.body) }); return new Response(JSON.stringify({ status: 'success' }), { status: 200 }); };
  M.texts = () => M.calls.filter((c) => c.url.endsWith('/fb/sending/sendContent')).map((c) => c.body.data.content.messages[0].text);
  return M;
}

function setup(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-coins-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_AI: 'off', MC_AI: 'draft', MC_SECRET: 'mc-sec', MC_API_TOKEN: 'mc-tok', WIX_API_KEY: 'wix-key', MC_COINS: 'on', ...env });
  const store = openDb(dir);
  const now = clock('2026-12-03T12:40:00Z');
  const M = mcApi(); const W = wixApi();
  const manychat = createManychat({ apiToken: cfg.MC.apiToken, base: 'https://mc.test' }, M.fetch);
  const loyalty = createLoyalty({ ...cfg.WIX, base: 'https://wix.test', appId: cfg.MC.coins.appId }, W.fetch);
  const N = { tg: [] };
  const notifier = { async send(html) { N.tg.push(html); }, async draft() {}, async handoff() {}, configured: () => true };
  const service = createService({ cfg, store, provider: fakeProvider().api, wix: fakeWix().api, now, notifier, manychat, loyalty });
  return { cfg, store, now, M, W, N, service };
}
const body = (o = {}) => ({ id: '987654321', first_name: 'Dana', last_name: 'Levi', ig_username: 'dana.l', last_input_text: 'old text', ...o });
const p = (o) => parseInbound(body(o));
async function say(s, text, o = {}) { const r = s.service.handleMcInbound(p({ text, ...o })); if (r && r.done) await r.done; return r; }

test('helpers: email из текста, язык текста, GUID для idempotencyKey', () => {
  assert.equal(extractEmail('моя почта Anna.K+1@Gmail.com, спасибо'), 'anna.k+1@gmail.com');
  assert.equal(extractEmail('нет почты'), null);
  assert.equal(textLang('dana@x.com'), null, 'только email — язык не определён');
  assert.equal(textLang('המייל שלי dana@x.com'), 'he');
  assert.equal(textLang('вот dana@x.com'), 'ru');
  assert.equal(textLang('here it is dana@x.com'), 'en');
  const g = guidFrom('987654321follow');
  assert.ok(isGuid(g)); assert.equal(g, guidFrom('987654321follow'), 'детерминированный');
  assert.notEqual(g, guidFrom('987654321story2026-12-03'));
});

test('config: MC_COINS по умолчанию off, суммы по умолчанию 5/5/20, 30 дней', () => {
  const c = loadConfig({}).MC.coins;
  assert.equal(c.mode, 'off'); assert.equal(c.followAmount, 5); assert.equal(c.storyAmount, 5); assert.equal(c.signupAmount, 20); assert.equal(c.storyDays, 30);
  assert.equal(loadConfig({ MC_COINS: 'on' }).MC.coins.mode, 'on');
  assert.equal(loadConfig({ MC_COINS: 'yes' }).MC.coins.mode, 'off');
});

test('приветствие: иврит по имени → HE; кириллица → RU; латиница → HE + строка на английском', () => {
  const s = setup();
  const he = s.service.handleMcFollow(p({ id: '1', first_name: 'דנה', last_name: '', ig_username: 'dana' }));
  assert.equal(he.lang, 'he'); assert.match(he.welcome, /^היי! תודה על המעקב אחרי AVA :\) נשמח לתת לכם ₪5 ראשונים/); assert.match(he.welcome, /₪20.*₪25/);
  assert.doesNotMatch(he.welcome, /Prefer English/);
  const ru = s.service.handleMcFollow(p({ id: '2', first_name: 'Аня', ig_username: 'anya' }));
  assert.equal(ru.lang, 'ru'); assert.match(ru.welcome, /^Привет! Спасибо, что подписались на AVA :\) Хотим подарить вам первые ₪5 на фотосессию\..*На какую почту добавить подарок\?$/s);
  const other = s.service.handleMcFollow(p({ id: '3', first_name: 'John', last_name: 'Smith', ig_username: 'john_s' }));
  assert.equal(other.lang, 'he'); assert.match(other.welcome, /^היי!/); assert.ok(other.welcome.endsWith(WELCOME_OTHER_LINE));
  assert.equal(s.M.calls.length, 0, 'приветствие отправляет ManyChat, не сервер');
  assert.equal(s.W.calls.length, 0, 'Wix при приветствии не вызывается');
});

test('/mc/follow: 401 без ключа, 200 {welcome, lang} с ключом', async () => {
  const s = setup();
  const app = createApp({ cfg: s.cfg, service: s.service, store: s.store, provider: fakeProvider().api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (path, headers, b) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(b) });
  assert.equal((await post('/mc/follow', {}, body())).status, 401);
  assert.equal((await post('/mc/story', { 'X-AVA-Key': 'bad' }, body())).status, 401);
  assert.equal((await post('/mc/follow', { 'X-AVA-Key': 'mc-sec' }, { first_name: 'x' })).status, 400);
  const r = await post('/mc/follow', { 'X-AVA-Key': 'mc-sec' }, body({ first_name: 'Аня' }));
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.lang, 'ru'); assert.match(j.welcome, /^Привет!/);
  const st = await post('/mc/story', { 'X-AVA-Key': 'mc-sec' }, body());
  assert.equal(st.status, 200); assert.deepEqual(await st.json(), {});
  const h = await (await fetch(`${base}/health`)).json();
  assert.equal(h.mcCoins, 'on');
  srv.close();
});

test('подписка → email: новый контакт Wix, новый счёт, +5 с idempotencyKey, ответ сразу (без ИИ), Telegram', async () => {
  const s = setup();
  s.service.handleMcFollow(p({ first_name: 'Аня', last_name: 'К' }));
  const r = await say(s, 'вот моя почта anya@mail.com', { first_name: 'Аня', last_name: 'К' });
  assert.equal(r.status, 'coins');
  // пути Wix — как в share.js; secondary-id не используется
  const paths = s.W.calls.map((c) => `${c.method} ${c.path.split('?')[0]}`);
  assert.deepEqual(paths, ['POST /contacts/v4/contacts/query', 'POST /contacts/v4/contacts', 'GET /loyalty-accounts/v1/accounts/fetch-by', 'POST /loyalty-accounts/v1/accounts', `POST /loyalty-accounts/v1/accounts/${s.W.earned[0].account}/earn-points`]);
  assert.ok(!s.W.calls.some((c) => c.path.includes('secondary-id')));
  assert.equal(s.W.calls[1].body.info.name.first, 'Аня');
  assert.equal(s.W.calls[0].headers.Authorization, 'wix-key');
  const e = s.W.earned[0];
  assert.equal(e.amount, 5); assert.equal(e.description, 'Instagram follow bonus'); assert.equal(e.idempotencyKey, guidFrom('987654321follow'));
  assert.equal(e.appId, '553c79f3-5625-4f38-b14b-ef7c0d1e87df');
  const t = s.M.texts();
  assert.equal(t.length, 1);
  assert.match(t[0], /^Начислили 5 AVA Coins! Зарегистрируйтесь на сайте с этой почтой — и получите ещё ₪20: https:\/\/www\.anivea\.com\/ru\/account\/my-account\nAVA$/);
  assert.equal(s.store.q.inboxRecent.all(1)[0].status, 'coins', 'ИИ это сообщение не обрабатывает');
  assert.equal(s.N.tg.length, 1); assert.match(s.N.tg[0], /Instagram follow bonus.*\+5 AVA Coins/s); assert.match(s.N.tg[0], /anya@mail\.com/);
  assert.match(s.N.tg[0], /contact created, loyalty account created/);
});

test('email без текста: язык — из приветствия; только email на английском имени → иврит; EN по тексту', async () => {
  const s = setup();
  s.W.contacts.set('dana@x.com', CID); s.W.accounts.set(CID, AID);
  s.service.handleMcFollow(p({ first_name: 'Dana' }));
  await say(s, 'dana@x.com');
  assert.match(s.M.texts()[0], /^הוספנו לכם 5 AVA Coins! .*https:\/\/www\.anivea\.com\/he\/account\/my-account\nAVA$/s);
  assert.equal(s.W.calls.filter((c) => c.method === 'POST' && c.path === '/contacts/v4/contacts').length, 0, 'контакт найден — не создаётся');
  assert.equal(s.W.earned[0].account, AID);
  const s2 = setup();
  s2.service.handleMcFollow(p({ first_name: 'John' }));
  await say(s2, 'sure, it is john@x.com', { first_name: 'John' });
  assert.match(s2.M.texts()[0], /^We've added 5 AVA Coins! Sign up on our website with this email and get another ₪20: https:\/\/www\.anivea\.com\/account\/my-account\nAVA$/);
});

test('без ожидания подарка или без email — обычный ИИ; ожидание истекает через MC_PENDING_DAYS', async () => {
  const s = setup();
  let r = await say(s, 'my email is a@b.com');
  assert.equal(r.status, 'stored', 'не ждём подарок — email обычное сообщение');
  s.service.handleMcFollow(p());
  r = await say(s, 'а сколько стоит съёмка?');
  assert.equal(r.status, 'stored'); assert.equal(s.W.calls.length, 0);
  s.now.add(15 * 24 * 3600e3);
  r = await say(s, 'b@b.com');
  assert.equal(r.status, 'stored', 'через 15 дней ожидание истекло');
  assert.equal(s.W.earned.length, 0);
});

test('раз на Instagram-аккаунт и раз на email: повторная подписка, другой аккаунт с той же почтой — отказ', async () => {
  const s = setup();
  s.service.handleMcFollow(p({ first_name: 'Аня' }));
  await say(s, 'anya@mail.com');
  // тот же аккаунт: приветствие отдаём, но ждать email не будем
  s.service.handleMcFollow(p({ first_name: 'Аня' }));
  s.now.add(3600e3);
  const r = await say(s, 'anya2@mail.com');
  assert.equal(r.status, 'stored');
  // другой аккаунт, та же почта
  s.service.handleMcFollow(p({ id: '555', first_name: 'Аня' }));
  const r2 = await say(s, 'ANYA@mail.com', { id: '555', first_name: 'Аня' });
  assert.equal(r2.status, 'coins');
  assert.equal(s.W.earned.length, 1, 'второго начисления нет');
  const t = s.M.texts();
  assert.match(t[t.length - 1], /^Подарок на эту почту уже был начислен раньше\. .*\/ru\/account\/my-rewards\nAVA$/s);
  assert.match(s.N.tg[s.N.tg.length - 1], /follow bonus refused.*email already got it/s);
  // отказ + вопрос в том же сообщении → и ИИ ответит
  s.service.handleMcFollow(p({ id: '556', first_name: 'Аня' }));
  const r3 = await say(s, 'anya@mail.com а можно прийти с собакой?', { id: '556', first_name: 'Аня' });
  assert.equal(r3.status, 'stored');
});

test('MC_COINS=off: ничего не начисляется, Владу «начислить вручную», сообщение уходит ИИ', async () => {
  const s = setup({ MC_COINS: 'off' });
  s.service.handleMcFollow(p());
  const r = await say(s, 'dana@x.com');
  assert.equal(r.status, 'stored');
  assert.equal(s.W.calls.length, 0); assert.equal(s.M.calls.length, 0);
  assert.match(s.N.tg[0], /NOT awarded.*MC_COINS=off/s);
});

test('ошибка Wix: запись failed, клиенту «добавим в ближайшее время», Владу FAILED; повтор после ошибки возможен', async () => {
  const s = setup();
  s.W.fail = { path: 'earn-points', status: 403, text: 'no permission' };
  s.service.handleMcFollow(p({ first_name: 'Аня' }));
  await say(s, 'anya@mail.com');
  assert.match(s.M.texts()[0], /^Спасибо! Почту получили — подарок добавим в ближайшее время\.\nAVA$/);
  assert.match(s.N.tg[0], /FAILED.*award manually.*403/s);
  assert.equal(s.store.q.coinsRecent.all(1)[0].status, 'failed');
  s.W.fail = null;
  s.service.handleMcFollow(p({ first_name: 'Аня' }));
  s.now.add(3600e3);
  await say(s, 'anya@mail.com');
  assert.equal(s.W.earned.length, 1, 'после ошибки follow можно начислить (тот же idempotencyKey — Wix не задвоит)');
});

test('сторис: email известен → +5 «Instagram story mention», второй раз за 30 дней — только спасибо; через 31 день — снова', async () => {
  const s = setup();
  s.W.contacts.set('anya@mail.com', CID); s.W.accounts.set(CID, AID);
  s.service.handleMcFollow(p({ first_name: 'Аня' }));
  await say(s, 'anya@mail.com');
  s.now.add(24 * 3600e3);
  await s.service.handleMcStory(p({ first_name: 'Аня', last_input_text: 'other@mail.com' }));
  assert.equal(s.W.earned.length, 2);
  assert.equal(s.W.earned[1].description, 'Instagram story mention'); assert.equal(s.W.earned[1].amount, 5);
  assert.equal(s.W.earned[1].idempotencyKey, guidFrom('987654321story2026-12-04'));
  assert.match(s.M.texts()[1], /^Спасибо, что отметили AVA в сторис! Начислили вам 5 AVA Coins/);
  s.now.add(10 * 24 * 3600e3);
  await s.service.handleMcStory(p({ first_name: 'Аня' }));
  assert.equal(s.W.earned.length, 2);
  assert.match(s.M.texts()[2], /^Спасибо, что отметили AVA в сторис! 🤍\nAVA$/);
  assert.match(s.N.tg[s.N.tg.length - 1], /story mention refused.*limit 1 per 30 days/s);
  s.now.add(21 * 24 * 3600e3);
  await s.service.handleMcStory(p({ first_name: 'Аня' }));
  assert.equal(s.W.earned.length, 3);
});

test('сторис: email неизвестен → спасибо + вопрос про почту; email → +5 за сторис; лимит и по email', async () => {
  const s = setup();
  await s.service.handleMcStory(p({ first_name: 'דנה' }));
  assert.match(s.M.texts()[0], /^תודה שתייגתם את AVA בסטורי! נשמח לתת לכם 5 AVA Coins/);
  assert.equal(s.W.calls.length, 0);
  await say(s, 'dana@x.com', { first_name: 'דנה' });
  assert.equal(s.W.earned.length, 1); assert.equal(s.W.earned[0].description, 'Instagram story mention');
  assert.match(s.M.texts()[1], /^תודה שתייגתם את AVA בסטורי! הוספנו לכם 5 AVA Coins/);
  // другой Instagram-аккаунт с той же почтой через 5 дней — лимит по email
  s.now.add(5 * 24 * 3600e3);
  await s.service.handleMcStory(p({ id: '777', first_name: 'דנה' }));
  await say(s, 'dana@x.com', { id: '777', first_name: 'דנה' });
  assert.equal(s.W.earned.length, 1);
});

test('подписка + сторис до email: одно сообщение с почтой → два начисления, ответ с суммой 10', async () => {
  const s = setup();
  s.service.handleMcFollow(p({ first_name: 'Аня' }));
  await s.service.handleMcStory(p({ first_name: 'Аня' }));
  await say(s, 'anya@mail.com');
  assert.deepEqual(s.W.earned.map((e) => [e.description, e.amount]), [['Instagram follow bonus', 5], ['Instagram story mention', 5]]);
  assert.match(s.M.texts()[1], /^Начислили 10 AVA Coins!/);
  assert.equal(s.N.tg.filter((x) => /🪙/.test(x)).length, 2);
});

test('сторис без MC_COINS: спасибо, без начисления, Владу NOT awarded', async () => {
  const s = setup({ MC_COINS: 'off' });
  s.store.q.kvSet.run('mcemail:mc:987654321', 'a@b.com');
  await s.service.handleMcStory(p());
  assert.equal(s.W.calls.length, 0);
  assert.match(s.M.texts()[0], /^תודה שתייגתם/);
  assert.match(s.N.tg[0], /NOT awarded/);
});
