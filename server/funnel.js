// 0.10.0 — аналитика воронок ManyChat: приветствие B1 (welcome), ответ на отметку/шер сторис (story), ответ на смену языка (lang).
// По каждому скрипту и версии текста: отправлено → нажали ссылку → ответили в директ → зарегистрировались с IG25 → получили коины →
// оплатили (₪). Цель — сравнивать версии текста и оставлять лучшие.
//
// Источники:
//   • отправки и версии — таблица funnel_sends (пишется в момент сообщения скрипта, клиенту ничего не меняет);
//   • клики — /go/<token> (FUNNEL_REDIRECT=on), таблица funnel_clicks; превью и роботы отдельно (bot=1);
//   • ответы — входящие messages (dir='in', не отметки сторис) в течение FUNNEL_REPLY_DAYS;
//   • регистрации и коины — CMS PromoRedemptions (код IG25: status awarded = коины начислены), только чтение;
//     связь с контактом ManyChat: (1) по email — mcemail:<key> или email из входящих сообщений → «exact»;
//     (2) по времени — регистрация ≤ FUNNEL_TIME_MATCH_MIN после клика, и в этом окне кликнул только этот контакт → «probable»;
//     остальное — только когортой (все регистрации IG25 за период);
//   • коины за сторис — mc_coins (kind story, ok);
//   • оплаты — Wix eCommerce Search Orders по email/contactId (PAID), после регистрации (или сообщения) ≤ FUNNEL_PAY_DAYS;
//     0.10.1: + терминал pay.anivea.com (Hyp) по email (PAY_SALES_URL + PAY_SALES_TOKEN, server/paySales.js), без двойного
//     счёта с Wix (mergeSales). Наличные в студии сюда не попадают.
const crypto = require('crypto');
const T = require('./time');
const { extractEmail, WELCOME_VERSIONS, STORY_VERSIONS, MINUTES_VERSIONS, COMBO_VERSIONS } = require('./mcCoins');
const { LANG_VERSIONS } = require('./langSwitch');
const { mergeSales } = require('./paySales');

const DAY = 24 * 3600e3;
const SCRIPTS = ['welcome', 'lang', 'story'];
const KNOWN = { welcome: Object.keys(WELCOME_VERSIONS), story: Object.keys(STORY_VERSIONS), lang: Object.keys(LANG_VERSIONS) };
// скрипты, где предложение — регистрация с IG25 (для story регистрация не цель — колонка n/a)
const OFFERS_IG25 = new Set(['welcome', 'lang']);
// превью ссылок и роботы: в клики не идут
const BOT_RE = /(bot|crawl|spider|preview|facebookexternalhit|facebot|whatsapp|telegram|slack|discord|skype|curl|wget|python|node-fetch|headless|okhttp|go-http)/i;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (a, b) => (b > 0 ? `${((100 * a) / b).toFixed(1)}%` : '—');
const money = (n) => `₪${Math.round(n).toLocaleString('en-US')}`;

// детерминированный выбор версии по весам: один контакт — всегда одна версия скрипта
function pickByWeights(weights, known, seed) {
  const list = Object.entries(weights || {}).filter(([v, w]) => known.includes(v) && Number(w) > 0).map(([v, w]) => [v, Number(w)]);
  if (!list.length) return 'v1';
  const total = list.reduce((s, [, w]) => s + w, 0);
  const h = parseInt(crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 8), 16) / 0x100000000;
  let x = h * total;
  for (const [v, w] of list) { if (x < w) return v; x -= w; }
  return list[list.length - 1][0];
}

