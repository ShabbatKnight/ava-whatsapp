// 0.10.1 — оплаты терминала pay.anivea.com (Hyp) для отчёта воронок: сессии, подарочные карты, доплаты, бонусы
// подписчиков, «уличные» оплаты — всё, что терминал пишет в свой журнал заказов. Только чтение.
// Эндпоинт терминала: GET ${PAY_SALES_URL}?email=… с Authorization: Bearer ${PAY_SALES_TOKEN}
// (в терминале — FUNNEL_READ_TOKEN, строка та же). Без PAY_SALES_URL/PAY_SALES_TOKEN источник выключен.
//
// mergeSales — объединение с заказами Wix eCommerce без двойного счёта (правило — в комментарии к функции).

const DAY = 24 * 3600e3;
const SAME_TIME_MS = 10 * 60e3;   // правило A: одна покупка в обеих системах — время ±10 мин
const IN_PERSON_DAYS = 14;        // правило B: запись Wix «оплата в студии», оплаченная в терминале ≤ 14 дней после заказа
const AMOUNT_TOL = 1;             // ₪, округления

const TYPE_TO_KIND = { session: 'booking', gift_card: 'gift' };

function createPaySales({ url = '', token = '', timeoutMs = 8000 } = {}, fetchImpl = (...a) => fetch(...a)) {
  const configured = () => Boolean(url && token);

  async function salesFor(email) {
    if (!configured() || !email) return [];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(`${url}?email=${encodeURIComponent(String(email).toLowerCase())}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: ctrl.signal,
      });
      if (!r.ok) throw new Error(`terminal ${r.status}`);
      const j = await r.json();
      const list = (j && j.sales && j.sales[String(email).toLowerCase()]) || [];
      return list.filter((s) => s && s.status === 'paid' && s.paidAt).map((s) => ({
        id: s.id, date: new Date(s.paidAt).toISOString(), total: Number(s.amount) || 0, currency: s.currency || 'ILS',
        kind: TYPE_TO_KIND[s.type] || 'other', type: s.type || 'other', source: 'terminal',
      }));
    } finally { clearTimeout(timer); }
  }

  return { configured, salesFor };
}

/**
 * Объединяет оплаты одного человека из Wix eCommerce и терминала, каждая покупка — один раз.
 *
 * Обычно это разные деньги: Wix — онлайн-оплаты на сайте, терминал — QR/ссылки в студии и /gift. Пересечение возможно,
 * когда заказ Wix отмечен оплаченным, а деньги прошли через терминал (запись «оплата в студии», которую потом закрыли
 * вручную). Номера заказа Wix в терминале нет, поэтому правило по сумме и времени (тот же email — уже дано):
 *   A. |сумма терминала − сумма Wix| ≤ 1 ₪ и время оплат отличается не больше чем на 10 минут;
 *   B. заказ Wix — запись (Bookings), продажа терминала — сессия (type session), оплачена в терминале в течение 14 дней
 *      после заказа Wix и не меньше его суммы (−1 ₪): в студии могли доплатить допы.
 * Каждая запись участвует максимум в одной паре (сначала A, потом B, ближайшая по времени). Пара считается одной
 * покупкой с суммой и датой терминала (это реальные деньги через Hyp), source = 'terminal', dup = true.
 * Остальное — как есть. Возврат: [{ id, date, total, kind, source: 'wix'|'terminal', dup? }].
 */
function mergeSales(wixOrders = [], termSales = []) {
  const W = (wixOrders || []).map((o) => ({ ...o, source: 'wix', t: Date.parse(o.date) })).filter((o) => Number.isFinite(o.t));
  const T = (termSales || []).map((s) => ({ ...s, source: 'terminal', t: Date.parse(s.date) })).filter((s) => Number.isFinite(s.t));
  const usedW = new Set();
  const pairOf = new Map();
  const pass = (ok) => {
    for (const s of T) {
      if (pairOf.has(s)) continue;
      let best = null;
      for (const o of W) {
        if (usedW.has(o) || !ok(s, o)) continue;
        if (!best || Math.abs(o.t - s.t) < Math.abs(best.t - s.t)) best = o;
      }
      if (best) { usedW.add(best); pairOf.set(s, best); }
    }
  };
  pass((s, o) => Math.abs(s.total - o.total) <= AMOUNT_TOL && Math.abs(s.t - o.t) <= SAME_TIME_MS);
  pass((s, o) => o.kind === 'booking' && s.type === 'session' && s.t >= o.t - SAME_TIME_MS && s.t - o.t <= IN_PERSON_DAYS * DAY && s.total >= o.total - AMOUNT_TOL);
  const strip = ({ t, ...x }) => x;
  const out = [];
  for (const o of W) if (!usedW.has(o)) out.push(strip(o));
  for (const s of T) {
    const o = pairOf.get(s);
    out.push(o ? { ...strip(s), dup: true, wixId: o.id, kind: o.kind === 'booking' || o.kind === 'gift' ? o.kind : s.kind } : strip(s));
  }
  return out.sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

// 0.12.0 — личные ссылки бонусных минут (терминал: POST /api/integrations/ig-follow/link | status, заголовок x-ava-secret)
function createPayLinks({ base = '', secret = '', hours = 504, timeoutMs = 4000 } = {}, fetchImpl = (...a) => fetch(...a)) {
  const configured = () => Boolean(base && secret);
  async function post(path, body, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const r = await fetchImpl(`${base}${path}`, { method: 'POST', signal: ctrl.signal,
        headers: { 'content-type': 'application/json', 'x-ava-secret': secret, Accept: 'application/json' }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`terminal ${r.status}`);
      return await r.json();
    } finally { clearTimeout(timer); }
  }
  // → { code, url, expiresAt }
  async function create({ mcKey, ig = '', lang = 'he' }) {
    if (!configured()) throw new Error('PAY_LINKS_SECRET не задан');
    const j = await post('/api/integrations/ig-follow/link', { mcKey, ig, lang, hours }, timeoutMs);
    if (!j || !j.code || !j.url) throw new Error('terminal: пустой ответ');
    const url = /^https?:\/\//.test(j.url) ? j.url : `${base}${j.url.startsWith('/') ? '' : '/'}${j.url}`;
    return { code: j.code, url, expiresAt: j.expiresAt || null };
  }
  // → { [code]: { opened, claimed, amount, offerId, test, paidAt } | { missing: true } }
  async function status(codes) {
    if (!configured() || !codes || !codes.length) return {};
    const out = {};
    for (let i = 0; i < codes.length; i += 200) {
      const j = await post('/api/integrations/ig-follow/status', { codes: codes.slice(i, i + 200) }, Math.max(timeoutMs, 8000));
      Object.assign(out, (j && j.links) || {});
    }
    return out;
  }
  return { configured, create, status };
}

module.exports = { createPaySales, createPayLinks, mergeSales, SAME_TIME_MS, IN_PERSON_DAYS };
