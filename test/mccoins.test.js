// Бонусы Instagram через ManyChat (раунд 8): приветствие B1 со ссылкой и кодом IG25 (/mc/follow), отметка в сторис (/mc/story) → email → Wix Loyalty.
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
  const W = { calls: [], contacts: new Map(), accounts: new Map(), earned: [], tx: [], fail: null, seq: 0, pageSize: 100 };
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
    if (u.pathname === '/loyalty-transactions/v1/loyalty-transactions/query') {
      // транзакции: заданные в W.tx + наши earn-points (как EARN); курсор — номер страницы
      const all = [...W.tx, ...W.earned.map((e) => ({ id: e.idempotencyKey, accountId: e.account, transactionType: 'EARN', amount: e.amount, description: e.description, idempotencyKey: e.idempotencyKey, createdDate: '2026-12-03T12:40:00Z', earnInfo: { appId: e.appId } }))];
      const qy = body.query;
      if (!qy.cursorPaging.cursor) W.lastFilter = qy.filter;
      const f = W.lastFilter;
      const rows = all.filter((t) => t.accountId === f.accountId.$eq && t.transactionType === f.transactionType.$eq);
      const page = Number(qy.cursorPaging.cursor || 0);
      const slice = rows.slice(page * W.pageSize, (page + 1) * W.pageSize);
      const hasNext = (page + 1) * W.pageSize < rows.length;
      return json({ loyaltyTransactions: slice, pagingMetadata: { count: slice.length, hasNext, cursors: hasNext ? { next: String(page + 1) } : {} } });
    }
    const m = u.pathname.match(/^\/loyalty-accounts\/v1\/accounts\/([^/]+)\/earn-points$/);
    if (m) { W.earned.push({ account: m[1], ...body }); return json({ account: { id: m[1] } }); }
    if (u.pathname === '/contacts/v4/labels' && o.method === 'POST') { W.labelDefs = (W.labelDefs || 0) + 1; return json({ label: { key: 'custom.source-instagram-follow', displayName: body.displayName }, newLabel: W.labelDefs === 1 }); }
    const lm = u.pathname.match(/^\/contacts\/v4\/contacts\/([^/]+)\/labels$/);
    if (lm) { (W.labeled = W.labeled || []).push({ contact: lm[1], keys: body.labelKeys }); return json({ contact: { id: lm[1] } }); }
    if (u.pathname === '/members/v1/members/query') {
      const e = body.query.filter.loginEmail; W.memberQueries = (W.memberQueries || 0) + 1;
      return json({ members: (W.members || []).includes(e) ? [{ id: 'm1', loginEmail: e }] : [] });
    }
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
  const g = guidFrom('987654321story2026-12-03');
  assert.ok(isGuid(g)); assert.equal(g, guidFrom('987654321story2026-12-03'), 'детерминированный');
});

test('config: MC_COINS по умолчанию off, сторис 5 раз в 30 дней, код подписки IG25', () => {
  const c = loadConfig({}).MC.coins;
  assert.equal(c.mode, 'off'); assert.equal(c.storyAmount, 5); assert.equal(c.storyDays, 30); assert.equal(c.followPromo, 'IG25');
  assert.equal(loadConfig({ MC_FOLLOW_PROMO: 'IG30' }).MC.coins.followPromo, 'IG30');
  assert.equal(loadConfig({ MC_COINS: 'on' }).MC.coins.mode, 'on');
  assert.equal(loadConfig({ MC_COINS: 'yes' }).MC.coins.mode, 'off');
});

