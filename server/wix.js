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
      endDate: b.endDate || b.bookedEntity?.slot?.endDate || null,   // конец сессии (отзыв — через 24 ч после)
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
      // согласие на рассылку на телефон (WhatsApp/SMS): SUBSCRIBED | UNSUBSCRIBED | NOT_SET | … (contacts v4 primaryPhone;
      // имя поля по docs Wix, вживую не проверено — без него отзыв не уйдёт, а это безопасная сторона)
      phoneSubscription: c.primaryPhone?.subscriptionStatus || ph?.subscriptionStatus || null,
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

  return { getBooking, bookingsBetween, getContact, getAnonymousToken, getServiceSlug };
}

module.exports = { createWix };
