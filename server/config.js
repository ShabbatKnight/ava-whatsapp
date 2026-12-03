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
    TG_TOKEN: env.TG_BOT_TOKEN || '',
    TG_CHAT_ID: env.TG_CHAT_ID || '129923607',             // личка Влада
    PUBLIC_URL: (env.WA_PUBLIC_URL || 'https://ava-whatsapp-production.up.railway.app').replace(/\/$/, ''),

    // подтверждение брони: Wix прислал вызов, а бронь ещё CREATED (онлайн-оплата не завершена) — ждём CONFIRMED
    // до N минут, перепроверяя каждые CONFIRM_POLL_MIN; не оплатили — не шлём (брошенный чекаут)
    CONFIRM_WAIT_MIN: Number(env.WA_CONFIRM_WAIT_MIN || 60),
    CONFIRM_POLL_MIN: Number(env.WA_CONFIRM_POLL_MIN || 2),
    RESCHEDULE_CUTOFF_H: Number(env.WA_RESCHEDULE_CUTOFF_H || 24),   // правило студии: бесплатный перенос до 24 ч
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
        url: String(env.SPOT_URL || '').replace(/\/$/, ''),          // ava-spot-server: GET /api/spot/mc-status (Bearer WA_INTERNAL_TOKEN)
        introMin: Number(env.MC_SPOT_INTRO_MIN || 60),             // A1i «знакомство»: скан + 60 мин, раз на визит, в день визита 09:00–22:00
        introUrl: String(env.MC_SPOT_INTRO_URL ?? 'https://www.instagram.com/reel/DdUUeIlAeRx/').trim(), // ссылка в тексте A1i (рилс студии); пустая — A1i не планируется
        giftHours: Number(env.MC_SPOT_GIFT_HOURS || 24),           // подарок ₪50 гостю из Instagram действует 24 ч от регистрации (если Spot не прислал giftDeadline)
        a3Hours: Number(env.MC_SPOT_A3_HOURS || 4),                // A3: T_reg + 4 ч
        a3MinHours: Number(env.MC_SPOT_A3_MIN_HOURS || 1),         // A3 не раньше T_reg + 1 ч
        a3FriMin: Number(env.MC_SPOT_A3_FRI_MIN || 35),            // в пятницу — не раньше T_reg + 35 мин (≥ 30 мин после d0)
        recoverMin: Number(env.MC_SPOT_RECOVER_MIN || 90),         // проверка регистрации через mc-status, если /registered не пришёл
        introGapMin: Number(env.MC_SPOT_INTRO_GAP_MIN || 30),      // A1i ↔ A3 и A1i ↔ d0 (T_reg + 5 мин) — не ближе 30 мин
        a3AfterVisitMin: Number(env.MC_SPOT_A3_AFTER_VISIT_MIN || 60), // A3 не раньше скана/нажатия этого визита + 60 мин
        a3AfterInMin: Number(env.MC_SPOT_A3_AFTER_IN_MIN || 30),   // гость писал < 30 мин назад — A3 через 30 мин после его сообщения
        a4BeforeDeadlineMin: Number(env.MC_SPOT_A4_BEFORE_DEADLINE_MIN || 75), // A4: желаемо дедлайн − 75 мин
        a4DeadlineMarginMin: Number(env.MC_SPOT_A4_DEADLINE_MARGIN_MIN || 30), // A4 не позже дедлайн − 30 мин
        a4gBeforeEndMin: Number(env.MC_SPOT_A4G_BEFORE_END_MIN || 45), // A4g (сертификат): желаемо windowEnd − 45 мин
        a4EndMarginMin: Number(env.MC_SPOT_A4_END_MARGIN_MIN || 15), // A4 — не позже windowEnd − 15 мин
        gapHours: Number(env.MC_SPOT_GAP_HOURS || 3),              // A4 ≥ A3 + 3 ч
        marginMin: Number(env.MC_SPOT_WINDOW_MARGIN_MIN || 30),    // окно = T_last + 24 ч − 30 мин
        windowSafetyMin: Number(env.MC_SPOT_WINDOW_SAFETY_MIN || 5), // A3/A4 при планировании — не позже windowEnd − 5 мин (при отправке проверка строгая)
        hours: env.MC_SPOT_HOURS || '10:00-20:00',                 // A3, A4, B3 (шаббат для DM снят — раунд 7)
        visitHours: env.MC_SPOT_VISIT_HOURS || '09:00-22:00',      // A1i (день визита)
        e1A3: env.MC_SPOT_E1_A3 || '12:00',                        // в день e1 A3 не раньше (если A3 переносится на следующий день)
        chainShabbat: String(env.MC_SPOT_CHAIN_SHABBAT || 'off').toLowerCase() === 'on', // учитывать шаббат в оценке писем Spot (у Spot SPOT_CHAIN_SHABBAT=off)
        chainBatchMin: Number(env.MC_SPOT_CHAIN_BATCH_MIN || 15),  // письма цепочки Spot уходят пачками — запас 15 мин
        chainGapMin: Number(env.MC_SPOT_CHAIN_GAP_MIN || 30),      // DM в день письма e1/e2/e3 не раньше письма + 15 + 30 мин
        e1GapMin: Number(env.MC_SPOT_E1_GAP_MIN || 30),            // A3 на следующий день — не раньше времени e1 + 30 мин
        e1LastMin: Number(env.MC_SPOT_E1_LAST_MIN || 60),          // последняя попытка A3: день e1 не раньше e1 + 60 мин
        msgGapHours: Number(env.MC_SPOT_MSG_GAP_HOURS || 3),       // между серверными сообщениями одного контакта (A3/A4/B3) ≥ 3 ч
        igDays: Number(env.MC_SPOT_IG_DAYS || 7),                  // spot_ig: подавление приветствия /mc/follow
        statusRetryMin: Number(env.MC_SPOT_STATUS_RETRY_MIN || 10), // mc-status не ответил — повтор через N мин (пока открыто окно)
        repliedWindowHours: Number(env.MC_SPOT_REPLIED_HOURS || 24), // repliedA4: сообщение гостя в течение N ч после отправки A4/A4g
      },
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
