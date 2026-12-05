// Wix: бронь и контакт. Тот же ключ, что у галерей («AVA GALLEY FOR CLIENTS»: Bookings + Contacts),
// либо отдельный ключ только на чтение. Запросы — как в ava-gallery/server/client.js (проверено на живом сайте).

function createWix({ apiKey, siteId, base }, fetchImpl = (...a) => fetch(...a)) {
  async function call(path, body) {
    if (!apiKey) throw new Error('WIX_API_KEY не задан');
    const r = await fetchImpl(`${base}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: apiKey, 'wix-site-id': siteId, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new Error(`Wix ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.json();
  }

  function normBooking(x) {
    const b = x.booking || x;
    const cd = b.contactDetails || {};
    return {
      id: b.id,
      status: b.status,                       // CONFIRMED | CANCELED | DECLINED | PENDING | CREATED | WAITING_LIST
      startDate: b.startDate || b.bookedEntity?.slot?.startDate || null,
      createdDate: b.createdDate || null,     // когда создана бронь (поздняя бронь < 24 ч — без напоминания)
      firstName: cd.firstName || '',
      lastName: cd.lastName || '',
      phone: cd.phone || '',
      countryCode: cd.countryCode || 'IL',
      contactId: cd.contactId || '',
      language: b.language || null,
      // NOT_ATTENDED = no-show. Точное имя поля в ответе не проверено на живом сайте — читаем оба варианта
      attendance: x.attendance?.status || x.attendanceInfo?.attendanceStatus || x.attendanceInfo?.status || null,
      service: b.bookedEntity?.title || '',
      serviceId: b.bookedEntity?.slot?.serviceId || '',
      // 0.9.0 (перенос со слотами): конец, ревизия (нужна Reschedule Booking), допуслуги (длительность 30/45 мин), email
      endDate: b.endDate || b.bookedEntity?.slot?.endDate || null,
      revision: b.revision || null,
      addOnIds: (b.bookedAddOns || []).map((a) => a.id).filter(Boolean),
      email: cd.email || '',
      totalParticipants: b.totalParticipants || null,
    };
  }

  async function getBooking(id) {
    const j = await call('/_api/bookings-reader/v2/extended-bookings/query', {
      query: { filter: { 'booking.id': id }, cursorPaging: { limit: 1 } }, // как в примере docs Wix
      withBookingAttendanceInfo: true,
    });
    // защита: если Wix проигнорировал фильтр — берём только бронь с этим id
    const x = (j.extendedBookings || []).find((e) => (e.booking || e).id === id);
    return x ? normBooking(x) : null;
  }

  async function bookingsBetween(fromIso, toIso) {
    // Wix: у одного поля — один оператор, диапазон через $and
    const filter = { $and: [{ startDate: { $gte: fromIso } }, { startDate: { $lt: toIso } }] };
    let all = []; let cursor = null;
    for (let page = 0; page < 5; page++) {
      const query = cursor ? { cursorPaging: { limit: 100, cursor } } : { filter, cursorPaging: { limit: 100 } };
      const j = await call('/_api/bookings-reader/v2/extended-bookings/query', { query, withBookingAttendanceInfo: true });
      all = all.concat(j.extendedBookings || []);
      cursor = j.pagingMetadata?.hasNext ? j.pagingMetadata?.cursors?.next : null;
      if (!cursor) break;
    }
    return all.map(normBooking);
  }

  async function getContact(contactId) {
    if (!contactId) return null;
    const j = await call(`/contacts/v4/contacts/${encodeURIComponent(contactId)}`);
    const c = j.contact || {};
    const phones = c.info?.phones?.items || [];
    const ph = phones.find((p) => p.primary) || phones[0] || null;
    return {
      id: c.id,
      locale: c.info?.locale || null,
      labels: c.info?.labelKeys?.items || [],
      phone: ph ? (ph.e164Phone || ph.phone || '') : '',
      phoneCountry: ph?.countryCode || 'IL',
    };
  }

  // Токен анонимных действий с бронью (просмотр / перенос / отмена без входа). Нужен ключ с правом
  // Manage Bookings. docs: GET /bookings/v1/anonymous-bookings/{bookingId}/token → { token }
  async function getAnonymousToken(bookingId) {
    const j = await call(`/bookings/v1/anonymous-bookings/${encodeURIComponent(bookingId)}/token`);
    if (!j.token) throw new Error('Wix: пустой токен');
    return j.token;
  }

  // Слаг услуги для страницы /booking-calendar/<слаг>?bookingId= (так её строит само письмо Wix).
  // docs: GET /bookings/v2/services/{serviceId} → service.mainSlug.name. Слаги меняются редко — кэш в памяти.
  const slugs = new Map();
  async function getServiceSlug(serviceId) {
    if (!serviceId) return null;
    if (slugs.has(serviceId)) return slugs.get(serviceId);
    const j = await call(`/bookings/v2/services/${encodeURIComponent(serviceId)}`);
    const slug = j.service?.mainSlug?.name || null;
    if (slug) slugs.set(serviceId, slug);
    return slug;
  }

  /**
   * Свободные слоты той же услуги (Time Slots V2 «List Availability Time Slots», только чтение).
   * docs: POST /_api/service-availability/v2/time-slots. Проверено на живом сайте 4.12.2026: ответ timeSlots[] с
   * localStartDate/localEndDate (местное время timeZone), scheduleId, location {id, locationType: BUSINESS}; без
   * customerChoices слот = базовая длительность услуги (Full Body — 15 мин), с customerChoices.addOnIds — с допуслугой
   * (+30 мин → слоты по 45 мин). → [{ localStart, localEnd, serviceId, scheduleId, location }]
   */
  async function listFreeSlots({ serviceId, fromLocal, toLocal, timeZone, addOnIds = [], limit = 200 }) {
    if (!serviceId) throw new Error('нет serviceId');
    const body = { serviceId, fromLocalDate: fromLocal, toLocalDate: toLocal, timeZone, bookable: true, cursorPaging: { limit } };
    if (addOnIds && addOnIds.length) body.customerChoices = { addOnIds };
    const j = await call('/_api/service-availability/v2/time-slots', body);
    return (j.timeSlots || []).filter((t) => t.bookable !== false && t.localStartDate && t.localEndDate).map((t) => ({
      localStart: t.localStartDate, localEnd: t.localEndDate, serviceId: t.serviceId || serviceId, scheduleId: t.scheduleId || null,
      location: t.location ? { id: t.location.id || null, locationType: t.location.locationType || null } : null,
    }));
  }

  /**
   * Перенос брони (Bookings Writer V2 «Reschedule Booking», право Manage Bookings). ВЫЗЫВАЕТСЯ ТОЛЬКО после кнопки Влада.
   * docs: POST /_api/bookings-service/v2/bookings/{bookingId}/reschedule, тело { slot, revision, participantNotification, flowControlSettings }.
   * ignoreReschedulePolicy — Влад сам подтвердил перенос < 24 ч (политика услуги не пускает перенос позже чем за 1440 мин).
   * Живьём не вызывался (запрет на изменение записей Wix в этой задаче). → нормализованная бронь из ответа
   */
  async function rescheduleBooking({ bookingId, revision, slot, totalParticipants, notify = true }) {
    const body = { bookingId, revision: String(revision), slot, participantNotification: { notifyParticipants: Boolean(notify) },
      flowControlSettings: { ignoreReschedulePolicy: true } };
    if (totalParticipants) body.totalParticipants = totalParticipants;
    const j = await call(`/_api/bookings-service/v2/bookings/${encodeURIComponent(bookingId)}/reschedule`, body);
    if (!j.booking) throw new Error('Wix: в ответе нет booking');
    return normBooking(j.booking);
  }

  /**
   * 0.10.0 (аналитика воронок, только чтение). Записи CMS PromoRedemptions с кодом (title) за период.
   * docs: POST /wix-data/v2/items/query (право Read Data Items, SCOPE.DC-DATA.READ); даты — {"$date": iso}.
   * Поля записи (база 04): title = код, status pending_signup → awarded, awardedDate, bonusCoins, contactId, email, _createdDate.
   * → [{ id, code, status, email, contactId, createdDate, awardedDate, bonusCoins }]
   */
  async function promoRedemptions({ code, sinceIso, maxPages = 10 }) {
    const filter = { $and: [{ title: { $eq: code } }, { _createdDate: { $gte: { $date: sinceIso } } }] };
    const out = [];
    for (let page = 0; page < maxPages; page++) {
      const j = await call('/wix-data/v2/items/query', {
        dataCollectionId: 'PromoRedemptions',
        query: { filter, sort: [{ fieldName: '_createdDate', order: 'ASC' }], paging: { limit: 100, offset: page * 100 } },
      });
      const items = j.dataItems || [];
      for (const it of items) {
        const d = it.data || {};
        const date = (v) => (v && typeof v === 'object' && v.$date ? v.$date : v || null);
        out.push({ id: it.id || d._id, code: d.title || code, status: d.status || null, email: String(d.email || '').trim().toLowerCase() || null,
          contactId: d.contactId || null, createdDate: date(d._createdDate), awardedDate: date(d.awardedDate), bonusCoins: d.bonusCoins ?? null });
      }
      if (items.length < 100) return out;
    }
    throw new Error(`Wix: больше ${maxPages * 100} записей PromoRedemptions — не дочитано`);
  }

  /**
   * 0.10.0: оплаченные заказы eCommerce покупателя (записи Bookings с онлайн-оплатой, подарочные карты Wix — всё, что
   * продаётся через eCom). docs: POST /ecom/v1/orders/search (право Read Orders, SCOPE.DC-STORES.READ-ORDERS);
   * фильтр buyerInfo.email или buyerInfo.contactId. Оплаты терминала pay.anivea.com (Hyp) сюда НЕ попадают.
   * → [{ id, number, date, total, currency, kind: booking|gift|other }]
   */
  const BOOKINGS_APP = '13d21c63-b5ec-5912-8397-c3a5ddb27a97';
  async function paidOrders({ email, contactId, sinceIso }) {
    const by = email ? { 'buyerInfo.email': email } : contactId ? { 'buyerInfo.contactId': contactId } : null;
    if (!by) return [];
    const j = await call('/ecom/v1/orders/search', { search: { filter: by, cursorPaging: { limit: 100 } } });
    return (j.orders || [])
      .filter((o) => o.paymentStatus === 'PAID')
      .map((o) => {
        const items = o.lineItems || [];
        const isBooking = items.some((li) => (li.catalogReference || {}).appId === BOOKINGS_APP);
        const isGift = items.some((li) => /gift|מתנה|שובר|подар/i.test(String((li.productName || {}).original || '')));
        return { id: o.id, number: o.number || null, date: o.purchasedDate || o.createdDate || null,
          total: Number((o.priceSummary && o.priceSummary.total && o.priceSummary.total.amount) || 0), currency: o.currency || 'ILS',
          kind: isBooking ? 'booking' : isGift ? 'gift' : 'other' };
      })
      .filter((o) => !sinceIso || (o.date && o.date >= sinceIso));
  }

  return { getBooking, bookingsBetween, getContact, getAnonymousToken, getServiceSlug, listFreeSlots, rescheduleBooking, promoRedemptions, paidOrders };
}

module.exports = { createWix };
