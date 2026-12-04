// Общие заглушки для тестов: временная база, поддельный Wix, поддельный провайдер, управляемые часы.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { createService } = require('../server/service');

function clock(isoStart) {
  let t = Date.parse(isoStart);
  const f = () => t;
  f.set = (iso) => { t = Date.parse(iso); };
  f.add = (ms) => { t += ms; };
  return f;
}

function fakeWix() {
  const W = { bookings: new Map(), contacts: new Map(), calls: 0, fail: false, tokenFail: false, slugs: { 'svc-full': 'full-body' }, tokens: 0 };
  W.api = {
    async getBooking(id) { W.calls++; if (W.fail) throw new Error('Wix down'); return W.bookings.get(id) || null; },
    async bookingsBetween(from, to) {
      if (W.fail) throw new Error('Wix down');
      return [...W.bookings.values()].filter((b) => b.startDate >= from && b.startDate < to);
    },
    async getContact(id) { return W.contacts.get(id) || null; },
    async getAnonymousToken(id) { if (W.tokenFail) throw new Error('Wix 403'); W.tokens++; return `tok_${id.slice(0, 8)}_${W.tokens}`; },
    async getServiceSlug(sid) { return W.slugs[sid] || null; },
    // 0.9.0: свободные слоты и перенос (мок): W.slots — массив слотов в формате wix.listFreeSlots; W.slotsFail — ошибка Wix
    async listFreeSlots(o) {
      W.slotQueries.push(o);
      if (W.slotsFail) throw new Error('Wix slots 500');
      return W.slots.filter((x) => x.localStart >= o.fromLocal && x.localStart <= o.toLocal);
    },
    async rescheduleBooking(o) {
      W.rescheduled.push(o);
      if (W.rescheduleFail) throw new Error(W.rescheduleFail);
      const b = W.bookings.get(o.bookingId);
      if (!W.rescheduleNoop) { b.startDate = o.slot.startDate; b.endDate = o.slot.endDate; b.revision = String(Number(b.revision || 1) + 1); }
      return { ...b };
    },
  };
  W.slots = []; W.slotQueries = []; W.rescheduled = []; W.slotsFail = false; W.rescheduleFail = null; W.rescheduleNoop = false;
  W.booking = (o) => {
    const b = { id: o.id, status: o.status || 'CONFIRMED', startDate: o.startDate, firstName: o.firstName || 'Dana', lastName: o.lastName || 'Levi',
      phone: o.phone === undefined ? '054-111-2233' : o.phone, countryCode: 'IL', contactId: o.contactId || `c-${o.id}`, language: o.language || null, attendance: o.attendance || null, serviceId: o.serviceId === undefined ? 'svc-full' : o.serviceId,
      email: o.email || '', endDate: o.endDate || null, revision: o.revision || '3', addOnIds: o.addOnIds || [], service: o.service || 'Full Body' };
    W.bookings.set(b.id, b);
    W.contacts.set(b.contactId, { id: b.contactId, locale: o.locale || null, labels: o.labels || [], phone: '', phoneCountry: 'IL' });
    return b;
  };
  return W;
}

function fakeProvider() {
  const P = { sent: [], texts: [], failNext: null };
  P.api = {
    name: 'fake',
    configured: () => true,
    async sendTemplate(to, name, lang, params, button) {
      if (P.failNext) { const e = P.failNext; P.failNext = null; throw e; }
      P.sent.push({ to, name, lang, params, button }); return { id: `msg-${P.sent.length}` };
    },
    async sendText(to, text) { P.texts.push({ to, text }); return { id: `txt-${P.texts.length}` }; },
    verifyWebhook: () => true,
    parseWebhook: () => [],
  };
  return P;
}

function setup(env = {}, startIso = '2026-12-03T10:00:00Z', extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ava-wa-'));
  const cfg = loadConfig({ DATA_DIR: dir, WA_MODE: 'live', WA_KINDS: 'reminder,gift', ...env });
  const store = openDb(dir);
  const now = clock(startIso);
  const W = fakeWix();
  const P = fakeProvider();
  const service = createService({ cfg, store, provider: P.api, wix: W.api, now, ...extra });
  return { cfg, store, now, W, P, service, dir };
}

module.exports = { setup, clock, fakeWix, fakeProvider };
