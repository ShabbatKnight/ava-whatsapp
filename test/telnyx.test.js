// Адаптер Telnyx: формат запроса, подпись вебхука (Ed25519, `${timestamp}|${тело}`), разбор событий.
// Тела событий — по образцу примеров developers.telnyx.com (receiving-webhooks, coexistence/webhooks, whatsapp/quickstart).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createTelnyx } = require('../server/providers/telnyx');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB_B64 = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64'); // сырые 32 байта, как в Portal
const NOW = Date.parse('2026-12-03T10:00:00Z');
const sign = (body, ts, key = privateKey) => crypto.sign(null, Buffer.from(`${ts}|${body}`), key).toString('base64');

const EX = {
  received: { data: { event_type: 'message.received', id: 'b301ed3f-1490-491f-995f-6e64e69674d4', occurred_at: '2026-12-03T10:00:00.000+00:00', record_type: 'event',
    payload: { direction: 'inbound', type: 'WHATSAPP', id: 'msg-in-1', from: { phone_number: '+972541112233' }, to: [{ phone_number: '+972549928837', status: 'webhook_delivered' }],
      body: { type: 'text', text: { body: 'הסר' } }, errors: [] } }, meta: { attempt: 1, delivered_to: 'https://wa.example/wa/webhook' } },
  echo: { data: { record_type: 'event', id: 'echo-evt-1', event_type: 'message.echo', occurred_at: '2026-12-03T10:01:00.000+00:00',
    payload: { direction: 'outbound', origin: 'whatsapp_business_app', id: 'echo-msg-1', type: 'WHATSAPP', from: { phone_number: '+972549928837' },
      to: [{ phone_number: '+972541112233' }], body: { from: '972549928837', id: 'x', foreign_id: 'wamid.X', type: 'text', text: { body: 'Конечно, ждём!' } }, cost: null, errors: [] } } },
  sent: { data: { event_type: 'message.sent', id: 'evt-sent-1', payload: { id: 'out-1', direction: 'outbound', type: 'WHATSAPP', to: [{ phone_number: '+972541112233', status: 'sent' }], errors: [], template_name: 'ava_session_reminder' } } },
  finalized: { data: { event_type: 'message.finalized', id: 'evt-fin-1', payload: { id: 'out-1', direction: 'outbound', to: [{ phone_number: '+972541112233', status: 'delivered' }], errors: [], cost: { amount: '0.0053', currency: 'USD' } } } },
  read: { data: { event_type: 'message.read', id: 'evt-read-1', payload: { id: 'out-1', to: [{ phone_number: '+972541112233', status: 'read' }] } } },
  account: { data: { event_type: 'whatsapp.account.update', id: 'evt-acc-1', payload: { record_type: 'whatsapp_account', waba_id: '123', event: 'ACCOUNT_OFFBOARDED' } } },
};

function tx(fetchImpl) {
  return createTelnyx({ apiKey: 'KEY_TEST', from: '+972549928837', publicKey: PUB_B64, base: 'https://api.telnyx.test' }, { fetch: fetchImpl, now: () => NOW });
}

test('подпись: верная проходит', () => {
  const body = JSON.stringify(EX.received);
  const ts = String(NOW / 1000);
  assert.equal(tx().verifyWebhook(Buffer.from(body), { 'telnyx-signature-ed25519': sign(body, ts), 'telnyx-timestamp': ts }), true);
});
test('подпись: изменённое тело, чужой ключ, старая метка, нет заголовков — отклоняются', () => {
  const body = JSON.stringify(EX.received);
  const ts = String(NOW / 1000);
  const t = tx();
  assert.equal(t.verifyWebhook(Buffer.from(body.replace('הסר', 'hi')), { 'telnyx-signature-ed25519': sign(body, ts), 'telnyx-timestamp': ts }), false);
  const other = crypto.generateKeyPairSync('ed25519').privateKey;
  assert.equal(t.verifyWebhook(Buffer.from(body), { 'telnyx-signature-ed25519': sign(body, ts, other), 'telnyx-timestamp': ts }), false);
  const old = String(NOW / 1000 - 600);
  assert.equal(t.verifyWebhook(Buffer.from(body), { 'telnyx-signature-ed25519': sign(body, old), 'telnyx-timestamp': old }), false);
  assert.equal(t.verifyWebhook(Buffer.from(body), {}), false);
  // без ключа — всё отклоняем
  const nokey = createTelnyx({ apiKey: 'k', from: '+1' }, { now: () => NOW });
  assert.equal(nokey.verifyWebhook(Buffer.from(body), { 'telnyx-signature-ed25519': sign(body, ts), 'telnyx-timestamp': ts }), false);
});

