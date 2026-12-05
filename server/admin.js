// Простая админка /admin?k=<WA_ADMIN_KEY>: режим, счётчики за 7 дней, последние 200 событий и отправок, стоп-лист, входящие.
const { mask } = require('./phone');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const tz = (t, zone) => (t ? new Date(t).toLocaleString('ru-RU', { timeZone: zone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');

function renderAdmin({ stats, events, sends, inbox, key, cfg }) {
  const modeColor = { live: '#0a7a2f', test: '#b26a00', dry: '#555', off: '#a00' }[stats.mode] || '#555';
  const rows = (arr, cols) => arr.map((r) => `<tr>${cols.map((c) => `<td>${c(r)}</td>`).join('')}</tr>`).join('');
  const counts = stats.counts.map((c) => `<tr><td>${esc(c.kind)}</td><td>${esc(c.status)}</td><td>${esc(c.delivery || '')}</td><td>${c.n}</td></tr>`).join('');
  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AVA · WhatsApp</title>
<style>body{font:14px/1.4 -apple-system,system-ui,sans-serif;margin:16px;color:#111;background:#f6f5f2}
h1{font-size:18px}h2{font-size:15px;margin-top:24px}table{border-collapse:collapse;width:100%;background:#fff}
td,th{border-bottom:1px solid #eee;padding:4px 6px;text-align:left;vertical-align:top;font-size:12px}
.badge{display:inline-block;padding:2px 8px;border-radius:10px;color:#fff;background:${modeColor}}
.warn{color:#b26a00}.error{color:#a00}form{display:inline}</style></head><body>
<h1>AVA · WhatsApp <span class="badge">${esc(stats.mode)}</span></h1>
<p>Провайдер: ${esc(stats.provider)} ${stats.providerConfigured ? '✓ ключи заданы' : '<b class="error">ключи не заданы</b>'} ·
Виды: ${esc(stats.kinds.join(', ') || '— (все выключены)')} · ИИ: ${esc(stats.ai)} · ManyChat (Instagram/Messenger): ${esc(stats.mcAi || 'off')}${stats.mcConfigured ? '' : ' (без токена)'} · Правила из правок: ${esc(stats.learn || 'on')}, активных ${Number(stats.learnedRules || 0)} (<a href="/ai/rules?k=${esc(encodeURIComponent(key))}">список</a>)
·
Allowlist: ${esc(stats.allowlist.join(', ') || '—')} · Сверка: ${esc(stats.lastReconcile || 'ещё не было')}
${stats.stuck ? `<br><b class="error">Зависли в отправке: ${stats.stuck} — проверить вручную, сервер их не повторяет</b>` : ''}</p>
<h2>За 7 дней</h2><table><tr><th>вид</th><th>статус</th><th>доставка</th><th>шт.</th></tr>${counts || '<tr><td colspan=4>пусто</td></tr>'}</table>
<h2>Последние отправки</h2><table><tr><th>создано</th><th>вид</th><th>ref</th><th>номер</th><th>яз.</th><th>когда</th><th>статус</th><th>доставка</th><th>ошибка</th></tr>
${rows(sends, [(r) => tz(r.created_at, cfg.TIMEZONE), (r) => esc(r.kind), (r) => esc(String(r.ref).slice(0, 24)), (r) => esc(mask(r.phone)), (r) => esc(r.lang), (r) => tz(r.send_at, cfg.TIMEZONE), (r) => esc(r.status), (r) => esc(r.delivery || ''), (r) => esc(String(r.error || '').slice(0, 120))])}</table>
<h2>Стоп-лист и номера не в WhatsApp</h2>
<table><tr><th>номер</th><th>причина</th><th>когда</th></tr>
${rows(stats.stoplist, [(r) => esc(r.phone), (r) => 'стоп: ' + esc(r.reason), (r) => tz(r.at, cfg.TIMEZONE)])}
${rows(stats.bad, [(r) => esc(r.phone), (r) => 'не в WhatsApp ' + esc(r.code), (r) => tz(r.at, cfg.TIMEZONE)])}</table>
<p><a href="/admin/funnel?k=${esc(encodeURIComponent(key))}">ManyChat funnels (by script and version) →</a></p>
<p><form method="post" action="/admin/unstop?k=${esc(encodeURIComponent(key))}"><input name="phone" placeholder="номер целиком"> <button>Снять стоп / пометку</button></form></p>
<p><form method="post" action="/admin/mc-reset?k=${esc(encodeURIComponent(key))}"><input name="mc" placeholder="ManyChat contact id"> <button>Reset ManyChat test contact</button></form></p>
<h2>Входящие (inbox)</h2><table><tr><th>когда</th><th>номер</th><th>текст</th><th>статус</th><th>заметка</th></tr>
${rows(inbox, [(r) => tz(r.at, cfg.TIMEZONE), (r) => esc(String(r.phone).startsWith('mc:') ? r.phone : mask(r.phone)), (r) => esc(String(r.text || '').slice(0, 140)), (r) => esc(r.status), (r) => esc(r.note || '')])}</table>
<h2>Журнал (200)</h2><table><tr><th>когда</th><th></th><th>вид</th><th>ref</th><th>номер</th><th>что</th></tr>
${rows(events, [(r) => tz(r.at, cfg.TIMEZONE), (r) => `<span class="${esc(r.level)}">${esc(r.level)}</span>`, (r) => esc(r.kind || ''), (r) => esc(String(r.ref || '').slice(0, 24)), (r) => esc(r.phone || ''), (r) => esc(r.msg) + (r.data ? `<br><small>${esc(String(r.data).slice(0, 400))}</small>` : '')])}</table>
</body></html>`;
}

module.exports = { renderAdmin };
