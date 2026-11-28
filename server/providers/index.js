// Интерфейс провайдера WhatsApp. Смена Telnyx → 360dialog = новый файл с теми же методами
// и WA_PROVIDER=360dialog. Остальной код провайдера не знает.
//
// provider = {
//   name: string,
//   configured(): boolean,                                   // заданы ли ключи для отправки
//   sendTemplate(to, name, lang, params, buttonParam) → Promise<{ id }>   // to — E.164, lang — код Meta (he/en/ru)
//   sendText(to, text) → Promise<{ id }>                     // только внутри 24-ч окна (проверяет service)
//   verifyWebhook(rawBody: Buffer|string, headers) → boolean
//   parseWebhook(json) → NormalizedEvent[]
// }
//
// NormalizedEvent = {
//   id,                    // id события у провайдера (для защиты от повторов)
//   type: 'inbound' | 'echo' | 'status' | 'account' | 'other',
//   at,                    // ISO
//   phone,                 // номер клиента (E.164): отправитель для inbound, получатель для echo/status
//   text,                  // текст (inbound/echo)
//   messageId,             // id сообщения провайдера (status → ищем отправку по нему)
//   status,                // status: sent | delivered | read | delivery_failed | sending_failed | …
//   errors: [{ code, title, detail }],
//   raw: { event_type, ... }
// }
//
// Ошибка отправки — ProviderError: { status, code, detail, permanent }, permanent=true → номер не в WhatsApp.

class ProviderError extends Error {
  constructor(message, { status = 0, code = '', detail = '', permanent = false } = {}) {
    super(message);
    this.status = status; this.code = String(code || ''); this.detail = detail; this.permanent = permanent;
  }
}

// «Номер не в WhatsApp / недоставляемо»: Meta 131026 и формулировки, в которых его передают посредники
function isNotOnWhatsApp(errors) {
  const s = JSON.stringify(errors || []);
  return /131026|not\s+(a\s+)?(valid\s+)?whatsapp|not\s+on\s+whatsapp|incapable|undeliverable|message undeliverable/i.test(s);
}

function createProvider(name, cfg, deps = {}) {
  if (name === 'telnyx') return require('./telnyx').createTelnyx(cfg.TELNYX, deps);
  if (name === '360dialog') return require('./dialog360').createDialog360(cfg, deps);
  throw new Error(`неизвестный провайдер ${name}`);
}

module.exports = { ProviderError, isNotOnWhatsApp, createProvider };
