// Telnyx WhatsApp (developers.telnyx.com):
//  - отправка: POST https://api.telnyx.com/v2/messages/whatsapp, Bearer-ключ,
//    { from, to, whatsapp_message: { type: 'template'|'text', … }, messaging_profile_id? }
//  - подпись вебхука: Ed25519, заголовки telnyx-signature-ed25519 (base64) и telnyx-timestamp,
//    подписывается строка `${timestamp}|${сырое тело}`, старше 5 минут — отклонять
//  - события: message.received (входящее), message.echo (Влад ответил из приложения, coexistence),
//    message.sent / message.read / message.finalized (статусы, to[].status), whatsapp.account.update
const crypto = require('crypto');
const { ProviderError, isNotOnWhatsApp } = require('./index');

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function publicKeyFrom(k) {
  if (!k) return null;
  const s = String(k).trim();
  if (s.includes('BEGIN PUBLIC KEY')) return crypto.createPublicKey(s);
  const raw = Buffer.from(s, 'base64');
  if (raw.length !== 32) throw new Error('TELNYX_PUBLIC_KEY: ожидается 32 байта в base64');
  return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

function header(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const k = Object.keys(headers).find((h) => h.toLowerCase() === name);
  const v = k ? headers[k] : '';
  return Array.isArray(v) ? v[0] : (v || '');
}

function createTelnyx(c, deps = {}) {
  const fetchImpl = deps.fetch || ((...a) => fetch(...a));
  const now = deps.now || (() => Date.now());
  const toleranceSec = deps.toleranceSec || 300;
  let pubKey = null;
  try { pubKey = publicKeyFrom(c.publicKey); } catch (e) { console.error('[telnyx]', e.message); }

  async function post(body) {
    if (!c.apiKey || !c.from) throw new ProviderError('Telnyx не настроен (TELNYX_API_KEY / TELNYX_FROM)');
    const payload = { from: c.from, ...body };
    if (c.messagingProfileId) payload.messaging_profile_id = c.messagingProfileId;
    let r;
    try {
      r = await fetchImpl(`${c.base || 'https://api.telnyx.com'}/v2/messages/whatsapp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${c.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      throw new ProviderError(`Telnyx: сеть: ${e.message}`);
    }
    const txt = await r.text();
    let j = {};
    try { j = JSON.parse(txt); } catch { /* не JSON */ }
    if (!r.ok) {
      const e0 = (j.errors || [])[0] || {};
      throw new ProviderError(`Telnyx ${r.status}: ${e0.title || ''} ${e0.detail || txt.slice(0, 200)}`.trim(), {
        status: r.status, code: e0.code, detail: e0.detail || '', permanent: isNotOnWhatsApp(j.errors),
      });
    }
    return { id: j.data?.id || null, raw: j.data || null };
  }

  return {
    name: 'telnyx',
    configured: () => Boolean(c.apiKey && c.from),

    sendTemplate(to, name, lang, params = [], buttonParam = null) {
      const components = [];
      if (params.length) components.push({ type: 'body', parameters: params.map((t) => ({ type: 'text', text: String(t) })) });
      if (buttonParam != null && buttonParam !== '') {
        components.push({ type: 'button', sub_type: 'url', index: 0, parameters: [{ type: 'text', text: String(buttonParam) }] });
      }
      return post({
        to,
        whatsapp_message: {
          type: 'template',
          template: { name, language: { policy: 'deterministic', code: lang }, components },
        },
      });
    },

    sendText(to, text) {
      return post({ to, whatsapp_message: { type: 'text', text: { body: String(text), preview_url: false } } });
    },

    verifyWebhook(rawBody, headers) {
      if (!pubKey) return false;
      const sig = header(headers, 'telnyx-signature-ed25519');
      const ts = header(headers, 'telnyx-timestamp');
      if (!sig || !ts || !/^\d+$/.test(ts)) return false;
      if (Math.abs(Math.floor(now() / 1000) - Number(ts)) > toleranceSec) return false;
      const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
      try {
        return crypto.verify(null, Buffer.concat([Buffer.from(`${ts}|`, 'utf8'), body]), pubKey, Buffer.from(sig, 'base64'));
      } catch { return false; }
    },

    parseWebhook(json) {
      const d = json && json.data;
      if (!d || !d.event_type) return [];
      const p = d.payload || {};
      const evt = d.event_type;
      const toList = Array.isArray(p.to) ? p.to : (p.to ? [p.to] : []);
      const text = p.body?.text?.body ?? p.text ?? null;
      const base = { id: d.id || null, at: d.occurred_at || new Date(now()).toISOString(), raw: { event_type: evt } };
      if (evt === 'message.received') {
        const bt = p.body?.type;
        return [{ ...base, type: 'inbound', phone: p.from?.phone_number || null, text, messageId: p.id || null,
          subtype: bt === 'edit' || bt === 'revoke' ? bt : null, button: bt === 'button' || bt === 'interactive', errors: p.errors || [] }];
      }
      if (evt === 'message.echo') {
        return [{ ...base, type: 'echo', phone: toList[0]?.phone_number || null, text, messageId: p.id || null, errors: [] }];
      }
      if (evt === 'message.sent' || evt === 'message.finalized' || evt === 'message.read' || evt === 'message.delivered') {
        const status = evt === 'message.read' ? 'read' : (toList[0]?.status || (evt === 'message.sent' ? 'sent' : null));
        return [{ ...base, type: 'status', phone: toList[0]?.phone_number || null, messageId: p.id || null, status,
          errors: p.errors || [] }];
      }
      if (evt === 'whatsapp.account.update' || evt === 'account_update') {
        return [{ ...base, type: 'account', phone: null, text: p.event || null, errors: [] }];
      }
      return [{ ...base, type: 'other', phone: null, errors: [] }];
    },
  };
}

module.exports = { createTelnyx, publicKeyFrom };
