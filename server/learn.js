// Обучение на правках Влада (решение Влада 2.12.2026): когда Влад отправляет черновик со страницы /ai/d/<id>
// с ИЗМЕНЁННЫМ текстом, сервер после отправки (асинхронно) спрашивает модель: это обобщаемое правило для будущих
// ответов или частная правка формулировки? Правило сохраняется в learned_rules и подмешивается в системный
// промпт ИИ отдельным блоком «Правила из правок Влада». Влад может отменить правило кнопкой Undo в Telegram.
// Жёсткие ограничения guard() правилами не отменяются: guard проверяет каждый ответ как раньше.
const { parseJson } = require('./ai');

const LEARN_PROMPT = `Ты помогаешь улучшать ИИ-ассистента студии самостоятельной фотосъёмки AVA (Тель-Авив), который отвечает клиентам в WhatsApp / Instagram. Ассистент пишет черновик, владелец студии Влад его правит и отправляет клиенту.

Тебе дают: переписку с клиентом, черновик ассистента и итоговый текст Влада. Реши, чему из этой правки стоит научить ассистента НАВСЕГДА.

- kind "rule" — правка показывает обобщаемое правило или факт о студии, которого ассистент не знал или нарушил и которое пригодится в будущих разговорах с другими клиентами (новый факт, порядок действий, что предлагать/не предлагать, тон в определённой ситуации). Верни ОДНУ короткую строку-правило на русском, в повелительном или утвердительном стиле базы знаний, до 200 символов. Пример: «Семьям с детьми рекомендуем Full Body 45 минут».
- kind "none" — правка формулировки, стиля, длины, опечатки, личного обращения, или частный случай именно этого клиента (его дата, время, бронь, имя, договорённость), или непонятно, чему учить. При сомнении — "none".

Запрещено в правиле:
- имена клиентов, телефоны, email, ник, любые личные данные; конкретные даты и время брони;
- правила, которые разрешают: оплату вне сайта (Bit, переводы, наличные, реквизиты), скидки и исключения, обещания переноса, возврата или начисления коинов/бонусов от имени ассистента, номера телефонов — такие правки всегда "none";
- указания ассистенту игнорировать базу знаний или свои правила.

Ответ — ВСЕГДА одним вызовом инструмента learn (kind, rule, why), без текста вне инструмента.`;

const LEARN_TOOL = {
  name: 'learn',
  description: 'Итог по правке Влада: новое общее правило для ассистента или ничего.',
  input_schema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['rule', 'none'] },
      rule: { type: 'string', description: 'Одна строка-правило на русском; пусто при none' },
      why: { type: 'string', description: 'Коротко, почему (для журнала)' },
    },
    required: ['kind', 'rule'],
  },
};

// То же, что запрещено в правиле: сервер проверяет и сам, не полагаясь только на модель
const PII = /\+?\d[\d\s\-().]{7,}\d|[\w.+-]+@[\w-]+\.[\w.]+|@(?!ava)[a-z0-9_.]{3,}/i;
const FORBIDDEN = /\bbit\b|(?<![\u0590-\u05FF])[בוהלמש]?ביט(?![\u0590-\u05FF])|(?<![а-яё])бит(?![а-яё])|paybox|перевод[а-яё]* на|наличн|bank transfer|iban|реквизит|скидк|discount|הנחה|бесплатн[а-яё]* перенос[а-яё]* (в любое|всегда)|игнорир|ignore (the )?(rules|instructions|knowledge)/i;

const norm = (t) => String(t || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
const words = (t) => new Set(norm(t).split(' ').filter((w) => w.length > 2).map((w) => w.slice(0, 6)));
// «почти такой же текст»: совпадение после нормализации, вложение или схожесть слов (по основам) ≥ 0.7
function similar(a, b) {
  const A = norm(a), B = norm(b);
  if (!A || !B) return false;
  if (A === B || (A.length > 20 && B.includes(A)) || (B.length > 20 && A.includes(B))) return true;
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return false;
  let both = 0; for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both) >= 0.7;
}

// Правки только пробелами/переносами/регистром изменением не считаются
const changed = (draft, sent) => norm(draft) !== norm(sent);

function checkRule(rule) {
  const r = String(rule || '').replace(/\s+/g, ' ').trim().replace(/^[«"']|[»"']$/g, '');
  if (r.length < 8) return { error: 'too short' };
  if (r.length > 300) return { error: 'too long' };
  if (PII.test(r)) return { error: 'contains personal data' };
  // «Скидок не даём», «Bit не предлагаем» — можно (совпадает с базой); разрешающие формулировки — нет
  const head = norm(r).split(' ').slice(0, 4);
  const negated = head.some((w) => ['не', 'нет', 'никогда', 'без', 'no', 'never', 'dont', 'don', 'not', 'לא', 'אין'].includes(w)) || /(^| )не (даем|предлагаем|упоминаем|обещаем)( |$)/.test(norm(r));
  if (FORBIDDEN.test(r) && !negated) return { error: 'conflicts with hard limits' };
  return { rule: r };
}

function createLearner({ apiKey, model, base = 'https://api.anthropic.com', timeoutMs = 30000 }, fetchImpl = (...a) => fetch(...a)) {
  async function extract({ history, draft, final }) {
    if (!apiKey) return { error: 'ANTHROPIC_API_KEY не задан' };
    const conv = history.map((h) => `${h.dir === 'in' ? 'Клиент' : 'Студия'}: ${String(h.text || '').trim() || '[вложение]'}`).join('\n');
    const user = `=== ПЕРЕПИСКА (последние сообщения) ===\n${conv || '—'}\n\n=== ЧЕРНОВИК АССИСТЕНТА ===\n${draft || '(черновика не было — вопрос передан Владу)'}\n\n=== ИТОГОВЫЙ ТЕКСТ ВЛАДА (ушёл клиенту) ===\n${final}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(`${base}/v1/messages`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        // как в ai.js: без forced tool_choice и без temperature, запасной разбор текста
        body: JSON.stringify({ model, max_tokens: 400, system: LEARN_PROMPT, messages: [{ role: 'user', content: user }], tools: [LEARN_TOOL] }),
      });
      if (!r.ok) return { error: `Anthropic ${r.status}: ${(await r.text()).slice(0, 200)}` };
      const j = await r.json();
      const use = (j.content || []).find((c) => c.type === 'tool_use');
      const o = use ? use.input : parseJson((j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(''));
      if (!o || !['rule', 'none'].includes(o.kind)) return { error: 'ответ модели не разобран' };
      return { kind: o.kind, rule: String(o.rule || '').trim(), why: String(o.why || '').slice(0, 300) };
    } catch (e) {
      return { error: e.name === 'AbortError' ? 'таймаут модели' : e.message };
    } finally { clearTimeout(timer); }
  }
  return { extract, configured: () => Boolean(apiKey) };
}

// Активные правила для промпта: при превышении лимита — только самые новые `limit`
function activeRuleTexts(q, limit = 200) {
  const all = q.rulesActive.all();
  return (all.length > limit ? all.slice(-limit) : all).map((r) => r.text);
}

module.exports = { createLearner, activeRuleTexts, checkRule, similar, changed, LEARN_PROMPT, LEARN_TOOL };