function createFunnel({ cfg, q, now, log, wix = null, notifier = null, pay = null, links = null }) {
  const F = cfg.FUNNEL || { redirect: false, variants: {}, weekly: false, weeklyAt: '10:00', replyDays: 7, regDays: 14, payDays: 60, timeMatchMin: 60, wixCacheMin: 30, maxPeople: 200 };
  const iso = (t = now()) => new Date(t).toISOString();
  const code = () => ((cfg.MC && cfg.MC.coins && cfg.MC.coins.followPromo) || 'IG25');

  // ---------- версии ----------
  function pickVersion(script, key) {
    return pickByWeights((F.variants || {})[script], KNOWN[script] || ['v1'], `${script}:${key}`);
  }
  const lastVersion = (key, script) => (q.funnelLastVersion.get(key, script) || {}).version || null;

  // ---------- отправки ----------
  // status: sent (ушло / отдано ManyChat) | pending (черновик Владу; станет sent после «Send»)
  function record({ script, key, version = 'v1', lang = null, target = null, status = 'sent', draftId = null, meta = null }) {
    const redirect = Boolean(F.redirect && target);
    for (let i = 0; i < 5; i++) {
      const token = crypto.randomBytes(6).toString('base64url');
      try {
        const id = q.funnelAdd.run({ token, mc_key: key, script, version, lang, target, redirect: redirect ? 1 : 0, status, draft_id: draftId,
          meta: meta ? JSON.stringify(meta) : null, now: iso(), sent_at: status === 'sent' ? iso() : null }).lastInsertRowid;
        return { id, token, version, link: redirect ? `${cfg.PUBLIC_URL}/go/${token}` : target };
      } catch (e) { if (!/UNIQUE/.test(e.message)) throw e; }
    }
    throw new Error('funnel: не удалось выдать токен');
  }
  const setStatus = (id, status, draftId = null) => { if (id) q.funnelSetStatus.run({ id, status, draft_id: draftId, now: iso() }); };
  // черновик Влада закрыт: sent — отправлен (как есть или с правкой), skipped — «отвечу сам»
  function onDraftDone(draftId, status) {
    for (const r of q.funnelByDraft.all(draftId)) setStatus(r.id, status);
  }

  // ---------- клики ----------
  // → { target } или null (неизвестный токен). Все клики пишутся; первый «человеческий» — в журнал.
  function click(token, { ua = '', ip = '', method = 'GET' } = {}) {
    if (!/^[A-Za-z0-9_-]{6,16}$/.test(String(token || ''))) return null;
    const s = q.funnelByToken.get(token);
    if (!s || !s.target) return null;
    const bot = method === 'HEAD' || !ua || BOT_RE.test(ua) ? 1 : 0;
    const before = bot ? [] : q.funnelClicks.all(token).filter((c) => !c.bot);
    const ipHash = ip ? crypto.createHash('sha256').update(`${ip}|${cfg.ADMIN_KEY || ''}`).digest('hex').slice(0, 16) : null;
    q.funnelClickAdd.run(token, iso(), bot, String(ua).slice(0, 160), ipHash);
    if (!bot && !before.length) log('info', `воронка: клик ${s.script}.${s.version}`, { phone: s.mc_key });
    return { target: s.target, bot: Boolean(bot), first: !bot && !before.length };
  }

  // ---------- чтения Wix (кэш) ----------
  const cache = new Map();
  async function cached(k, fn) {
    const c = cache.get(k);
    if (c && now() - c.at < F.wixCacheMin * 60e3) return c.v;
    const v = await fn();
    cache.set(k, { at: now(), v });
    return v;
  }

  // ---------- отчёт ----------
  // days — период по дате отправки; endMs — конец периода (для сравнения с прошлой неделей)
  async function report({ days = 7, endMs = now() } = {}) {
    const until = iso(endMs);
    const since = iso(endMs - days * DAY);
    const sends = q.funnelSentBetween.all(since, until);
    const notes = [];
    let wixError = null;

    // регистрации IG25: с начала периода (минус окно), до сейчас
    let reds = null;
    if (wix && wix.promoRedemptions) {
      const from = iso(endMs - days * DAY - DAY);
      try { reds = await cached(`reds:${code()}:${from.slice(0, 13)}`, () => wix.promoRedemptions({ code: code(), sinceIso: from })); } catch (e) {
        wixError = `PromoRedemptions: ${String(e.message).slice(0, 160)}`;
        log('warn', `воронка: ${wixError}`);
      }
    } else wixError = 'Wix client not configured';

    // первые человеческие клики всех контактов (для «вероятной» связи по времени)
    const clicksAll = q.funnelClicksBetween.all(iso(endMs - days * DAY - DAY), iso(endMs + F.regDays * DAY));
    const firstClickByKey = new Map();
    for (const c of clicksAll) if (!firstClickByKey.has(c.mc_key)) firstClickByKey.set(c.mc_key, c.at);

    const emailsOf = (key) => {
      const set = new Set();
      const kv = (q.kvGet.get(`mcemail:${key}`) || {}).v;
      if (kv) set.add(String(kv).toLowerCase());
      for (const m of q.msgInAll.all(key)) { const e = extractEmail(m.text); if (e) set.add(e); }
      return [...set];
    };

    // оплаты (кэш по email/contactId, лимит поисков на отчёт): Wix eCommerce + терминал (0.10.1), без двойного счёта
    let lookups = 0; let truncated = false; let ordersError = null; let termError = null;
    const hasWix = Boolean(wix && wix.paidOrders);
    const hasPay = Boolean(pay && pay.configured && pay.configured());
    async function ordersFor(email, contactId, fromIso) {
      if ((!hasWix && !hasPay) || (!email && !contactId)) return null;
      const k = `ord:${email || contactId}`;
      if (!cache.has(k) || now() - cache.get(k).at >= F.wixCacheMin * 60e3) {
        if (lookups >= F.maxPeople) { truncated = true; return null; }
        lookups++;
      }
      let got;
      try {
        got = await cached(k, async () => {
          let w = []; let t = []; let wOk = !hasWix; let tOk = !hasPay || !email;
          if (hasWix) { try { w = await wix.paidOrders({ email, contactId }); wOk = true; } catch (e) { ordersError = `Orders: ${String(e.message).slice(0, 160)}`; } }
          if (hasPay && email) { try { t = await pay.salesFor(email); tOk = true; } catch (e) { termError = `Terminal: ${String(e.message).slice(0, 160)}`; } }
          if (!wOk && !tOk) throw new Error('no order source');
          return { merged: mergeSales(w, t), partial: !wOk || !tOk };
        });
      } catch (e) { return null; }
      // неполный результат (один источник упал) не кэшируем: повтор в следующем отчёте
      if (got.partial) cache.delete(k);
      const to = iso(Date.parse(fromIso) + F.payDays * DAY);
      return got.merged.filter((o) => o.date && o.date >= fromIso && o.date <= to);
    }
    const addPaid = (r, orders) => {
      for (const o of orders) {
        r.revenue += o.total;
        if (o.source === 'terminal') { r.revenueTerminal += o.total; if (o.dup) r.dups++; } else r.revenueWix += o.total;
        if (o.kind === 'booking') r.bookings++; if (o.kind === 'gift') r.gifts++;
      }
      if (orders.some((o) => o.source !== 'terminal')) r.paidWix++;
      if (orders.some((o) => o.source === 'terminal')) r.paidTerminal++;
    };

    // 0.12.0: приветствие m1 (бонусные минуты) — оплата = оплаченная личная ссылка терминала (статус по коду ссылки);
    // регистрация IG25 и поиск заказов по email для этих строк не считаются (другое предложение, без двойного счёта).
    const isMin = (s) => s.script === 'welcome' && MINUTES_VERSIONS.has(s.version);
    const metaOf = (s) => { try { return JSON.parse(s.meta || 'null') || {}; } catch { return {}; } };
    const minCodes = sends.filter(isMin).map((s) => metaOf(s).linkCode).filter(Boolean);
    let linkSt = {};
    if (minCodes.length) {
      if (links && links.configured && links.configured()) {
        try { linkSt = await cached(`links:${minCodes.length}:${minCodes[minCodes.length - 1]}`, () => links.status(minCodes)); } catch (e) {
          notes.push(`Terminal bonus-link status unavailable: ${String(e.message).slice(0, 160)} — bonus-minutes rows (m1) are incomplete.`);
        }
      } else notes.push('PAY_LINKS_SECRET not set — bonus-minutes rows (m1) show no opens/payments.');
    }

    const usedByTime = new Set();
    const matchedReds = new Set();
    const groups = new Map();
    const g = (s) => {
      const k = `${s.script}.${s.version}`;
      if (!groups.has(k)) groups.set(k, { script: s.script, version: s.version, minutes: isMin(s), opened: 0, tests: 0, sent: 0, clicked: 0, clicksTotal: 0, replied: 0, registered: 0, registeredProbable: 0, coins: 0, paid: 0, revenue: 0, bookings: 0, gifts: 0, redirect: 0, paidWix: 0, paidTerminal: 0, revenueWix: 0, revenueTerminal: 0, dups: 0 });
      return groups.get(k);
    };

    for (const s of sends) {
      const r = g(s);
      r.sent++;
      if (s.redirect) r.redirect++;
      const sentMs = Date.parse(s.sent_at);
      const clicks = q.funnelClicks.all(s.token).filter((c) => !c.bot);
      r.clicksTotal += clicks.length;
      if (clicks.length) r.clicked++;
      if (q.msgInAfter.all(s.mc_key, s.sent_at, iso(sentMs + F.replyDays * DAY)).length) r.replied++;

      if (isMin(s)) {
        const st = linkSt[metaOf(s).linkCode] || null;
        if (st && st.opened) r.opened++;
        if (st && st.claimed) {
          if (st.test) r.tests++;
          else { r.paid++; r.paidTerminal++; r.revenue += Number(st.amount) || 0; r.revenueTerminal += Number(st.amount) || 0; r.bookings++; }
        }
        if (!COMBO_VERSIONS.has(s.version)) continue;
        // m2: ниже считаем ещё и регистрацию с IG25 (поиск заказов по email пропускаем — оплата уже посчитана по ссылке)
      }
      const emails = emailsOf(s.mc_key);
      let reg = null; let how = null;
      if (OFFERS_IG25.has(s.script) && reds) {
        const lo = iso(sentMs - 5 * 60e3); const hi = iso(sentMs + F.regDays * DAY);
        reg = reds.find((x) => x.email && emails.includes(x.email) && x.createdDate >= lo && x.createdDate <= hi) || null;
        if (reg) how = 'exact';
        if (!reg && clicks.length) {
          const c0 = clicks[0].at;
          const cand = reds.filter((x) => !usedByTime.has(x.id) && !matchedReds.has(x.id) && x.createdDate >= c0 && Date.parse(x.createdDate) - Date.parse(c0) <= F.timeMatchMin * 60e3);
          for (const x of cand) {
            const lo2 = Date.parse(x.createdDate) - F.timeMatchMin * 60e3;
            const others = [...firstClickByKey.entries()].filter(([k, at]) => k !== s.mc_key && Date.parse(at) >= lo2 && at <= x.createdDate);
            if (!others.length) { reg = x; how = 'probable'; usedByTime.add(x.id); break; }
          }
        }
        if (reg) { matchedReds.add(reg.id); if (how === 'exact') r.registered++; else r.registeredProbable++; }
        if (reg && (reg.status === 'awarded' || reg.awardedDate)) r.coins++;
      }
      if (s.script === 'story') {
        const pend = ((cfg.MC && cfg.MC.coins && cfg.MC.coins.pendingDays) || 14) * DAY;
        if (q.coinsStoryOkBetween.all(s.mc_key, s.sent_at, iso(sentMs + pend)).length) r.coins++;
      }
      if (isMin(s)) continue;
      // оплата: email регистрации, иначе известный email контакта; contactId — из регистрации
      const email = (reg && reg.email) || emails[0] || null;
      const orders = await ordersFor(email, reg ? reg.contactId : null, (reg && reg.createdDate) || s.sent_at);
      if (orders && orders.length) { r.paid++; addPaid(r, orders); }
    }

    // когорта: все регистрации IG25 за период (код можно ввести и в кабинете — не только из Instagram)
    let cohort = null;
    if (reds) {
      const inPeriod = reds.filter((x) => x.createdDate >= since && x.createdDate <= until);
      cohort = { total: inPeriod.length, awarded: inPeriod.filter((x) => x.status === 'awarded' || x.awardedDate).length,
        matched: inPeriod.filter((x) => matchedReds.has(x.id)).length, paid: 0, revenue: 0,
        paidWix: 0, paidTerminal: 0, revenueWix: 0, revenueTerminal: 0, dups: 0, bookings: 0, gifts: 0 };
      for (const x of inPeriod) {
        const orders = await ordersFor(x.email, x.contactId, x.createdDate);
        if (orders && orders.length) { cohort.paid++; addPaid(cohort, orders); }
      }
    }
    if (ordersError) wixError = wixError ? `${wixError}; ${ordersError}` : ordersError;
    if (termError) notes.push(`Terminal (pay.anivea.com) data unavailable: ${termError} — terminal payments may be missing.`);
    if (truncated) notes.push(`Order lookups capped at ${F.maxPeople} per report (FUNNEL_MAX_PEOPLE) — paid/revenue may be undercounted.`);

    const order = (x) => SCRIPTS.indexOf(x.script) * 100 + Number(String(x.version).replace(/\D/g, '') || 0);
    const rows = [...groups.values()].sort((a, b) => order(a) - order(b));
    return { since, until, days, rows, cohort, wixError, notes, redirect: Boolean(F.redirect), code: code(), terminal: hasPay };
  }

  // ---------- выводы: 1–2 строки ----------
  function insights(cur, prev) {
    const out = [];
    // m1 (минуты) и v1 (регистрация) — разные цели: если в приветствии есть m-версия, сравниваем по оплатам
    const payBased = (script) => cur.rows.some((r) => r.script === script && r.minutes);
    const metric = (r) => (payBased(r.script) ? { n: r.paid, label: 'paid' } : OFFERS_IG25.has(r.script) ? { n: r.registered + r.registeredProbable, label: 'registered' } : { n: r.replied, label: 'replied' });
    // A/B: две и больше версии одного скрипта с достаточной выборкой
    for (const script of SCRIPTS) {
      const vs = cur.rows.filter((r) => r.script === script && r.sent >= 20);
      if (vs.length < 2) continue;
      const scored = vs.map((r) => ({ r, rate: metric(r).n / r.sent })).sort((a, b) => b.rate - a.rate);
      const [best, worst] = [scored[0], scored[scored.length - 1]];
      if (best.rate > worst.rate) out.push(`${script}: ${best.r.version} beats ${worst.r.version} — ${pct(metric(best.r).n, best.r.sent)} vs ${pct(metric(worst.r).n, worst.r.sent)} ${metric(best.r).label} (n=${best.r.sent}/${worst.r.sent}).`);
    }
    // неделя к неделе по каждому скрипту (все версии вместе)
    const sum = (rep, script) => rep.rows.filter((r) => r.script === script).reduce((a, r) => ({ sent: a.sent + r.sent, n: a.n + metric(r).n, label: metric(r).label, paid: a.paid + r.paid }), { sent: 0, n: 0, paid: 0, label: '' });
    const ww = [];
    for (const script of SCRIPTS) {
      const a = sum(cur, script); const b = prev ? sum(prev, script) : { sent: 0, n: 0 };
      if (!a.sent) continue;
      if (a.sent < 10) { ww.push({ w: 0, line: `${script}: only ${a.sent} sent this week — too little data.` }); continue; }
      const ra = a.n / a.sent; const rb = b.sent ? b.n / b.sent : null;
      const dir = rb == null ? '' : ra > rb ? ' — better than last week' : ra < rb ? ' — worse than last week' : ' — same as last week';
      ww.push({ w: a.sent, line: `${script}: ${a.n}/${a.sent} ${a.label} (${pct(a.n, a.sent)})${rb == null ? '' : ` vs ${pct(b.n, b.sent)} last week`}${dir}${a.paid ? `, ${a.paid} paid` : ''}.` });
    }
    ww.sort((x, y) => y.w - x.w);
    for (const x of ww) if (out.length < 2) out.push(x.line);
    if (!out.length) out.push('No funnel messages this week.');
    return out.slice(0, 2);
  }

  // ---------- еженедельная сводка (вс FUNNEL_WEEKLY_AT, Asia/Jerusalem) ----------
  function weeklyDue() {
    if (!F.weekly) return false;
    const p = T.parts(new Date(now()), cfg.TIMEZONE);
    if (p.dow !== 0 || p.min < T.hm(F.weeklyAt)) return false;
    return (q.kvGet.get('funnel_weekly_last') || {}).v !== p.ymd;
  }
  async function runWeekly() {
    const p = T.parts(new Date(now()), cfg.TIMEZONE);
    q.kvSet.run('funnel_weekly_last', p.ymd); // до отправки: одна сводка в неделю даже при сбое
    const cur = await report({ days: 7 });
    const prev = await report({ days: 7, endMs: now() - 7 * DAY });
    const html = weeklyText(cur, prev);
    if (notifier && notifier.send) {
      try { await notifier.send(html); } catch (e) { log('warn', `воронка: сводка не ушла в Telegram: ${e.message}`); }
    }
    log('info', 'воронка: еженедельная сводка');
    return { cur, prev, html };
  }
  function weeklyText(cur, prev) {
    const lines = cur.rows.map((r) => `<b>${esc(r.script)}.${esc(r.version)}</b>${r.minutes ? (COMBO_VERSIONS.has(r.version) ? ' (bonus minutes + IG25)' : ' (bonus minutes)') : ''}: sent ${r.sent} · clicked ${r.redirect ? r.clicked : '—'}${r.minutes ? ` · link opened ${r.opened}` : ''} · replied ${r.replied} · reg ${OFFERS_IG25.has(r.script) && (!r.minutes || COMBO_VERSIONS.has(r.version)) ? `${r.registered}${r.registeredProbable ? `+${r.registeredProbable}~` : ''}` : 'n/a'} · coins ${r.coins} · paid ${r.paid} · ${money(r.revenue)}${srcSplit(r, cur.terminal)}`);
    const c = cur.cohort ? `\n${esc(cur.code)} sign-ups (all sources, cohort): ${cur.cohort.total}, matched to Instagram contacts ${cur.cohort.matched}, paid ${cur.cohort.paid} · ${money(cur.cohort.revenue)}${srcSplit(cur.cohort, cur.terminal)}` : '';
    const ins = insights(cur, prev).map((x) => `→ ${esc(x)}`).join('\n');
    return `📊 <b>ManyChat funnels · last 7 days</b>\n${lines.join('\n') || 'No funnel messages.'}${c}${cur.wixError ? `\n⚠️ Wix: ${esc(cur.wixError)}` : ''}${(cur.notes || []).filter((n) => n.startsWith('Terminal')).map((n) => `\n⚠️ ${esc(n)}`).join('')}\n\n${ins}\n\n<a href="${esc(cfg.PUBLIC_URL)}/admin/funnel">Full report</a> (admin key)`;
  }

  return { pickVersion, lastVersion, record, setStatus, onDraftDone, click, report, insights, weeklyDue, runWeekly, weeklyText, redirectOn: () => Boolean(F.redirect) };
}

