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

  // Все EARN-транзакции счёта (Wix Loyalty Transactions API, Query Loyalty Transactions):
  //   POST /loyalty-transactions/v1/loyalty-transactions/query, фильтр accountId $eq + transactionType $eq EARN,
  //   cursorPaging limit 100; https://dev.wix.com/docs/api-reference/crm/loyalty-program/accounts/transactions/query-loyalty-transactions
  // Не дочитали все страницы (больше maxPages) — ошибка: решать по неполной истории нельзя.
  async function earnTransactions(accountId, { maxPages = 10 } = {}) {
    const out = []; let cursor = null;
    for (let page = 0; page < maxPages; page++) {
      const query = cursor
        ? { cursorPaging: { limit: 100, cursor } }
        : { filter: { accountId: { $eq: accountId }, transactionType: { $eq: 'EARN' } }, cursorPaging: { limit: 100 } };
      const j = await wix('POST', '/loyalty-transactions/v1/loyalty-transactions/query', { query });
      if (!Array.isArray(j.loyaltyTransactions)) throw new Error('Wix: в ответе нет loyaltyTransactions');
      // страховка: фильтр мог не примениться — берём только транзакции этого счёта
      out.push(...j.loyaltyTransactions.filter((t) => !t.accountId || t.accountId === accountId));
      const m = j.pagingMetadata || {};
      cursor = m.cursors && m.cursors.next;
      if (!m.hasNext || !cursor) return out;
    }
    throw new Error(`Wix: больше ${maxPages * 100} транзакций — история не дочитана`);
  }

  // Метка контакта (B2: «Source: Instagram follow»). docs:
  //   Find Or Create Label — POST /contacts/v4/labels {displayName} → {label:{key}, newLabel}
  //     https://dev.wix.com/docs/api-reference/crm/members-contacts/contacts/labels/find-or-create-label
  //   Label Contact — POST /contacts/v4/contacts/{contactId}/labels {labelKeys:[…]}
  //     https://dev.wix.com/docs/api-reference/crm/members-contacts/contacts/contacts/contact-v4/label-contact
  // Ключ метки кэшируется в памяти. Нужны права ключа: Manage Contact Labels + Manage Contacts.
  const labelKeys = new Map();
  async function labelContact(contactId, displayName) {
    if (!isGuid(contactId)) throw new Error(`contactId не GUID: «${String(contactId).slice(0, 40)}»`);
    let key = labelKeys.get(displayName);
    if (!key) {
      const j = await wix('POST', '/contacts/v4/labels', { displayName });
      key = j.label && j.label.key;
      if (!key) throw new Error('Wix не вернул ключ метки');
      labelKeys.set(displayName, key);
    }
    await wix('POST', `/contacts/v4/contacts/${encodeURIComponent(contactId)}/labels`, { labelKeys: [key] });
    return key;
  }

  // Участник сайта с этим login email? (B3 шлём, только если точно нет). docs: Query Members —
  //   POST /members/v1/members/query {query:{filter:{loginEmail}}, fieldsets:['FULL']} (без FULL loginEmail не возвращается)
  //   https://dev.wix.com/docs/api-reference/crm/members-contacts/members/member-management/members/query-members
  // Ошибка (нет права Read Members и т. п.) — бросаем: вызывающий НЕ шлёт B3.
  async function isMember(email) {
    const e = String(email || '').trim().toLowerCase();
    if (!e) throw new Error('пустой email');
    const j = await wix('POST', '/members/v1/members/query', { query: { filter: { loginEmail: e } }, fieldsets: ['FULL'] });
    if (!Array.isArray(j.members)) throw new Error('Wix: в ответе нет members');
    if (j.members.length && !j.members.some((m) => m.loginEmail)) throw new Error('Wix: в ответе нет loginEmail — проверить нельзя');
    return j.members.some((m) => String(m.loginEmail || '').toLowerCase() === e);
  }

  return { configured, contactByEmail, account, earn, earnTransactions, labelContact, isMember };
}

// Транзакция = бонус за подписку в соцсетях?
//  • правило Wix «Подписка в соцсетях» (триггер social_media_channel_followed): earnInfo.followedSocialMedia.channel
//    (INSTAGRAM, FACEBOOK…) или activityType со словами social + follow — любой канал, любое время;
//  • наше начисление «Instagram follow bonus» (description) или наш idempotencyKey.
// → { source: 'wix'|'ours', channel, at } или null
function followTx(t, { description = 'Instagram follow bonus', idem = null } = {}) {
  if (!t || (t.transactionType && t.transactionType !== 'EARN')) return null;
  const e = t.earnInfo || {};
  const at = String(t.createdDate || '').slice(0, 10);
  if (e.followedSocialMedia) return { source: 'wix', channel: e.followedSocialMedia.channel || 'social', at };
  const act = String(e.activityType || '');
  if (/social/i.test(act) && /follow/i.test(act)) return { source: 'wix', channel: act, at };
  if (t.description === description || (idem && t.idempotencyKey === idem)) return { source: 'ours', channel: 'INSTAGRAM', at };
  return null;
}

module.exports = { createLoyalty, guidFrom, isGuid, followTx };
