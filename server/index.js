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
const { createAi } = require('./ai');
const { createNotifier } = require('./notify');
const notifier = createNotifier({ token: cfg.TG_TOKEN, chatId: cfg.TG_CHAT_ID });
const { createLearner, activeRuleTexts } = require('./learn');
// правила из правок Влада подмешиваются в промпт при каждом запросе (выключатель LEARN_FROM_EDITS)
const ai = createAi({ apiKey: cfg.AI_KEY, model: cfg.AI_MODEL, getRules: () => (cfg.LEARN ? activeRuleTexts(store.q, cfg.LEARN_LIMIT) : []) });
const learner = createLearner({ apiKey: cfg.AI_KEY, model: cfg.AI_MODEL });
const { createManychat } = require('./manychat');
const manychat = createManychat({ apiToken: cfg.MC.apiToken, base: cfg.MC.base });
const { createLoyalty } = require('./loyalty');
const loyalty = createLoyalty({ ...cfg.WIX, appId: cfg.MC.coins.appId });
const service = createService({ cfg, store, provider, wix, notifier, ai, manychat, learner, loyalty });
const app = createApp({ cfg, service, store, provider });

app.listen(cfg.PORT, () => {
  console.log(`[wa] ava-whatsapp ${cfg.VERSION} :${cfg.PORT} режим=${cfg.MODE} виды=${cfg.KINDS.join(',') || '—'} провайдер=${provider.name} ИИ=${cfg.AI}${ai.configured() ? '' : '(без ключа)'} ManyChat=${cfg.MC.AI} коины=${cfg.MC.coins.mode} spot=${cfg.MC.spot.mode} lead=${cfg.MC.spot.lead} воронка=redirect:${cfg.FUNNEL.redirect ? 'on' : 'off'},weekly:${cfg.FUNNEL.weekly ? 'on' : 'off'},terminal:${cfg.PAY_SALES && cfg.PAY_SALES.url && cfg.PAY_SALES.token ? 'on' : 'off'}${manychat.configured() ? '' : '(без токена)'} обучение=${cfg.LEARN ? 'on' : 'off'} telegram=${notifier.configured() ? 'да' : 'нет'}${provider.configured() ? '' : ' (ключи не заданы)'}`);
});

// Планировщик: очередь — каждые 30 с; ночная сверка — раз в день после WA_RECONCILE_AT (04:50 по Израилю)
setInterval(async () => {
  try {
    await service.processDue();
    await service.processAiDue();
    await service.processSpotDue(); // воронка Spot (A1n, A2n, A3, A4) и B3
    await service.processLeadDue(); // «сам написал» → Spot (повторы очереди SPOT_LEAD_REPORT)
    await service.processFunnelWeekly(); // 0.10.0: сводка воронок в Telegram (вс FUNNEL_WEEKLY_AT, FUNNEL_WEEKLY=on)
    if (cfg.MODE !== 'off' && cfg.KINDS.includes('reminder') && service.reconcileDue()) await service.reconcile();
  } catch (e) { console.error('[wa] планировщик:', e.message); }
}, 30e3);