test('B1 (раунд 8): тексты дословно со ссылкой регистрации ?promo=IG25 и utm follow-b1; язык по имени; иначе HE + строка EN', () => {
  const s = setup();
  const q = '?promo=IG25&utm_source=instagram&utm_medium=instagram&utm_campaign=follow-b1';
  const he = s.service.handleMcFollow(p({ id: '1', first_name: 'דנה', last_name: '', ig_username: 'dana' }));
  assert.equal(he.lang, 'he'); assert.equal(he.skip, false);
  assert.equal(he.welcome, `היי! תודה על המעקב אחרי AVA 🤍 נרשמים באתר דרך הקישור ומקבלים 25 AVA Coins לסשן הצילום הראשון 👇\nhttps://www.anivea.com/he/account/my-account${q}`);
  const ru = s.service.handleMcFollow(p({ id: '2', first_name: 'Аня', ig_username: 'anya' }));
  assert.equal(ru.welcome, `Привет! Спасибо, что подписались на AVA 🤍 Зарегистрируйтесь на сайте по ссылке и получите 25 AVA Coins на первую фотосессию 👇\nhttps://www.anivea.com/ru/account/my-account${q}`);
  const other = s.service.handleMcFollow(p({ id: '3', first_name: 'John', last_name: 'Smith', ig_username: 'john_s' }));
  assert.equal(other.lang, 'he'); assert.ok(other.welcome.startsWith('היי!')); assert.ok(other.welcome.endsWith(`${q}\n\n${WELCOME_OTHER_LINE}`));
  const { WELCOME } = require('../server/mcCoins');
  assert.equal(WELCOME.en('L'), 'Hi! Thanks for following AVA 🤍 Sign up on our website through this link and get 25 AVA Coins toward your first photo session 👇\nL');
  assert.equal(s.M.calls.length, 0, 'приветствие отправляет ManyChat, не сервер');
  assert.equal(s.W.calls.length, 0, 'Wix при приветствии не вызывается');
});

test('B1: почту не ждём — email после приветствия идёт в обычный ИИ, коинов за подписку нет; повторная подписка → пустой welcome + skip', async () => {
  const s = setup();
  s.service.handleMcFollow(p({ first_name: 'Аня' }));
  const r = await say(s, 'вот моя почта anya@mail.com', { first_name: 'Аня' });
  assert.equal(r.status, 'stored'); assert.equal(s.W.calls.length, 0); assert.equal(s.M.calls.length, 0);
  assert.deepEqual(s.service.handleMcFollow(p({ first_name: 'Аня' })), { welcome: '', skip: true });
  // аккаунт, получивший бонус за подписку до раунда 8 (запись mc_coins), — тоже skip
  s.store.q.coinsAdd.run('2026-12-01T10:00:00Z', 'mc:555', 'x@y.com', 'follow', 5, 'ok', null);
  assert.deepEqual(s.service.handleMcFollow(p({ id: '555' })), { welcome: '', skip: true });
});

test('/mc/follow: 401 без ключа, 200 {welcome, lang, skip} с ключом', async () => {
  const s = setup();
  const app = createApp({ cfg: s.cfg, service: s.service, store: s.store, provider: fakeProvider().api });
  const srv = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (path, headers, b) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(b) });
  assert.equal((await post('/mc/follow', {}, body())).status, 401);
  assert.equal((await post('/mc/story', { 'X-AVA-Key': 'bad' }, body())).status, 401);
  assert.equal((await post('/mc/follow', { 'X-AVA-Key': 'mc-sec' }, { first_name: 'x' })).status, 400);
  const r = await post('/mc/follow', { 'X-AVA-Key': 'mc-sec' }, body({ first_name: 'Аня' }));
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.lang, 'ru'); assert.equal(j.skip, false); assert.match(j.welcome, /promo=IG25/);
  const st = await post('/mc/story', { 'X-AVA-Key': 'mc-sec' }, body());
  assert.equal(st.status, 200); assert.deepEqual(await st.json(), {});
  assert.equal((await (await fetch(`${base}/health`)).json()).mcCoins, 'on');
  srv.close();
});

