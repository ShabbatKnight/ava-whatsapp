// Телефон → E.164. Израильские номера без кода страны: 05X-XXX-XXXX → +9725XXXXXXXX.
// Иностранные — только если введены с «+» или «00» (код страны угадывать не пытаемся).

function toE164(raw, countryCode = 'IL') {
  if (raw == null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  const plus = s.startsWith('+');
  let d = s.replace(/\D/g, '');
  if (!d) return null;

  if (plus) {
    // +972 0 54… — лишний ноль после кода страны
    if (d.startsWith('9720')) d = '972' + d.slice(4);
    return valid(d);
  }
  if (d.startsWith('00')) {
    d = d.slice(2);
    if (d.startsWith('9720')) d = '972' + d.slice(4);
    return valid(d);
  }
  const cc = String(countryCode || 'IL').toUpperCase();
  if (cc === 'IL' || cc === '972') {
    if (d.startsWith('9720')) return valid('972' + d.slice(4));
    if (d.startsWith('972') && (d.length === 11 || d.length === 12)) return valid(d);
    if (d.startsWith('0') && (d.length === 10 || d.length === 9)) return valid('972' + d.slice(1));
    if (d.length === 9 && d.startsWith('5')) return valid('972' + d);
    return null;
  }
  return null; // без «+» и не Израиль — не гадаем
}

function valid(d) {
  if (d.length < 8 || d.length > 15) return null;
  if (d.startsWith('972') && !(d.length === 11 || d.length === 12)) return null;
  return '+' + d;
}

// Для журнала и админки: +97254***8837
function mask(e164) {
  const s = String(e164 || '');
  if (s.length < 8) return s;
  return s.slice(0, 6) + '***' + s.slice(-4);
}

module.exports = { toE164, mask };
