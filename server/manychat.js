// ManyChat: второй канал ИИ-ответов — Instagram Direct, Facebook Messenger (и TikTok — вход с 0.8.3).
// Вход: правило Default Reply в ManyChat → действие External Request POST /mc/inbound (заголовок X-AVA-Key = MC_SECRET).
// Выход: ManyChat API POST /fb/sending/sendContent (Bearer MC_API_TOKEN), формат Dynamic Block v2.
// Контакт хранится под ключом mc:<subscriber_id> — с телефонами WhatsApp не смешивается.
// Эха ответов человека ManyChat наружу не отдаёт (ни из Live Chat, ни из приложения Instagram) — см. README «ManyChat».

const KEY_PREFIX = 'mc:';
const isMcKey = (k) => String(k || '').startsWith(KEY_PREFIX);
const mcKey = (id) => `${KEY_PREFIX}${id}`;
const mcId = (k) => String(k || '').slice(KEY_PREFIX.length);

// ManyChat подставляет пустую строку или саму переменную ({{ig_username}}), если поля нет — чистим
function clean(v, max = 200) {
  const s = v == null ? '' : String(v).trim();
  if (!s || /^\{\{.*\}\}$/.test(s) || s === 'null' || s === 'undefined') return '';
  return s.slice(0, max);
}

// Канал ManyChat (0.8.3: один контакт на человека, каналы разные). В теле External Request поле channel пишется руками
// в каждой автоматизации: instagram|ig (или нет поля) → instagram; facebook|fb|messenger → facebook; tiktok|tt → tiktok.
const CH_SHORT = { instagram: 'ig', facebook: 'fb', tiktok: 'tt' };
const CH_LONG = { ig: 'instagram', fb: 'facebook', tt: 'tiktok' };
function normChannel(v) {
  const ch = clean(v, 20).toLowerCase();
  if (ch.startsWith('fb') || ch.startsWith('facebook') || ch === 'messenger') return 'facebook';
  if (ch === 'tt' || ch.startsWith('tiktok')) return 'tiktok';
  return 'instagram';
}
// короткий код канала: 'ig' | 'fb' | 'tt' (пусто / неизвестно → 'ig')
const shortChannel = (v) => (['ig', 'fb', 'tt'].includes(String(v || '').toLowerCase()) ? String(v).toLowerCase() : CH_SHORT[normChannel(v)]);

/**
 * Содержимое sendContent (Dynamic Block v2) по каналу ManyChat.
 *  • instagram — content.type = "instagram" (manychat.github.io/dynamic_block_docs/channels: "instagram", "whatsapp", "telegram");
 *  • facebook (Messenger) — поле type НЕ ставится: формат Facebook по умолчанию («Response Reference for Facebook Automation»);
 *    без message_tag — только внутри 24 ч после сообщения человека (иначе код 3011);
 *  • tiktok — в документации ManyChat Dynamic Block / sendContent TikTok НЕ описан (на 3.12.2026). Ставим "tiktok" по аналогии;
 *    НЕ ПРОВЕРЕНО — перед включением отправки в TikTok проверить тестовым вызовом. Окно TikTok — 48 ч, до 10 сообщений подряд.
 * messages — массив сообщений v2 ([{type:'text', text, buttons?}]).
 */
function contentFor(channel, messages) {
  const ch = CH_LONG[channel] || normChannel(channel);
  const content = { messages, actions: [], quick_replies: [] };
  if (ch === 'instagram') content.type = 'instagram';
  else if (ch === 'tiktok') content.type = 'tiktok'; // не проверено (см. выше)
  return content;
}
const sendPayload = (subscriberId, channel, messages) => ({ subscriber_id: subscriberId, data: { version: 'v2', content: contentFor(channel, messages) } });

/**
 * Тело External Request → входящее сообщение. null — если тело не годится.
 * Ждём: {subscriber_id, channel: instagram|facebook|tiktok (ig|fb|tt), text, first_name, last_name, ig_username, language, last_input_text,
 *        live_chat_url?, bot_off?}
 */
function parseInbound(body) {
  if (!body || typeof body !== 'object') return null;
  const id = clean(body.subscriber_id ?? body.contact_id ?? body.user_id ?? body.id, 30);
  if (!/^\d{1,20}$/.test(id)) return null; // как validMc в mcSpot.js
  const channel = normChannel(body.channel);
  const text = clean(body.text, 2000) || clean(body.last_input_text, 2000);
  const off = clean(body.bot_off, 10).toLowerCase();
  const chat = clean(body.live_chat_url, 300);
  return {
    id,
    key: mcKey(id),
    channel,
    ch: CH_SHORT[channel], // 'ig' | 'fb' | 'tt' — канал для воронки Spot и лидов
    text,
    firstName: clean(body.first_name, 60),
    lastName: clean(body.last_name, 60),
    igUsername: clean(body.ig_username, 60).replace(/^@/, ''),
    language: clean(body.language, 20),
    liveChatUrl: /^https:\/\/[\w.-]*manychat\.com\//.test(chat) ? chat : '',
    botOff: ['1', 'true', 'yes', 'on', 'да'].includes(off),
  };
}

