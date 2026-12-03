// «Человек сам нам написал» → ava-spot-server (решение Влада 3.12.2026): гостей Spot, написавших в директ или в WhatsApp,
// Spot метит в Wix «Ads: Lead» (аудитория для рекламы). ava-whatsapp только сообщает — метку ставит Spot.
//   POST ${SPOT_URL}/api/spot/lead, Authorization: Bearer WA_INTERNAL_TOKEN,
//   тело { mc?, email?, phone?, channel: 'ig'|'wa', source?: 'ig'|'fb'|'tt', at } → 200 { ok, matched }.
//   0.8.3: ManyChat-каналы (Instagram, Messenger, TikTok) — один контакт mc, поэтому channel для Spot всегда 'ig' (контракт Spot
//   принимает только 'ig'|'wa' — не меняем), реальный канал — в поле source. Научить Spot различать fb/tt — отдельная задача.
// Когда: входящее сообщение человека (директ через ManyChat /mc/inbound, WhatsApp через вебхук провайдера);
//   не STOP / стоп-слово, не кнопка / постбэк, не правка / удаление, не повтор того же текста.
// Один вызов на человека в сутки (день по Израилю): ключ lead:<channel>:<mc|phone>:<YYYY-MM-DD> в lead_reports.
// Отправка фоном — ответ человеку не ждёт. Сеть / таймаут / 5xx / 408 / 429 — повтор раз в 5 мин, не дольше 2 ч
// (как очередь уведомлений Spot). Прочие 4xx (в том числе 404 до деплоя эндпоинта в Spot) — в лог, без повторов.
// Выключатель SPOT_LEAD_REPORT=off|on (по умолчанию off): при off ничего не пишется и не отправляется.
const T = require('./time');

const MIN = 60e3;
const RETRY_EVERY_MS = 5 * MIN;
const RETRY_FOR_MS = 120 * MIN;

function createLeadReporter({ cfg, q, now, log, fetchImpl = (...a) => fetch(...a), timeoutMs = 5000 }) {
  const S = (cfg.MC && cfg.MC.spot) || {};
  const url = S.url || '';
  const token = cfg.INTERNAL_TOKEN || '';
  const iso = (t = now()) => new Date(t).toISOString();
  const mode = () => (S.lead === 'on' ? 'on' : 'off');
  const configured = () => Boolean(url && token);
  const ctx = (who) => ({ kind: 'lead', phone: who });

  // p: { channel: 'ig'|'wa', source?: 'ig'|'fb'|'tt' (только для ig), mc?, phone?, email?, at? } → { queued, done } | { skipped }
  function report(p) {
    if (mode() !== 'on') return { skipped: 'SPOT_LEAD_REPORT=off' };
    if (!configured()) { log('warn', 'lead: SPOT_URL или WA_INTERNAL_TOKEN не задан — не сообщаем'); return { skipped: 'not configured' }; }
    const channel = p.channel === 'wa' ? 'wa' : 'ig';
    const who = channel === 'ig' ? (p.mc ? `mc:${p.mc}` : null) : (p.phone || null);
    if (!who) return { skipped: 'no id' };
    const day = T.parts(new Date(now()), cfg.TIMEZONE || 'Asia/Jerusalem').ymd;
    const body = { channel, at: p.at && Number.isFinite(Date.parse(p.at)) ? new Date(Date.parse(p.at)).toISOString() : iso() };
    const source = channel === 'ig' ? (['ig', 'fb', 'tt'].includes(p.source) ? p.source : 'ig') : 'wa';
    if (channel === 'ig') { body.mc = String(p.mc); body.source = source; } else body.phone = p.phone;
    if (p.email) body.email = String(p.email).trim().toLowerCase();
    const key = `lead:${channel}:${who.replace(/^mc:/, '')}:${day}`;
    const ins = q.leadAdd.run({ key, channel, source, who, body: JSON.stringify(body), now: iso() });
    if (!ins.changes) return { skipped: 'already reported today' };
    const row = q.leadGet.get(key);
    const done = Promise.resolve().then(() => send(row)).catch((e) => log('error', `lead: ${e.message}`, ctx(who)));
    return { queued: true, done };
  }

  async function post(body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(`${url}/api/spot/lead`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body, signal: ctrl.signal });
      let j = null; try { j = await r.json(); } catch { /* не JSON */ }
      return { status: r.status, ok: r.ok, json: j };
    } catch (e) {
      return { status: null, ok: false, error: e.name === 'AbortError' ? `timeout ${timeoutMs} ms` : e.message };
    } finally { clearTimeout(timer); }
  }

  async function send(row) {
    if (!q.leadClaim.run(iso(), row.id).changes) return null; // уже отправляется / отправлено
    const r = await post(row.body);
    if (r.ok) {
      const matched = Boolean(r.json && r.json.matched);
      q.leadDone.run(matched ? 'matched' : 'unmatched', null, iso(), row.id);
      log('info', `lead: Spot ${matched ? 'нашёл гостя — метка Ads: Lead' : 'гостя не нашёл'} (${row.channel}${row.source && row.source !== row.channel ? `/${row.source}` : ''})`, ctx(row.who));
      return matched ? 'matched' : 'unmatched';
    }
    const retryable = r.status == null || r.status >= 500 || r.status === 408 || r.status === 429;
    const err = String(r.error || `HTTP ${r.status}`).slice(0, 200);
    if (!retryable) {
      q.leadDone.run('rejected', err, iso(), row.id);
      log(r.status === 404 ? 'info' : 'warn', `lead: Spot ответил ${err} — без повторов${r.status === 404 ? ' (эндпоинт ещё не выкачен?)' : ''}`, ctx(row.who));
      return 'rejected';
    }
    const next = now() + RETRY_EVERY_MS;
    if (next - Date.parse(row.created_at) > RETRY_FOR_MS) {
      q.leadDone.run('failed', `${err}; retries exhausted (2 h)`, iso(), row.id);
      log('warn', `lead: не ушло за 2 ч — бросаем (${err})`, ctx(row.who));
      return 'failed';
    }
    q.leadRetry.run(err, iso(next), iso(), row.id);
    log('warn', `lead: ${err} — повтор в ${iso(next)}`, ctx(row.who));
    return 'retry';
  }

  let busy = false;
  async function processDue() {
    if (busy) return 0;
    busy = true;
    let n = 0;
    try {
      for (const r of q.leadStuck.all(iso(now() - 10 * MIN))) q.leadRetry.run('stuck in sending (restart?)', iso(), iso(), r.id); // повтор безопасен: метка идемпотентна
      if (mode() !== 'on') return 0; // выключили — очередь ждёт
      for (const r of q.leadDue.all(iso())) { await send(r); n++; }
    } finally { busy = false; }
    return n;
  }

  function counts() {
    const out = {};
    const bySource = {}; // реальный канал: ig | fb | tt | wa (до 0.8.3 source не было — считаем по channel)
    for (const r of q.leadCounts.all(iso(now() - 30 * 24 * 60 * MIN))) {
      out[r.channel] = out[r.channel] || {}; out[r.channel][r.status] = (out[r.channel][r.status] || 0) + r.n;
      const src = r.source || r.channel; bySource[src] = bySource[src] || {}; bySource[src][r.status] = (bySource[src][r.status] || 0) + r.n;
    }
    return { mode: mode(), configured: configured(), last30d: out, bySource };
  }

  return { report, processDue, counts, mode };
}

module.exports = { createLeadReporter, RETRY_EVERY_MS, RETRY_FOR_MS };