test('сторис: email известен → +5 «Instagram story mention» (контакт и счёт Wix), второй раз за 30 дней — только спасибо; через 31 день — снова', async () => {
  const s = setup();
  s.W.contacts.set('anya@mail.com', CID); s.W.accounts.set(CID, AID);
  s.store.q.kvSet.run('mcemail:mc:987654321', 'anya@mail.com');
  await s.service.handleMcStory(p({ first_name: 'Аня', last_input_text: 'other@mail.com' }));
  assert.equal(s.W.earned.length, 1);
  const paths = s.W.calls.map((c) => `${c.method} ${c.path.split('?')[0]}`);
  assert.deepEqual(paths, ['POST /contacts/v4/contacts/query', 'GET /loyalty-accounts/v1/accounts/fetch-by', 'POST /loyalty-transactions/v1/loyalty-transactions/query', `POST /loyalty-accounts/v1/accounts/${AID}/earn-points`],
    'перед начислением — история сторис за 30 дней (защита от двойных коинов со Spot); без меток и участников');
  assert.equal(s.W.earned[0].description, 'Instagram story mention'); assert.equal(s.W.earned[0].amount, 5);
  assert.equal(s.W.earned[0].idempotencyKey, guidFrom('987654321story2026-12-03'));
  assert.equal(s.W.earned[0].appId, '553c79f3-5625-4f38-b14b-ef7c0d1e87df');
  assert.match(s.M.texts()[0], /^Спасибо, что отметили AVA в сторис! Начислили вам 5 AVA Coins/);
  assert.match(s.N.tg[0], /Instagram story mention.*\+5 AVA Coins/s);
  s.now.add(10 * 24 * 3600e3);
  await s.service.handleMcStory(p({ first_name: 'Аня' }));
  assert.equal(s.W.earned.length, 1);
  assert.match(s.M.texts()[1], /^Спасибо, что отметили AVA в сторис! 🤍\nAVA$/);
  assert.match(s.N.tg[s.N.tg.length - 1], /story mention refused.*limit 1 per 30 days/s);
  s.now.add(21 * 24 * 3600e3);
  await s.service.handleMcStory(p({ first_name: 'Аня' }));
  assert.equal(s.W.earned.length, 2);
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

test('сторис без MC_COINS: спасибо, без начисления, Владу NOT awarded', async () => {
  const s = setup({ MC_COINS: 'off' });
  s.store.q.kvSet.run('mcemail:mc:987654321', 'a@b.com');
  await s.service.handleMcStory(p());
  assert.equal(s.W.calls.length, 0);
  assert.match(s.M.texts()[0], /^תודה שתייגתם/);
  assert.match(s.N.tg[0], /NOT awarded/);
});

test('сторис: email в ответ с вопросом — начисление и ИИ; ошибка Wix — «добавим в ближайшее время», Telegram FAILED', async () => {
  const s = setup();
  await s.service.handleMcStory(p({ first_name: 'Аня' }));
  const r = await say(s, 'anya@mail.com а можно прийти с собакой?', { first_name: 'Аня' });
  assert.equal(r.status, 'stored', 'в тексте вопрос — ИИ тоже ответит');
  assert.equal(s.W.earned.length, 1);
  const f = setup();
  f.W.fail = { path: 'earn-points', status: 403, text: 'no permission' };
  await f.service.handleMcStory(p({ first_name: 'Аня' }));
  await say(f, 'anya@mail.com', { first_name: 'Аня' });
  assert.match(f.M.texts()[1], /^Спасибо! Почту получили — подарок добавим в ближайшее время\.\nAVA$/);
  assert.match(f.N.tg.at(-1), /FAILED.*award manually.*403/s);
  assert.equal(f.store.q.coinsRecent.all(1)[0].status, 'failed');
});

test('сторис гостя Spot без настроенного Spot (SPOT_URL пуст) → спасибо + Telegram «award manually», почту не спрашиваем', async () => {
  const s = setup();
  s.store.q.spotScan.run({ mc: '987654321', at: '2026-12-03T12:00:00.000Z', ch: 'ig' });
  await s.service.handleMcStory(p({ first_name: 'Аня' }));
  assert.match(s.M.texts()[0], /^Спасибо, что отметили AVA в сторис! 🤍\nAVA$/);
  assert.match(s.N.tg[0], /Spot story coins NOT awarded — award manually/);
  assert.equal(s.W.calls.length, 0);
});

test('Р10-3: сторис — в Wix уже «Instagram story mention (AVA Spot)» за 30 дней → не начисляем, спасибо, без Telegram', async () => {
  const s = setup();
  s.W.contacts.set('anya@mail.com', CID); s.W.accounts.set(CID, AID);
  s.W.tx.push({ id: 't-spot', accountId: AID, transactionType: 'EARN', amount: 5, description: 'Instagram story mention (AVA Spot)', createdDate: '2026-11-28T10:00:00Z', earnInfo: {} });
  s.store.q.kvSet.run('mcemail:mc:987654321', 'anya@mail.com');
  await s.service.handleMcStory(p({ first_name: 'Аня' }));
  assert.equal(s.W.earned.length, 0);
  assert.match(s.M.texts()[0], /^Спасибо, что отметили AVA в сторис! 🤍\nAVA$/);
  assert.equal(s.N.tg.length, 0);
  // старше 30 дней — начисляем
  const t = setup();
  t.W.contacts.set('anya@mail.com', CID); t.W.accounts.set(CID, AID);
  t.W.tx.push({ id: 't-old', accountId: AID, transactionType: 'EARN', amount: 5, description: 'Instagram story mention', createdDate: '2026-10-01T10:00:00Z', earnInfo: {} });
  t.store.q.kvSet.run('mcemail:mc:987654321', 'anya@mail.com');
  await t.service.handleMcStory(p({ first_name: 'Аня' }));
  assert.equal(t.W.earned.length, 1);
});

test('0.13.0: приветствие для кнопок — текст без ссылок, подписи ≤ 20 знаков, у m2 две кнопки', () => {
  const { createMcCoins, WELCOME_BUTTONS } = require('../server/mcCoins');
  for (const v of Object.keys(WELCOME_BUTTONS)) for (const l of ['he', 'en', 'ru']) for (const c of WELCOME_BUTTONS[v][l]) assert.ok([...c].length <= 20, `${v}.${l}: «${c}» длиннее 20`);
  const cfg = { SITE_URL: 'https://www.anivea.com', MC: { coins: { mode: 'off', signupPath: '/account/my-account', followPromo: 'IG25', pendingDays: 7 } } };
  const kv = new Map(); const msgs = [];
  const q = { kvGet: { get: (k) => (kv.has(k) ? { v: kv.get(k) } : undefined) }, kvSet: { run: (k, v) => kv.set(k, v) },
    coinsFollowByKey: { get: () => undefined }, msgHasSource: { get: () => undefined }, msgAdd: { run: (...a) => msgs.push(a) } };
  const c = createMcCoins({ cfg, q, now: () => Date.now(), log: () => {}, notifier: null, loyalty: null, sendMc: () => {}, mcId: (k) => k });
  const r = c.onFollow('mc:1', { firstName: 'John' });
  assert.equal(r.skip, false);
  assert.match(r.welcome, /https:\/\/www\.anivea\.com\/he\/account\/my-account\?promo=IG25/, 'старое поле welcome — со ссылкой');
  assert.doesNotMatch(r.body, /https?:/);
  assert.match(r.body, /👇\n\nPrefer English or Russian\?/);
  assert.equal(r.btn1, 'לקבלת 25 AVA Coins');
  assert.match(r.url1, /promo=IG25/);
  assert.equal(r.btn2, ''); assert.equal(r.url2, '');
  // текст при кнопке: «по кнопке», а не «по ссылке» (просьба Влада 11.12.2026); в старом поле welcome — как было
  assert.match(r.body, /דרך הכפתור/); assert.doesNotMatch(r.body, /דרך הקישור/); assert.match(r.welcome, /דרך הקישור/);
  assert.match(c.onFollow('mc:2', { firstName: 'Аня' }).body, /по кнопке ниже/);
  assert.match(c.onFollow('mc:3', { firstName: 'Анна', igUsername: 'x' }).body, /^Привет!.*по кнопке ниже и получите 25 AVA Coins/s);
});