// ---------- разбивка оплат по источнику (0.10.1) ----------
function paidSplit(r, terminal) {
  if (!terminal || !r.paid) return '';
  return `<br><small>wix ${r.paidWix || 0} · terminal ${r.paidTerminal || 0}</small>`;
}
function revSplit(r, terminal) {
  if (!terminal || !r.revenue) return '';
  return `<br><small>wix ${money(r.revenueWix || 0)} · terminal ${money(r.revenueTerminal || 0)}${r.dups ? ` · ${r.dups} in both` : ''}</small>`;
}
function srcSplit(r, terminal) {
  if (!terminal || !r.revenue) return '';
  return ` (wix ${money(r.revenueWix || 0)} · terminal ${money(r.revenueTerminal || 0)})`;
}

// ---------- страница /admin/funnel (интерфейс на английском) ----------
function renderFunnel(rep, { key = '', days = 7 } = {}) {
  const k = encodeURIComponent(key);
  const head = ['Script', 'Version', 'Sent', 'Clicked', 'Replied', 'Registered', 'Coins', 'Paid', 'Revenue', 'Click/Sent', 'Reply/Sent', 'Reg/Sent', 'Reg/Click', 'Paid/Reg', 'Paid/Sent'];
  const rows = rep.rows.map((r) => {
    const ig = OFFERS_IG25.has(r.script) && (!r.minutes || COMBO_VERSIONS.has(r.version));
    const reg = r.registered + r.registeredProbable;
    const clicked = r.redirect ? `${r.clicked}${r.clicksTotal > r.clicked ? ` <small>(${r.clicksTotal} clicks)</small>` : ''}` : '<small>off</small>';
    const cells = [esc(r.script), `${esc(r.version)}${r.minutes ? `<br><small>bonus minutes · link opened ${r.opened}${r.tests ? ` · ${r.tests} test` : ''}</small>` : ''}`, r.sent, clicked, r.replied,
      ig ? `${r.registered}${r.registeredProbable ? ` <small>+${r.registeredProbable} probable</small>` : ''}` : '<small>n/a</small>',
      r.coins, `${r.paid}${paidSplit(r, rep.terminal)}`, `${money(r.revenue)}${revSplit(r, rep.terminal)}${r.bookings || r.gifts ? `<br><small>${r.bookings} booking · ${r.gifts} gift</small>` : ''}`,
      r.redirect ? pct(r.clicked, r.sent) : '—', pct(r.replied, r.sent), ig ? pct(reg, r.sent) : '—', ig && r.redirect ? pct(reg, r.clicked) : '—',
      ig ? pct(r.paid, reg) : '—', pct(r.paid, r.sent)];
    return `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`;
  }).join('');
  const c = rep.cohort;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>AVA · funnels</title>
<style>body{font:14px/1.4 -apple-system,system-ui,sans-serif;margin:16px;color:#111;background:#f6f5f2}h1{font-size:18px}h2{font-size:15px;margin-top:22px}
table{border-collapse:collapse;width:100%;background:#fff}td,th{border-bottom:1px solid #eee;padding:5px 7px;text-align:left;vertical-align:top;font-size:12px}
small{color:#666}.warn{background:#fff7d6;padding:8px 10px;border-radius:8px}a.p{margin-right:10px}</style></head><body>
<p><b>self / AVA / photography</b> · ManyChat funnels</p>
<h1>Funnels by script and version · last ${Number(days)} days</h1>
<p><a class="p" href="/admin/funnel?k=${k}&days=7">7 days</a><a class="p" href="/admin/funnel?k=${k}&days=30">30 days</a><a class="p" href="/admin/funnel?k=${k}&days=90">90 days</a> · <a href="/admin?k=${k}">admin</a></p>
<p><small>Period by send date: ${esc(rep.since.slice(0, 16).replace('T', ' '))} – ${esc(rep.until.slice(0, 16).replace('T', ' '))} UTC · Click tracking (FUNNEL_REDIRECT): <b>${rep.redirect ? 'on' : 'off'}</b></small></p>
${rep.wixError ? `<p class="warn">Wix data unavailable: ${esc(rep.wixError)} — registered / coins / paid are incomplete.</p>` : ''}
${rep.notes.map((n) => `<p class="warn">${esc(n)}</p>`).join('')}
<table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${rows || `<tr><td colspan="${head.length}">No funnel messages in this period.</td></tr>`}</table>
<h2>${esc(rep.code)} sign-ups — cohort (all sources)</h2>
${c ? `<table><tr><th>Sign-ups with ${esc(rep.code)}</th><th>Coins awarded</th><th>Matched to an Instagram contact</th><th>Paid</th><th>Revenue</th></tr>
<tr><td>${c.total}</td><td>${c.awarded}</td><td>${c.matched} (${pct(c.matched, c.total)})</td><td>${c.paid}${paidSplit(c, rep.terminal)}</td><td>${money(c.revenue)}${revSplit(c, rep.terminal)}</td></tr></table>` : '<p>—</p>'}
<h2>How to read</h2>
<ul><li><b>Sent</b> — welcome: text handed to ManyChat on follow; story: story mention/share answered; lang: language-switch reply sent (draft counts only after you press Send).</li>
<li><b>Clicked</b> — unique contacts who opened the tracked link /go/… (only when FUNNEL_REDIRECT=on). Link previews and bots are not counted.</li>
<li><b>Replied</b> — the contact wrote in Direct within FUNNEL_REPLY_DAYS (default 7) after the message.</li>
<li><b>Registered</b> — ${esc(rep.code)} record in PromoRedemptions linked to the contact: <i>exact</i> by email (email the contact wrote in Direct); <i>probable</i> — sign-up within FUNNEL_TIME_MATCH_MIN after this contact's click while nobody else clicked. Unlinked sign-ups are only in the cohort table (cohort-level, not per person).</li>
<li><b>Coins</b> — ${esc(rep.code)} record has status awarded (welcome/lang); story — story coins awarded by the bot.</li>
<li><b>Paid / Revenue</b> — paid purchases of that email within FUNNEL_PAY_DAYS after sign-up: Wix eCommerce orders (online bookings, Wix gift cards)${rep.terminal ? ' and terminal pay.anivea.com sales (studio QR / payment links, /gift cards, subscriber bonuses, custom amounts)' : '; terminal pay.anivea.com is <b>off</b> (PAY_SALES_URL / PAY_SALES_TOKEN not set)'}. Split: <i>wix</i> / <i>terminal</i>. A purchase found in both (same amount ±₪1 within 10 min, or a Wix booking paid at the terminal as a session within 14 days) is counted once, as terminal — shown as “in both”. Cash in the studio is not included.</li>
<li><b>welcome.m2 (bonus minutes + IG25)</b> — the same personal link plus a sign-up link with IG25 (25 coins can pay part of the bonus session); Registered is counted like v1, Paid/Revenue by the link.</li>
<li><b>welcome.m1 (bonus minutes)</b> — instead of IG25 the follower gets a personal pay.anivea.com/s/… link (pay for 15/30/45 min, shoot 20/40/60). <i>Link opened</i> and <i>Paid / Revenue</i> come from the terminal by that link; test payments (₪1–5) are excluded. When m1 runs next to v1, the A/B line compares <b>paid / sent</b>.</li>
<li>A person can appear in two scripts (welcome and then lang) — rows are not additive across scripts.</li></ul>
</body></html>`;
}

module.exports = { createFunnel, renderFunnel, pickByWeights, KNOWN, SCRIPTS, BOT_RE };
