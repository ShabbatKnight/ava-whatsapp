// HTTP-входы целиком: /health, /wa/send, /wa/wix, /wa/webhook (подпись Telnyx), /admin.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { createService } = require('../server/service');
const { createApp } = require('../server/app');
const { createTelnyx } = require('../server/providers/telnyx');
const { fakeWix } = require('./helpers');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');

async function boot(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-wa-app-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_KINDS: 'reminder,gift', WA_INTERNAL_TOKEN: 'int-tok', WA_WIX_SECRET: 'wix-sec', WA_ADMIN_KEY: 'adm',
    TELNYX_API_KEY: 'k', TELNYX_FROM: '+972549928837', TELNYX_PUBLIC_KEY: PUB, ...env });
  const store = openDb(dir);
  const sent = [];
  const provider = createTelnyx(cfg.TELNYX, { fetch: async (u, o) => { sent.push(JSON.parse(o.body)); return new Response(JSON.stringify({ data: { id: `m${sent.length}` } }), { status: 200 }); } });
  const W = fakeWix();
  const now = () => Date.parse('2026-12-03T12:40:00Z');
  const service = createService({ cfg, store, provider, wix: W.api, now });
  const app = createApp({ cfg, service, store, provider });
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { base, srv, W, sent, store, service, close: () => srv.close() };
}
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test('/health без секретов', async () => {
  const a = await boot();
  const j = await (await fetch(`${a.base}/health`)).json();
  assert.equal(j.ok, true); assert.equal(j.mode, 'live');
  assert.doesNotMatch(JSON.stringify(j), /int-tok|wix-sec|adm"/);
  a.close();
});

test('/wa/send: ключ обязателен; сертификат уходит; повтор — дубль; reminder через send нельзя', async () => {
  const a = await boot();
  const body = { kind: 'gift', ref: 'ord-1', to: '054-111-2233', lang: 'he', vars: { name: 'Dana Levi', what: '₪360', cardPath: 'abc123' } };
  const post = (b, key) => fetch(`${a.base}/wa/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'x-wa-key': key } : {}) }, body: JSON.stringify(b) });
  assert.equal((await post(body)).status, 401);
  assert.equal((await post(body, 'wrong')).status, 401);
  const r = await (await post(body, 'int-tok')).json();
  assert.equal(r.status, 'scheduled');
  await wait();
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0].whatsapp_message.template.name, 'ava_gift_card');
  assert.equal((await (await post(body, 'int-tok')).json()).status, 'duplicate');
  assert.equal((await post({ ...body, kind: 'reminder' }, 'int-tok')).status, 400);
  a.close();
});

test('/wa/wix: секрет, bookingId из query или тела', async () => {
  const a = await boot();
  const id = '22222222-2222-4222-8222-222222222222';
  a.W.booking({ id, startDate: '2026-12-04T12:30:00.000Z' });
  assert.equal((await fetch(`${a.base}/wa/wix?k=bad&kind=reminder&bookingId=${id}`)).status, 403);
  const r1 = await (await fetch(`${a.base}/wa/wix?k=wix-sec&kind=reminder&bookingId=${id}`)).json();
  assert.equal(r1.status, 'scheduled');
  const r2 = await (await fetch(`${a.base}/wa/wix?k=wix-sec&kind=reminder`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { booking: { id } } }) })).json();
  assert.equal(r2.status, 'duplicate');
  const r3 = await (await fetch(`${a.base}/wa/wix?k=wix-sec&kind=reminder`, { method: 'POST' })).json();
  assert.equal(r3.reason, 'no bookingId');
  a.close();
});

test('/wa/webhook: подпись обязательна; STOP → стоп-лист; echo → бот молчит', async () => {
  const a = await boot();
  const send = (obj, good = true) => {
    const body = JSON.stringify(obj);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = crypto.sign(null, Buffer.from(`${ts}|${body}`), good ? privateKey : crypto.generateKeyPairSync('ed25519').privateKey).toString('base64');
    return fetch(`${a.base}/wa/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': ts }, body });
  };
  const stop = { data: { event_type: 'message.received', id: 'w1', occurred_at: '2026-12-03T12:40:00Z', payload: { direction: 'inbound', type: 'WHATSAPP', from: { phone_number: '+972541112233' }, to: [{ phone_number: '+972549928837' }], body: { type: 'text', text: { body: 'STOP' } } } } };
  assert.equal((await send(stop, false)).status, 401);
  await wait();
  assert.equal(a.store.q.stopGet.get('+972541112233'), undefined);
  assert.equal((await send(stop)).status, 200);
  await wait();
  assert.ok(a.store.q.stopGet.get('+972541112233'));
  const echo = { data: { event_type: 'message.echo', id: 'w2', occurred_at: '2026-12-03T12:39:00Z', payload: { direction: 'outbound', origin: 'whatsapp_business_app', to: [{ phone_number: '+972541119999' }], body: { type: 'text', text: { body: 'ok' } } } } };
  assert.equal((await send(echo)).status, 200);
  await wait();
  assert.ok(a.service.humanActive('+972541119999'));
  a.close();
});

test('/admin: без ключа 401, с ключом — страница с режимом', async () => {
  const a = await boot();
  assert.equal((await fetch(`${a.base}/admin`)).status, 401);
  const html = await (await fetch(`${a.base}/admin?k=adm`)).text();
  assert.match(html, /AVA · WhatsApp/);
  assert.match(html, /live/);
  a.close();
});

test('/wa/wix?kind=confirm → подтверждение; /b/<код> → 302 на страницу переноса Wix; плохой код — 404; < 24 ч — страница', async () => {
  const a = await boot({ WA_KINDS: 'reminder,confirm' });
  const id = '88888888-2222-4222-8222-222222222222';
  a.W.booking({ id, startDate: '2026-12-06T10:00:00.000Z', locale: 'he' });
  const r1 = await (await fetch(`${a.base}/wa/wix?k=wix-sec&kind=confirm&bookingId=${id}`, { method: 'POST' })).json();
  assert.equal(r1.status, 'scheduled');
  assert.equal(r1.key, `confirm:${id}`);
  const r2 = await (await fetch(`${a.base}/wa/wix?k=wix-sec&kind=confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ booking: { id } }) })).json();
  assert.equal(r2.status, 'duplicate');
  await wait();
  assert.equal(a.sent.length, 1);
  const tpl = a.sent[0].whatsapp_message.template;
  assert.equal(tpl.name, 'ava_booking_confirmed');
  const code = a.store.q.getSendByKey.get(`confirm:${id}`).button;
  assert.equal(JSON.stringify(tpl).includes(code), true); // код ушёл параметром URL-кнопки

  const go = await fetch(`${a.base}/b/${code}`, { redirect: 'manual' });
  assert.equal(go.status, 302);
  assert.match(go.headers.get('location'), /^https:\/\/www\.managewixbooking\.com\/booking\/tok_88888888_1\?locale=he&language=he&msid=61364f71-fe15-440e-8266-eab76ff186f1&rescheduleUrl=https%3A%2F%2Fwww\.anivea\.com%2Fhe%2Fbooking-calendar%2Ffull-body%3FbookingId%3D8888/);
  assert.equal(go.headers.get('cache-control'), 'no-store');

  assert.equal((await fetch(`${a.base}/b/x`)).status, 404);
  assert.equal((await fetch(`${a.base}/b/AAAAAAAAAAAAAAAAAAAAAA`)).status, 404);

  a.W.bookings.get(id).startDate = '2026-12-04T10:00:00.000Z'; // перенесли на завтра: до сессии < 24 ч
  const late = await fetch(`${a.base}/b/${code}`, { redirect: 'manual' });
  assert.equal(late.status, 200);
  const html = await late.text();
  assert.match(html, /dir="rtl"/);
  assert.match(html, /עד 24 שעות/);
  assert.match(html, /https:\/\/wa\.me\/972549928837/);
  a.close();
});

test('/wa/send: новые виды — галерея по contactId, чек с кнопкой, обязательные vars, отзыв через send нельзя', async () => {
  const a = await boot({ WA_KINDS: 'gallery_ready,gallery_expiring,payment_receipt,review_request' });
  const post = (b) => fetch(`${a.base}/wa/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-wa-key': 'int-tok' }, body: JSON.stringify(b) });
  const CID = 'c0ffee00-1111-4111-8111-111111111111';
  a.W.contacts.set(CID, { id: CID, locale: 'en', labels: [], phone: '+972541112233', phoneCountry: 'IL' });
  const vars = { name: 'Dana Levi', shootDate: '2026-12-03', until: '2026-12-10T10:00:00.000Z', token: 'Ab3dEfGh1jKlMn0pQrStUv' };
  const r = await (await post({ kind: 'gallery_ready', ref: 'sess-1', contactId: CID, vars })).json();
  assert.equal(r.status, 'scheduled');
  await wait();
  const m = a.sent[0].whatsapp_message.template;
  assert.equal(m.name, 'ava_photos_ready');
  assert.equal(m.language.code, 'en');
  assert.deepEqual(m.components.find((c) => c.type === 'button').parameters, [{ type: 'text', text: 'Ab3dEfGh1jKlMn0pQrStUv' }]);
  // ни телефона, ни contactId — пропуск (как раньше «нет телефона»); кривой contactId — 400
  assert.equal((await (await post({ kind: 'gallery_ready', ref: 'sess-2', vars })).json()).status, 'skipped');
  assert.equal((await post({ kind: 'gallery_ready', ref: 'sess-3', contactId: 'x', vars })).status, 400);
  // нет обязательной переменной
  const bad = await post({ kind: 'gallery_expiring', ref: 'sess-1:x', to: '0541112233', vars: { name: 'Dana', token: vars.token } });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).reason, /vars.until/);
  // чек
  const pr = await (await post({ kind: 'payment_receipt', ref: 'ord-5', to: '0541112233', lang: 'he', vars: { name: 'Dana', amount: 360, what: 'Full Body 30 min', receiptPath: 'r_0123456789abcdefABCD' } })).json();
  assert.equal(pr.status, 'scheduled');
  // отзыв планирует сам сервис
  assert.equal((await post({ kind: 'review_request', ref: 'b-1', to: '0541112233', vars: { name: 'Dana', start: '2026-12-02T10:00:00Z' } })).status, 400);
  a.close();
});