// подпись кнопки ≤ 20 символов (по графемам: эмодзи — один символ)
function cap20(s) {
  const g = [...new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(String(s))].map((x) => x.segment);
  return g.length <= 20 ? String(s) : g.slice(0, 20).join('').trim();
}

const CHANNEL_LABEL = { instagram: 'Instagram', facebook: 'Messenger', tiktok: 'TikTok' };

// Правила канала для модели — идут в «Данные из системы» (некэшируемая часть промпта). Общие для сервиса и /admin/eval.
function mcRules(label, who) {
  return [
    `Канал: ${label} (НЕ WhatsApp). Клиент: ${who || 'данных профиля нет'}.`,
    'Правила канала: это личные сообщения в соцсети. Ссылки на запись, оплату и подарочную карту из базы знаний давать можно и нужно.',
    'Каждая ссылка уйдёт клиенту кнопкой, а из текста исчезнет (правило студии: длинных ссылок в Direct нет). Поэтому ставь ссылку в конце, отдельной строкой, и пиши «по кнопке ниже», а не «по ссылке»/«здесь:».',
    'Не ссылайся на сообщения или шаблоны WhatsApp в этом чате («мы прислали вам в WhatsApp», «ответьте на шаблон») — клиент их здесь не видит; что подтверждение записи придёт на почту и в WhatsApp — можно сказать как факт.',
    'Записи клиента по этому каналу не видны (нет телефона): про его запись, время, оплату, перенос ничего не утверждай. Вопрос о своей записи, переносе, оплате, возврате — handoff.',
    'Сотрудничество, реклама, блогеры, коллаборации, B2B — handoff.',
  ].join('\n');
}

function createManychat({ apiToken, base = 'https://api.manychat.com', timeoutMs = 15000 }, fetchImpl = (...a) => fetch(...a)) {
  const configured = () => Boolean(apiToken);

  async function call(path, body) {
    if (!apiToken) throw new Error('MC_API_TOKEN не задан');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(`${base}${path}`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      });
      let j = null;
      try { j = await r.json(); } catch { /* не JSON */ }
      if (!r.ok || !j || j.status !== 'success') {
        const e = new Error(`ManyChat ${r.status}${j && j.code ? ` code ${j.code}` : ''}: ${String((j && (j.message || JSON.stringify(j.details || ''))) || '').slice(0, 200)}`);
        e.code = j && j.code;
        // 3011 — прошло больше 24 ч с последнего сообщения клиента (без message tag нельзя); 304x — канал не принимает такой контент
        e.windowClosed = e.code === 3011 || e.code === 3031;
        throw e;
      }
      return j;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('ManyChat: таймаут');
      throw e;
    } finally { clearTimeout(timer); }
  }

  const subId = (id) => (Number.isSafeInteger(Number(id)) ? Number(id) : String(id));

  // Текст в Instagram Direct / Messenger. message_tag не ставим: бот отвечает только внутри 24-часового окна
  // (тег HUMAN_AGENT по правилам Meta — только для ответов живого человека).
  async function sendText(id, channel, text) {
    return call('/fb/sending/sendContent', sendPayload(subId(id), channel, [{ type: 'text', text: String(text).slice(0, 1000) }]));
  }

  // Текст + до 3 URL-кнопок (воронка Spot). Dynamic Block v2: у сообщения type text поле buttons [{type:'url', caption, url}]
  // (manychat.github.io/dynamic_block_docs — для Instagram допустимы url/flow/node с текстом). Ограничения Meta (Button Template):
  // 1–3 кнопки, текст ≤ 640 знаков; подпись кнопки — ≤ 20 (спецификация AVA).
  async function sendCard(id, channel, text, buttons = []) {
    const btns = buttons.filter((b) => b && b.caption && /^https:\/\//.test(b.url || '')).slice(0, 3)
      .map((b) => ({ type: 'url', caption: cap20(b.caption), url: String(b.url) }));
    const msg = { type: 'text', text: String(text).slice(0, 640) };
    if (btns.length) msg.buttons = btns;
    return call('/fb/sending/sendContent', sendPayload(subId(id), channel, [msg]));
  }

  async function addTag(id, tagName) {
    return call('/fb/subscriber/addTagByName', { subscriber_id: subId(id), tag_name: tagName });
  }

  return { configured, sendText, sendCard, addTag };
}

module.exports = { createManychat, parseInbound, isMcKey, mcKey, mcId, mcRules, CHANNEL_LABEL, clean, cap20, normChannel, shortChannel, contentFor, sendPayload, CH_SHORT, CH_LONG };
