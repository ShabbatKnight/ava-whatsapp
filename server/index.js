// Запуск сервиса ava-whatsapp (Railway: том /data, DATA_DIR=/data).
const { loadConfig } = require('./config');
const { openDb } = require('./db');
const { createWix } = require('./wix');
const { createProvider } = require('./providers');
const { createService } = require('./service');
const { createApp } = require('./app');

const cfg = loadConfig();
const store = openDb(cfg.DATA_DIR);
const provider = createProvider(cfg.PROVIDER, cfg);
const wix = createWix(cfg.WIX);
const notifier = {
  // TODO: письмо Владу с черновиком (WA_AI=draft). Пока только журнал — ИИ выключен.
  async draftToOwner({ phone, draft }) { console.log(`[wa] черновик ИИ для ${phone}: ${String(draft).slice(0, 80)}`); },
};
const service = createService({ cfg, store, provider, wix, notifier });
const app = createApp({ cfg, service, store, provider });

app.listen(cfg.PORT, () => {
  console.log(`[wa] ava-whatsapp ${cfg.VERSION} :${cfg.PORT} режим=${cfg.MODE} виды=${cfg.KINDS.join(',') || '—'} провайдер=${provider.name}${provider.configured() ? '' : ' (ключи не заданы)'}`);
});

// Планировщик: очередь — каждые 30 с; ночная сверка — раз в день после WA_RECONCILE_AT (04:50 по Израилю)
setInterval(async () => {
  try {
    await service.processDue();
    if (cfg.MODE !== 'off' && cfg.KINDS.includes('reminder') && service.reconcileDue()) await service.reconcile();
  } catch (e) { console.error('[wa] планировщик:', e.message); }
}, 30e3);
