// Wix Contacts + Wix Loyalty для бонусов Instagram (подписка, отметка в сторис).
// Запросы — как в ava-gallery/server/share.js (проверено там на живом сайте 2.12.2026):
//   контакт по email: POST /contacts/v4/contacts/query, нет — POST /contacts/v4/contacts;
//   счёт: GET /loyalty-accounts/v1/accounts/fetch-by?contactId=… (404 → создать POST /loyalty-accounts/v1/accounts);
//   начисление: POST /loyalty-accounts/v1/accounts/{id}/earn-points с idempotencyKey (GUID).
// НЕ использовать /accounts/secondary-id — такого метода нет (баг галерей 27.11–2.12.2026).
const crypto = require('crypto');

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isGuid = (v) => GUID_RE.test(String(v || ''));
// детерминированный GUID из строки — idempotencyKey (тот же, что в share.js)
const guidFrom = (str) => {
  const h = crypto.createHash('sha256').update(String(str)).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

function createLoyalty({ apiKey, siteId, base, appId }, fetchImpl = (...a) => fetch(...a)) {
  const configured = () => Boolean(apiKey);

  async function wix(method, path, body) {
    if (!apiKey) throw new Error('WIX_API_KEY не задан');
    const r = await fetchImpl(`${base}${path}`, {
      method,
      headers: { Authorization: apiKey, 'wix-site-id': siteId, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let j = {}; try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
    if (!r.ok) { const e = new Error(`Wix ${r.status}: ${text.slice(0, 200)}`); e.status = r.status; throw e; }
    return j;
  }

  // → { id, created }
  async function contactByEmail(email, { first, last } = {}) {
    const q = await wix('POST', '/contacts/v4/contacts/query', { query: { filter: { 'info.emails.email': email }, paging: { limit: 1 } } });
    if (q.contacts && q.contacts[0] && q.contacts[0].id) return { id: q.contacts[0].id, created: false };
    const name = first ? { name: { first: String(first).slice(0, 60), ...(last ? { last: String(last).slice(0, 60) } : {}) } } : {};
    const c = await wix('POST', '/contacts/v4/contacts', { info: { emails: { items: [{ email, tag: 'MAIN' }] }, ...name } });
    if (!c.contact || !c.contact.id) throw new Error('Wix не вернул id нового контакта');
    return { id: c.contact.id, created: true };
  }

  async function fetchAccount(contactId) {
    try {
      const j = await wix('GET', `/loyalty-accounts/v1/accounts/fetch-by?contactId=${encodeURIComponent(contactId)}`);
      return (j.account && j.account.id) || null;
    } catch (e) { if (e.status === 404) return null; throw e; }
  }

  // → { id, created }
  async function account(contactId) {
    if (!isGuid(contactId)) throw new Error(`contactId не GUID: «${String(contactId).slice(0, 40)}»`);
    const found = await fetchAccount(contactId);
    if (found) return { id: found, created: false };
    try {
      const c = await wix('POST', '/loyalty-accounts/v1/accounts', { contactId });
      if (c.account && c.account.id) return { id: c.account.id, created: true };
    } catch (e) { if (e.status !== 409) throw e; } // создан параллельно — перечитаем
    const again = await fetchAccount(contactId);
    if (!again) throw new Error('Wix не вернул id аккаунта лояльности');
    return { id: again, created: false };
  }

  async function earn(accountId, amount, description, idempotencyKey) {
    return wix('POST', `/loyalty-accounts/v1/accounts/${accountId}/earn-points`, {
      accountId, amount, description: String(description).slice(0, 100), appId, idempotencyKey,
    });
  }

  return { configured, contactByEmail, account, earn };
}

module.exports = { createLoyalty, guidFrom, isGuid };
