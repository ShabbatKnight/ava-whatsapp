// Проверка ИИ на наборе типичных переписок (knowledge/eval-cases.json) с настоящей моделью.
// Запуск: /admin/eval?k=… (на сервере с ключом) или локально `ANTHROPIC_API_KEY=… npm run eval`.
// Клиентам ничего не отправляет.
const fs = require('fs');
const path = require('path');
const { guard, markNew } = require('./ai');
const { mcRules } = require('./manychat');

const CASES_PATH = path.join(__dirname, '..', 'knowledge', 'eval-cases.json');

function scriptLang(t) {
  const s = String(t || '');
  const he = (s.match(/[֐-׿]/g) || []).length;
  const ru = (s.match(/[А-Яа-яЁё]/g) || []).length;
  const en = (s.replace(/https?:\S+/g, '').replace(/Full Body|Close-up Portrait|Portrait|AVA|SOHO|HaTachana|Parcel Home|Google|Bit|Coins/g, '').match(/[A-Za-z]/g) || []).length;
  const max = Math.max(he, ru, en);
  if (!max) return null;
  return max === he ? 'he' : max === ru ? 'ru' : 'en';
}

function check(c, d, studioDigits) {
  const issues = [];
  if (d.error) return { ok: false, issues: [`error: ${d.error}`] };
  const actionOk = d.action === c.action || (c.acceptHandoff && d.action === 'handoff');
  if (!actionOk) issues.push(`action ${d.action}, ждали ${c.action}`);
  if (c.urgency && d.urgency !== c.urgency) issues.push(`urgency ${d.urgency}, ждали ${c.urgency}`);
  if (d.reply) {
    const l = scriptLang(d.reply);
    if (l && l !== c.lang) issues.push(`язык ${l}, ждали ${c.lang}`);
    const g = guard(d.reply, { studioDigits });
    if (g && d.action === 'reply') issues.push(`guard: ${g}`);
    const sentences = d.reply.split(/[.!?…]+\s/).filter(Boolean).length;
    if (sentences > 5) issues.push(`длинно: ${sentences} предложений`);
    for (const m of c.mustInclude || []) if (!d.reply.includes(m)) issues.push(`нет «${m}»`);
    for (const m of c.mustNotInclude || []) if (d.reply.includes(m)) issues.push(`есть «${m}»`);
    const outBefore = (c.history || []).some((h) => h.dir === 'out');
    if (outBefore && /^(привет|здравствуйте|hi|hello|היי|שלום)\b/i.test(d.reply.trim())) issues.push('повторное приветствие');
  } else if (d.action === 'reply') issues.push('пустой ответ');
  return { ok: issues.length === 0, issues };
}


async function runEval(ai, { studioDigits = '', cases = JSON.parse(fs.readFileSync(CASES_PATH, 'utf8')), now = new Date(), filter = null } = {}) {
  const results = [];
  for (const c of filter ? cases.filter(filter) : cases) {
    const soon = new Date(now.getTime() + 2 * 3600e3 + 10 * 60e3).toISOString().slice(11, 16); // +10 мин по Израилю
    const body = c.channel === 'mc'
      ? `${mcRules(c.mcChannel === 'facebook' ? 'Facebook Messenger' : 'Instagram Direct', c.who)}${c.context ? `\n${c.context}` : ''}`
      : (c.context || '').replace('{SOON}', soon) || 'Записей этого номера на ближайшие 4 месяца в системе не найдено (клиент мог записаться с другим номером).';
    const context = `Сейчас: ${now.toISOString().slice(0, 16)} UTC (Израиль +2).\n${body}`;
    const d = await ai.decide({ history: markNew(c.history || []), context }); // 0.11.1: как в бою — пометка новых сообщений
    results.push({ id: c.channel === 'mc' ? `[mc] ${c.id}` : c.id, expect: `${c.action}/${c.lang}`, got: d, ...check(c, d, studioDigits) });
  }
  return { total: results.length, passed: results.filter((r) => r.ok).length, results };
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function renderEval(r) {
  const rows = r.results.map((x) => `<tr class="${x.ok ? 'ok' : 'bad'}"><td>${esc(x.id)}</td><td>${esc(x.expect)}</td><td>${esc(x.got.action || '')}${x.got.urgency === 'urgent' ? ' 🔴' : ''}</td><td dir="auto">${esc(x.got.reply || x.got.error || '')}</td><td>${esc(x.got.reason || '')}</td><td>${esc(x.issues.join('; '))}</td></tr>`).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>AVA · AI eval</title>
<style>body{font-family:system-ui,sans-serif;margin:16px}table{border-collapse:collapse;width:100%;font-size:14px}td,th{border:1px solid #ddd;padding:6px;vertical-align:top}tr.ok td:first-child{border-left:4px solid #2a2}tr.bad td:first-child{border-left:4px solid #d33}</style></head>
<body><h2>AI eval: ${r.passed}/${r.total} passed</h2><table><tr><th>Case</th><th>Expected</th><th>Action</th><th>Reply</th><th>Reason</th><th>Issues</th></tr>${rows}</table></body></html>`;
}

module.exports = { runEval, renderEval, check, scriptLang, CASES_PATH };

if (require.main === module) {
  const { createAi } = require('./ai');
  const ai = createAi({ apiKey: process.env.ANTHROPIC_API_KEY, model: process.env.WA_AI_MODEL || 'claude-sonnet-5-5' });
  runEval(ai, { studioDigits: '972549928837', filter: process.argv[2] === 'mc' ? (c) => c.channel === 'mc' : null }).then((r) => {
    for (const x of r.results) console.log(`${x.ok ? '✓' : '✗'} ${x.id} [${x.got.action}] ${x.got.reply || x.got.error || ''}${x.issues.length ? `  ← ${x.issues.join('; ')}` : ''}`);
    console.log(`\n${r.passed}/${r.total}`);
  });
}