test('разбор: входящее, echo, статусы, аккаунт', () => {
  const t = tx();
  const [inb] = t.parseWebhook(EX.received);
  assert.deepEqual([inb.type, inb.phone, inb.text, inb.id], ['inbound', '+972541112233', 'הסר', 'b301ed3f-1490-491f-995f-6e64e69674d4']);
  const [echo] = t.parseWebhook(EX.echo);
  assert.deepEqual([echo.type, echo.phone, echo.text], ['echo', '+972541112233', 'Конечно, ждём!']);
  assert.deepEqual(t.parseWebhook(EX.sent).map((e) => [e.type, e.messageId, e.status]), [['status', 'out-1', 'sent']]);
  assert.equal(t.parseWebhook(EX.finalized)[0].status, 'delivered');
  assert.equal(t.parseWebhook(EX.read)[0].status, 'read');
  assert.deepEqual([t.parseWebhook(EX.account)[0].type, t.parseWebhook(EX.account)[0].text], ['account', 'ACCOUNT_OFFBOARDED']);
  assert.deepEqual(t.parseWebhook({}), []);
});

test('sendTemplate: тело запроса по документации Telnyx', async () => {
  let req;
  const t = tx(async (url, opts) => { req = { url, opts }; return new Response(JSON.stringify({ data: { id: 'out-42', record_type: 'message' } }), { status: 200 }); });
  const r = await t.sendTemplate('+972541112233', 'ava_gift_card', 'he', ['Dana', '₪360'], 'order/abc');
  assert.equal(r.id, 'out-42');
  assert.equal(req.url, 'https://api.telnyx.test/v2/messages/whatsapp');
  assert.equal(req.opts.headers.Authorization, 'Bearer KEY_TEST');
  assert.deepEqual(JSON.parse(req.opts.body), {
    from: '+972549928837', to: '+972541112233',
    whatsapp_message: { type: 'template', template: { name: 'ava_gift_card', language: { policy: 'deterministic', code: 'he' }, components: [
      { type: 'body', parameters: [{ type: 'text', text: 'Dana' }, { type: 'text', text: '₪360' }] },
      { type: 'button', sub_type: 'url', index: 0, parameters: [{ type: 'text', text: 'order/abc' }] },
    ] } },
  });
});

test('sendText и ошибки API', async () => {
  let body;
  const ok = tx(async (u, o) => { body = JSON.parse(o.body); return new Response('{"data":{"id":"t1"}}', { status: 200 }); });
  await ok.sendText('+972541112233', 'שלום');
  assert.deepEqual(body.whatsapp_message, { type: 'text', text: { body: 'שלום', preview_url: false } });
  const bad = tx(async () => new Response(JSON.stringify({ errors: [{ code: '40008', title: 'Undeliverable', detail: 'Meta 131026: message undeliverable' }] }), { status: 400 }));
  await assert.rejects(bad.sendTemplate('+972541112233', 'x', 'he', []), (e) => e.permanent === true && e.code === '40008');
  const tmpl = tx(async () => new Response(JSON.stringify({ errors: [{ code: '40008', title: 'Template not approved' }] }), { status: 400 }));
  await assert.rejects(tmpl.sendTemplate('+972541112233', 'x', 'he', []), (e) => e.permanent === false);
});
