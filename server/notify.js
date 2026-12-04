// Уведомления Владу в Telegram (бот задач Влада). Только отправка сообщений — вебхук бота не трогаем,
// поэтому кнопки — ссылки (url), а не callback: «Открыть черновик» ведёт на страницу сервиса /ai/d/<id>.
// Переменные: TG_BOT_TOKEN (секрет, вставляет Влад), TG_CHAT_ID (личка Влада).

const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function createNotifier({ token, chatId, base = 'https://api.telegram.org' }, fetchImpl = (...a) => fetch(...a), log = console.log) {
  const configured = () => Boolean(token && chatId);

  async function send(html, buttons = []) {
    if (!configured()) { log(`[wa] Telegram not configured: ${html.replace(/<[^>]+>/g, '').slice(0, 120)}`); return { ok: false, skipped: true }; }
    const body = { chat_id: chatId, text: html.slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true };
    if (buttons.length) body.reply_markup = { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, url: b.url }))) };
    const r = await fetchImpl(`${base}/bot${token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`Telegram ${r.status}: ${(await r.text()).slice(0, 160)}`);
    return { ok: true };
  }

  const head = ({ phone, name }) => `${name ? `<b>${esc(name)}</b> · ` : ''}<code>${esc(phone)}</code>`;
  const quote = (texts) => texts.map((t) => `«${esc(String(t).slice(0, 500))}»`).join('\n');
  // chatUrl — ссылка на чат в нужном канале (WhatsApp / Instagram / ManyChat Live Chat); по умолчанию wa.me
  const chatBtn = (phone, chatUrl) => ({ text: '💬 Open chat', url: chatUrl || `https://wa.me/${String(phone).replace(/\D/g, '')}` });

  // Черновик (WA_AI=draft) или ответ, задержанный проверкой: Влад открывает страницу, правит и отправляет
  async function draft({ phone, name, texts, reply, link, note, channel = 'WhatsApp', chatUrl }) {
    const html = `📝 <b>${esc(channel)} draft reply</b>${note ? ` — ${esc(note)}` : ''}\n${head({ phone, name })}\n\nClient:\n${quote(texts)}\n\nBot suggests:\n<i>${esc(reply)}</i>`;
    return send(html, [[{ text: '✅ Review & send', url: link }], [chatBtn(phone, chatUrl)]]);
  }

  // Передача Владу: срочно — 🔴
  async function handoff({ phone, name, texts, reason, urgency, ack, link, channel = 'WhatsApp', chatUrl }) {
    const html = `${urgency === 'urgent' ? '🔴 <b>URGENT</b>' : '🟡 <b>Needs you</b>'}${channel !== 'WhatsApp' ? ` · ${esc(channel)}` : ''} — ${esc(reason || 'question outside the knowledge base')}\n${head({ phone, name })}\n\nClient:\n${quote(texts)}${ack ? `\n\nSent to client: <i>${esc(ack)}</i>` : ''}`;
    const rows = [[chatBtn(phone, chatUrl)]];
    if (link) rows.unshift([{ text: '📝 Reply via bot', url: link }]);
    return send(html, rows);
  }

  // Новое правило из правки Влада: Undo — отменить правило, All rules — список активных правил
  async function learned({ rule, undoUrl, allUrl, warn }) {
    const html = `🧠 New rule learned from your edit: "${esc(rule)}"${warn ? `\n\n⚠️ ${esc(warn)}` : ''}`;
    return send(html, [[{ text: '↩️ Undo', url: undoUrl }, { text: '📋 All rules', url: allUrl }]]);
  }

  // 0.9.0: клиент просит перенос < 24 ч и выбрал слот → Влад подтверждает на странице /rs/<id> (там кнопки Confirm / Decline)
  async function reschedule({ phone, channel = 'WhatsApp', chatUrl, oldWhen, newWhen, hoursLeft, link }) {
    const html = `🔁 <b>Reschedule request</b> · ${esc(channel)} — less than 24 h before the session (${esc(hoursLeft)} h left)\n<code>${esc(phone)}</code>\n\nNow: ${esc(oldWhen)}\nClient picked: <b>${esc(newWhen)}</b> (free in Wix right now)\n\nNothing is changed until you confirm. The client was told the request is with the team.`;
    return send(html, [[{ text: '✅ Review & confirm move', url: link }], [chatBtn(phone, chatUrl)]]);
  }

  async function alert(text) { return send(`⚠️ <b>ava-whatsapp</b>: ${esc(text)}`); }

  return { draft, handoff, learned, reschedule, alert, configured, send };
}

module.exports = { createNotifier, esc };
