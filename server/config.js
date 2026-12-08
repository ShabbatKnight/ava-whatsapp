// Настройки — только из переменных окружения (Railway → Variables). Значений-секретов в коде нет.
const path = require('path');

// Йом Кипур (день поста, Asia/Jerusalem). Блок: с 16:00 накануне до конца дня.
// Сверить с hebcal.com перед каждым годом; переопределяется WA_BLOCK_DATES.
const YOM_KIPPUR_DEFAULT = ['2026-09-21', '2027-10-11', '2028-09-30', '2029-09-19', '2030-10-07'];

function list(v, def = []) {
  if (v == null || String(v).trim() === '') return def;
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

function json(v, def) {
  if (!v) return def;
  try { return { ...def, ...JSON.parse(v) }; } catch { console.error('[config] неверный JSON, беру по умолчанию'); return def; }
}

function loadConfig(env = process.env) {
  const mode = String(env.WA_MODE || 'dry').toLowerCase();
  return {
    VERSION: require('../package.json').version,
    PORT: Number(env.PORT || 3000),
    DATA_DIR: path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data')),
    TIMEZONE: env.TIMEZONE || 'Asia/Jerusalem',

    // off | dry | test | live. Неизвестное значение → dry (безопасно).
    MODE: ['off', 'dry', 'test', 'live'].includes(mode) ? mode : 'dry',
    KINDS: list(env.WA_KINDS, []),                     // какие виды включены: reminder,gift
    TEST_ALLOWLIST: list(env.WA_TEST_ALLOWLIST, []),   // номера для режима test (любой формат)
    AI: ['off', 'draft', 'on'].includes(String(env.WA_AI || 'off')) ? String(env.WA_AI || 'off') : 'off',
    STOP_CONFIRM: String(env.WA_STOP_CONFIRM || 'on') !== 'off',

    QUIET_START: env.WA_QUIET_START || '08:30',        // отправлять не раньше
    QUIET_END: env.WA_QUIET_END || '21:00',            // и не позже
    BLOCK_DATES: list(env.WA_BLOCK_DATES, YOM_KIPPUR_DEFAULT),
    RECONCILE_AT: env.WA_RECONCILE_AT || '04:50',
    HUMAN_SILENCE_HOURS: Number(env.WA_HUMAN_SILENCE_HOURS || 12),
    NO_SHOW_LABEL: env.WA_NO_SHOW_LABEL || 'custom.ava-no-show-avto-8K8eq',
    // Услуги Wix Bookings, на брони которых бот AVA не пишет (подтверждение и напоминание).
    // По умолчанию — аренда студии фотографам TACHANA STUDIO (решение 8.12.2026). Отключить исключения: WA_EXCLUDED_SERVICE_IDS=none.
    EXCLUDED_SERVICE_IDS: list(env.WA_EXCLUDED_SERVICE_IDS, ['87ed826a-4121-497f-83c7-bf73621ccb5a']),
    // Языковые коды шаблонов у Meta (he, en, ru). Если шаблон EN заведён как en_US — поменять здесь.
    LANG_CODES: json(env.WA_LANG_CODES, { he: 'he', en: 'en', ru: 'ru' }),
    DEFAULT_LANG: env.WA_DEFAULT_LANG || 'he',

    // ключи входов
    INTERNAL_TOKEN: env.WA_INTERNAL_TOKEN || '',       // POST /wa/send
    WIX_SECRET: env.WA_WIX_SECRET || '',               // /wa/wix?k=
    ADMIN_KEY: env.WA_ADMIN_KEY || '',                 // /admin?k=
    // ИИ-ответы: модель Claude, черновики и передачи — Владу в Telegram (бот задач)
    AI_KEY: env.ANTHROPIC_API_KEY || '',
    AI_MODEL: env.WA_AI_MODEL || 'claude-sonnet-5-5',
    // обучение на правках черновиков: правило из правки Влада → блок «Правила из правок Влада» в промпте ИИ
    LEARN: String(env.LEARN_FROM_EDITS || 'on').toLowerCase() !== 'off',
    LEARN_LIMIT: Number(env.LEARN_RULES_LIMIT || 200),      // больше — в промпт идут самые новые N, Владу предупреждение
    AI_DEBOUNCE_SEC: Number(env.WA_AI_DEBOUNCE_SEC || 40),   // ждать тишины после последнего сообщения клиента
    AI_NEW_GAP_HOURS: Number(env.WA_AI_NEW_GAP_HOURS || 6), // 0.11.1: входящие до паузы длиннее — контекст, не вопросы
    TG_TOKEN: env.TG_BOT_TOKEN || '',
    TG_CHAT_ID: env.TG_CHAT_ID || '129923607',             // личка Влада
    PUBLIC_URL: (env.WA_PUBLIC_URL || 'https://ava-whatsapp-production.up.railway.app').replace(/\/$/, ''),

    // подтверждение брони: Wix прислал вызов, а бронь ещё CREATED (онлайн-оплата не завершена) — ждём CONFIRMED
    // до N минут, перепроверяя каждые CONFIRM_POLL_MIN; не оплатили — не шлём (брошенный чекаут)
    CONFIRM_WAIT_MIN: Number(env.WA_CONFIRM_WAIT_MIN || 60),
    CONFIRM_POLL_MIN: Number(env.WA_CONFIRM_POLL_MIN || 2),
    RESCHEDULE_CUTOFF_H: Number(env.WA_RESCHEDULE_CUTOFF_H || 24),   // правило студии: бесплатный перенос до 24 ч
    // 0.9.0 — перенос по просьбе клиента в чате (WhatsApp / ManyChat): реальные свободные слоты той же услуги из Wix.
    // off (по умолчанию) — как раньше (ИИ даёт ссылку /b/ или передаёт Владу); dry — слоты ищутся, Владу строка в Telegram,
    // клиенту ничего нового, Wix не меняется; on — клиенту 2–3 варианта; ≥ 24 ч — ссылка самопереноса, < 24 ч — запрос Владу
    // с кнопкой, и только после неё сервер переносит запись в Wix и бот пишет «перенесли».
    RESCHEDULE: {
      mode: (() => { const v = String(env.RESCHEDULE_SLOTS || 'off').toLowerCase(); return ['off', 'dry', 'on'].includes(v) ? v : 'off'; })(),
      offerN: Math.min(3, Math.max(2, Number(env.RESCHEDULE_OFFER_N || 3))),   // сколько вариантов предлагать (2–3)
      searchDays: Number(env.RESCHEDULE_SEARCH_DAYS || 14),                     // искать слоты на N дней вперёд
      leadMin: Number(env.RESCHEDULE_LEAD_MIN || 120),                          // слот не раньше чем через N мин
      gapMin: Number(env.RESCHEDULE_GAP_MIN || 60),                             // между предложенными вариантами не меньше N мин
      offerTtlH: Number(env.RESCHEDULE_OFFER_TTL_H || 24),                       // сколько живёт предложение / запрос Владу
    },
    SITE_URL: (env.WA_SITE_URL || 'https://www.anivea.com').replace(/\/$/, ''),
    STUDIO_WA: String(env.WA_STUDIO_WA || env.TELNYX_FROM || '+972549928837').replace(/\D/g, ''), // для wa.me на служебных страницах

    // Второй канал: Instagram Direct и Facebook Messenger через ManyChat (Default Reply → External Request → /mc/inbound).
    // Тот же ИИ-мозг, свой режим: off (только складываем входящие) | draft (черновик Владу в Telegram) | auto (отправка сразу).
    MC: {
      AI: (() => { const v = String(env.MC_AI || 'off').toLowerCase(); return v === 'on' ? 'auto' : ['off', 'draft', 'auto'].includes(v) ? v : 'off'; })(),
      secret: env.MC_SECRET || '',                     // заголовок X-AVA-Key в External Request ManyChat
      apiToken: env.MC_API_TOKEN || '',                // ManyChat → Settings → API (секрет, вставляет Влад)
      base: (env.MC_API_BASE || 'https://api.manychat.com').replace(/\/$/, ''),
      handoffTag: env.MC_HANDOFF_TAG || '',            // напр. «Нужен Влад»: при передаче ставим тег в ManyChat (тег должен существовать)
      handoffSilence: String(env.MC_HANDOFF_SILENCE || 'on') !== 'off', // после передачи бот молчит HUMAN_SILENCE_HOURS
      dupSec: Number(env.MC_DUP_SEC || 600),           // тот же текст от того же контакта за N с — повтор (ретрай/эхо ManyChat), не отвечаем
      // Бонусы Instagram: приветствие подписчику (/mc/follow), отметка в сторис (/mc/story), email → Wix Loyalty.
      // MC_COINS=on — начислять; иначе (по умолчанию off) ничего не начисляется, Владу уходит «начислить вручную».
      // Суммы — как в CoinRules (social 5, signup 20); при изменении CoinRules поменять и здесь.
      coins: {
        mode: String(env.MC_COINS || 'off').toLowerCase() === 'on' ? 'on' : 'off',
        followAmount: Number(env.MC_FOLLOW_COINS || 5),
        storyAmount: Number(env.MC_STORY_COINS || 5),
        signupAmount: Number(env.MC_SIGNUP_COINS || 20),
        followPromo: String(env.MC_FOLLOW_PROMO || 'IG25').trim(), // B1: код коинов в ссылке регистрации (CMS PromoOffers, как SPOT50)
        storyDays: Number(env.MC_STORY_DAYS || 30),        // сторис: не чаще раза в N дней на человека (Instagram-аккаунт и email)
        pendingDays: Number(env.MC_PENDING_DAYS || 14),    // сколько ждать email после приветствия / сторис
        signupPath: env.MC_SIGNUP_PATH || '/account/my-account',
        rewardsPath: env.MC_REWARDS_PATH || '/account/my-rewards',
        appId: env.MC_LOYALTY_APP_ID || '553c79f3-5625-4f38-b14b-ef7c0d1e87df', // как в галереях («начислено вручную»)
      },
      // Воронка A «гость Spot через Instagram» (спецификация 2.12.2026): /mc/spot/scan, /mc/spot/click, /mc/spot/registered.
      // off (по умолчанию) — входы отвечают 200 и ничего не делают; dry — всё считается и пишется в журнал, но не отправляется; on — работает.
      spot: {
        mode: (() => { const v = String(env.MC_SPOT || 'off').toLowerCase(); return ['off', 'dry', 'on'].includes(v) ? v : 'off'; })(),
        // A2r «вы зарегистрированы» (0.8.1): мгновенный ответ со ссылкой на галерею после формы Spot. Свой переключатель,
        // независимый от MC_SPOT: off (по умолчанию) | dry | on. Работает только при MC_SPOT=dry|on (при off вход /registered ничего не делает).
        confirm: (() => { const v = String(env.MC_SPOT_CONFIRM || 'off').toLowerCase(); return ['off', 'dry', 'on'].includes(v) ? v : 'off'; })(),
        // 0.8.3 (решение Влада 3.12): воронка приходит и из Messenger (fb), и из TikTok (tt) — те же /mc/spot/scan|click с полем channel.
        // Серверные сообщения воронки (A1i, A2r, A3, A4/A4g) — только каналам из списка; остальным — пропуск «skip: channel fb/tt»
        // (другие окна и правила платформ, тексты под Instagram). По умолчанию только 'ig'. Пример: MC_SPOT_CHANNELS=ig,fb
        channels: (() => { const l = String(env.MC_SPOT_CHANNELS ?? 'ig').toLowerCase().split(/[\s,;]+/).filter((c) => ['ig', 'fb', 'tt'].includes(c)); return [...new Set(l)]; })(),
        confirmStaleMin: Number(env.MC_SPOT_CONFIRM_STALE_MIN || 30), // A2r не отправлен за N мин (рестарт, пауза) — уже не «мгновенный», пропуск
        url: String(env.SPOT_URL || '').replace(/\/$/, ''),
        // 0.8.2: человек сам написал (директ / WhatsApp) → POST ${SPOT_URL}/api/spot/lead (Spot ставит метку Wix «Ads: Lead»).
        // off (по умолчанию) | on. Раз на человека в сутки, повторы при сетевой ошибке / 5xx (раз в 5 мин, до 2 ч).
        lead: String(env.SPOT_LEAD_REPORT || 'off').toLowerCase() === 'on' ? 'on' : 'off',          // ava-spot-server: GET /api/spot/mc-status (Bearer WA_INTERNAL_TOKEN)
        introMin: Number(env.MC_SPOT_INTRO_MIN || 60),             // A1i «знакомство»: скан + 60 мин, раз на визит, в день визита 09:00–22:00
        introUrl: String(env.MC_SPOT_INTRO_URL ?? 'https://www.instagram.com/reel/DdUUeIlAeRx/').trim(), // ссылка в тексте A1i (рилс студии); пустая — A1i не планируется
        introFor: String(env.MC_SPOT_INTRO_FOR || 'unregistered').toLowerCase() === 'all' ? 'all' : 'unregistered', // A1i только незарегистрированным (раздел 20)
        giftHours: Number(env.MC_SPOT_GIFT_HOURS || 24),           // подарок ₪50 гостю из Instagram действует 24 ч от регистрации (если Spot не прислал giftDeadline)
        a3Hours: Number(env.MC_SPOT_A3_HOURS || 4),                // A3: желаемо T_reg + 4 ч
        recoverMin: Number(env.MC_SPOT_RECOVER_MIN || 90),         // проверка регистрации через mc-status, если /registered не пришёл
        a4BeforeDeadlineMin: Number(env.MC_SPOT_A4_BEFORE_DEADLINE_MIN || 75), // A4: желаемо дедлайн − 75 мин
        a4DeadlineMarginMin: Number(env.MC_SPOT_A4_DEADLINE_MARGIN_MIN || 30), // A4 не позже дедлайн − 30 мин
        // пять правил времени (раздел 20):
        hours: env.MC_SPOT_HOURS || '10:00-20:00',                 // 1) часы A3/A4/A4g
        visitHours: env.MC_SPOT_VISIT_HOURS || '09:00-22:00',      // 1) часы A1i (только день визита)
        marginMin: Number(env.MC_SPOT_WINDOW_MARGIN_MIN || 15),    // 2) окно = последнее действие + 24 ч − 15 мин
        gapMin: Number(env.MC_SPOT_GAP_MIN || 30),                 // 3) ≥ 30 мин после действия человека; 4) ≥ 30 мин к любому другому сообщению
        chainShabbat: String(env.MC_SPOT_CHAIN_SHABBAT || 'off').toLowerCase() === 'on', // 4) оценка писем Spot: учитывать шаббат (у Spot SPOT_CHAIN_SHABBAT=off)
        chainBatchMin: Number(env.MC_SPOT_CHAIN_BATCH_MIN || 15),  // 4) письма цепочки Spot уходят пачками — запас 15 мин
        igDays: Number(env.MC_SPOT_IG_DAYS || 7),                  // spot_ig: подавление приветствия /mc/follow
        replanMax: Math.max(1, Number(env.MC_SPOT_REPLAN_MAX || 3)), // 0.11.2: столько пересчётов подряд «почти на сейчас» по одной причине → skipped
        statusRetryMin: Number(env.MC_SPOT_STATUS_RETRY_MIN || 10), // mc-status не ответил — повтор через N мин (пока открыто окно)
        repliedWindowHours: Number(env.MC_SPOT_REPLIED_HOURS || 24), // repliedA4: сообщение гостя в течение N ч после отправки A4/A4g
      },
    },

    // 0.10.0 — аналитика воронок ManyChat (приветствие B1, сторис, смена языка): версии скриптов, клики, ответы,
    // регистрации IG25, коины, оплаты. Учёт отправок в базе идёт всегда (клиенту ничего не меняет).
    FUNNEL: {
      // on — ссылка в приветствии/смене языка идёт через ${WA_PUBLIC_URL}/go/<токен> (302 на ту же ссылку регистрации);
      // off (по умолчанию) — текст и ссылка дословно как в 0.9.1, клики не считаются
      redirect: String(env.FUNNEL_REDIRECT || 'off').toLowerCase() === 'on',
      // веса версий текста: {"welcome":{"v1":100}} — по умолчанию 100% v1 (текущие тексты). Неизвестная версия игнорируется.
      variants: (() => { try { const v = JSON.parse(env.FUNNEL_VARIANTS || '{}'); return v && typeof v === 'object' ? v : {}; } catch { console.error('[config] FUNNEL_VARIANTS: неверный JSON'); return {}; } })(),
      // еженедельная сводка в Telegram: вс после FUNNEL_WEEKLY_AT по Израилю. off (по умолчанию) | on
      weekly: String(env.FUNNEL_WEEKLY || 'off').toLowerCase() === 'on',
      weeklyAt: env.FUNNEL_WEEKLY_AT || '10:00',
      replyDays: Number(env.FUNNEL_REPLY_DAYS || 7),       // «ответил» — входящее в течение N дней после сообщения скрипта
      regDays: Number(env.FUNNEL_REG_DAYS || 14),          // регистрация IG25 засчитывается N дней после сообщения
      payDays: Number(env.FUNNEL_PAY_DAYS || 60),          // оплата засчитывается N дней после регистрации (или сообщения)
      timeMatchMin: Number(env.FUNNEL_TIME_MATCH_MIN || 60), // «вероятная» связь: регистрация IG25 ≤ N мин после единственного клика
      wixCacheMin: Number(env.FUNNEL_WIX_CACHE_MIN || 30), // кэш чтений Wix для отчёта
      maxPeople: Number(env.FUNNEL_MAX_PEOPLE || 200),     // не больше N поисков заказов на один отчёт
    },
    // 0.10.1 — оплаты терминала pay.anivea.com в отчёте воронок (только чтение). Оба пустые — источник выключен (как в 0.10.0).
    // PAY_SALES_URL = https://pay.anivea.com/api/internal/sales; PAY_SALES_TOKEN = FUNNEL_READ_TOKEN терминала (та же строка).
    PAY_SALES: { url: (env.PAY_SALES_URL || '').trim(), token: (env.PAY_SALES_TOKEN || '').trim() },
    // 0.12.0 — бонусные минуты новому подписчику (версия приветствия m1, A/B через FUNNEL_VARIANTS): личная ссылка /s/<код>
    // создаётся в терминале в момент подписки. PAY_LINKS_SECRET = AVA_PAY_WEBHOOK_SECRET терминала (та же строка).
    // Пустой секрет — m1 выключена: контакт получает v1 (IG25).
    PAY_LINKS: {
      base: (env.PAY_LINKS_URL || 'https://pay.anivea.com').trim().replace(/\/$/, ''),
      secret: (env.PAY_LINKS_SECRET || '').trim(),
      hours: Number(env.PAY_LINKS_HOURS || 24),              // срок предложения: 24 часа (решение Влада 7.12); запись по абонементу — 3 месяца
      timeoutMs: Number(env.PAY_LINKS_TIMEOUT_MS || 4000),   // ManyChat ждёт ответ External Request — терминал не ответил → v1
    },

    PROVIDER: env.WA_PROVIDER || 'telnyx',
    TELNYX: {
      apiKey: env.TELNYX_API_KEY || '',
      from: env.TELNYX_FROM || '',                     // номер студии в E.164
      messagingProfileId: env.TELNYX_MESSAGING_PROFILE_ID || '',
      publicKey: env.TELNYX_PUBLIC_KEY || '',          // ключ подписи вебхуков (Portal → Keys & Credentials)
      base: env.TELNYX_API_BASE || 'https://api.telnyx.com',
    },

    WIX: {
      apiKey: env.WIX_API_KEY || '',
      siteId: env.WIX_SITE_ID || '61364f71-fe15-440e-8266-eab76ff186f1',
      base: env.WIX_API_BASE || 'https://www.wixapis.com',
    },
  };
}

module.exports = { loadConfig, YOM_KIPPUR_DEFAULT };
