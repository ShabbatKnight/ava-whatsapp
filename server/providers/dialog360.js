// Запасной провайдер 360dialog — ЗАГЛУШКА. Нужен, только если подключение через Telnyx не пройдёт.
// TODO при переезде (сверить с docs.360dialog.com перед написанием):
//  - отправка: POST https://waba-v2.360dialog.io/messages, заголовок D360-API-KEY,
//    тело в формате Meta Cloud API { messaging_product:'whatsapp', to, type:'template', template:{ name, language:{code}, components } }
//  - вебхук: формат Meta (entry[].changes[].value.messages / statuses / smb_message_echoes для coexistence);
//    подписи Telnyx нет — защищать секретом в URL вебхука.
const { ProviderError } = require('./index');

function createDialog360() {
  const no = async () => { throw new ProviderError('360dialog: адаптер не написан (заглушка)'); };
  return {
    name: '360dialog',
    configured: () => false,
    sendTemplate: no,
    sendText: no,
    verifyWebhook: () => false,
    parseWebhook: () => [],
  };
}

module.exports = { createDialog360 };
