// Просьба клиента перейти на другой язык («Русский язык пожалуйста», «English please», «אפשר בעברית?»).
// Случай 5.12.2026: новая подписчица ответила на иврит-приветствие B1 «Русский язык пожалуйста» — ИИ промолчал
// (вопроса нет → action none). Теперь сервер ловит такую просьбу ДО модели:
//   • запоминает язык чата (kv langpref:<key>) — дальше и ИИ, и сервер пишут на нём;
//   • если последнее сообщение студии — приветствие B1, повторяет его на нужном языке (с той же ссылкой IG25);
//   • иначе передаёт модели явную подсказку «клиент попросил язык X» (модель переводит суть последнего ответа).

// Язык, о котором просят. Ищем название языка (в любом из трёх алфавитов) в коротком сообщении.
const NAMES = {
  ru: /(русск|по-русски|по русски|на русском|\brussian\b|רוסית)/i,
  en: /(английск|по-английски|по английски|на английском|\benglish\b|אנגלית)/i,
  he: /(иврит|\bhebrew\b|\bivrit\b|עברית)/i,
};
// Только короткие сообщения: в длинном тексте название языка обычно не просьба (решает модель с подсказкой)
const MAX_LEN = 80;

function detectLangSwitch(text) {
  const t = String(text || '').trim();
  if (!t || t.length > MAX_LEN) return null;
  const hits = Object.keys(NAMES).filter((l) => NAMES[l].test(t));
  return hits.length === 1 ? hits[0] : null; // «на русском или английском?» — неоднозначно, решает модель
}

// По нескольким сообщениям подряд: берём последнее, где есть просьба; остальные должны быть пустыми/короткими
// (если клиент ещё и задал вопрос — отвечает модель, но с подсказкой языка).
function batchLangSwitch(texts) {
  let lang = null;
  let other = false;
  for (const raw of texts) {
    const l = detectLangSwitch(raw);
    // «Русский язык пожалуйста» / «можно по-русски?» — только просьба; длиннее 5 слов — там, скорее всего, ещё и вопрос
    if (l) { lang = l; if (String(raw).trim().split(/\s+/).length > 5) other = true; }
    else if (String(raw || '').replace(/[^\p{L}\p{N}?]+/gu, '').length > 3) other = true;
  }
  return { lang, only: Boolean(lang) && !other };
}

const ACK = { ru: 'Конечно!', en: 'Sure!', he: 'בטח!' };
const LANG_NAME_RU = { ru: 'русский', en: 'английский', he: 'иврит' };

// 0.10.0: версии ответа на смену языка (server/funnel.js). v1 — как в 0.9.1: «Конечно!» + приветствие B1 без «Привет!».
// welcomeText — приветствие на нужном языке (той версии, что получил контакт), уже со ссылкой.
const LANG_VERSIONS = {
  v1: (lang, welcomeText) => `${ACK[lang]} ${welcomeText.replace(/^(Привет|Hi|היי)! /, '')}`,
};

module.exports = { detectLangSwitch, batchLangSwitch, ACK, LANG_NAME_RU, LANG_VERSIONS };
