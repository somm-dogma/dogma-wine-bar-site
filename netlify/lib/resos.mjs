/* ------------------------------------------------------------------
   Thin server-side client for the resOS API v1.2.
   Base URL + auth + endpoints confirmed from the official Postman
   collection (see project notes). The API key is read from the
   RESOS_API_KEY env var and NEVER leaves the server.

   Auth: HTTP Basic, API key as username, empty password →
         Authorization: Basic base64(KEY + ":")
   ------------------------------------------------------------------ */

const BASE = "https://api.resos.com/v1";
const TZ = "Europe/Lisbon";

export class ResosError extends Error {
  constructor(message, { status, rateLimited = false, data = null } = {}) {
    super(message);
    this.name = "ResosError";
    this.status = status;
    this.rateLimited = rateLimited;
    this.data = data;
  }
}

function authHeader() {
  const key = process.env.RESOS_API_KEY;
  if (!key) throw new ResosError("RESOS_API_KEY is not configured", { status: 500 });
  const token = Buffer.from(`${key}:`).toString("base64");
  return `Basic ${token}`;
}

async function resosFetch(path, { method = "GET", body, query } = {}) {
  let url = `${BASE}${path}`;
  if (query) {
    const qs = new URLSearchParams(query).toString();
    url += `?${qs}`;
  }
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: authHeader(),
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 429) {
    throw new ResosError("resOS rate limit reached", { status: 429, rateLimited: true });
  }

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!res.ok) {
    const msg =
      (data && (data.message || data.error || data.reason)) ||
      `resOS request failed (${res.status})`;
    throw new ResosError(String(msg), { status: res.status, data });
  }
  return data;
}

/**
 * Bookable time slots for a date + party size.
 * GET /bookingFlow/times?date=&people= → array of opening-hour objects,
 * each with availableTimes[] (local restaurant time).
 * Returns { times: string[], openingHourByTime: Map<time, openingHourId> }.
 */
export async function getAvailableTimes({ date, people, onlyBookableOnline = false }) {
  const data = await resosFetch("/bookingFlow/times", {
    query: {
      date,
      people: String(people),
      ...(onlyBookableOnline ? { onlyBookableOnline: "true" } : {}),
    },
  });
  const times = [];
  const openingHourByTime = new Map();
  if (Array.isArray(data)) {
    for (const oh of data) {
      for (const t of oh.availableTimes || []) {
        if (!openingHourByTime.has(t)) {
          openingHourByTime.set(t, oh._id);
          times.push(t);
        }
      }
    }
  }
  times.sort();
  return { times, openingHourByTime };
}

/**
 * The next dates (after `date`) on which `time` is still bookable for this
 * party size. Used for fixed-time group tastings when the asked-for day is
 * full. Checks one day at a time and stops early to stay gentle on resOS.
 */
export async function nextDatesWithTime({ date, time, people, max = 3, lookahead = 10 }) {
  const found = [];
  const d = new Date(`${date}T12:00:00Z`);
  for (let i = 0; i < lookahead && found.length < max; i++) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.toISOString().slice(0, 10);
    try {
      const { openingHourByTime } = await getAvailableTimes({ date: day, people });
      if (openingHourByTime.has(time)) found.push(day);
    } catch (err) {
      if (err instanceof ResosError && err.rateLimited) break;
    }
  }
  return found;
}

/**
 * Is this exact date/time/party bookable? Returns
 * { available, openingHourId, alternativeTimes }.
 */
export async function checkAvailability({ date, time, people }) {
  const { times, openingHourByTime } = await getAvailableTimes({ date, people });
  const available = openingHourByTime.has(time);
  return {
    available,
    openingHourId: available ? openingHourByTime.get(time) : null,
    alternativeTimes: times,
  };
}

/**
 * Create a booking. We let resOS assign the table (same as its own
 * booking widget) by not pinning tableIds. Returns the booking id.
 */
export async function createBooking({
  date,
  time,
  people,
  durationMin,
  openingHourId,
  guest,
  note,
  comment,
  metadata,
  referrer,
  status,
  // Christmas holds pass false: resOS must not email the guest about an
  // unpaid hold. Tastings keep the default (resOS sends its confirmation).
  notifyGuest = true,
  languageCode = "en",
}) {
  const payload = {
    date,
    time,
    people,
    duration: durationMin,
    ...(status ? { status } : {}),
    source: "website",
    languageCode,
    guest: {
      name: guest.name,
      email: guest.email,
      phone: guest.phone,
      notificationEmail: notifyGuest,
      notificationSms: false,
    },
    ...(openingHourId ? { openingHourId } : {}),
    ...(note ? { note } : {}),
    ...(comment ? { comment } : {}),
    ...(metadata ? { metadata } : {}),
    ...(referrer ? { referrer } : {}),
  };
  const id = await resosFetch("/bookings", { method: "POST", body: payload });
  // resOS returns the new booking id as a bare JSON string.
  return typeof id === "string" ? id : id?._id || id?.id || null;
}

/* ------------------------------------------------------------------
   Endpoints used by the Christmas group-dinner flow. Response bodies are
   untyped in the resOS spec, so callers log unexpected shapes instead of
   assuming fields.
   ------------------------------------------------------------------ */

/**
 * Tables free for the WHOLE stay. fromDateTime/toDateTime are UTC ISO.
 * GET /bookingFlow/availableTables?people&fromDateTime&toDateTime
 * Returns { ok, count, raw } — ok=false only when resOS clearly says
 * "nothing free" (empty array); an unknown shape is reported, not guessed.
 */
export async function getAvailableTables({ people, fromDateTime, toDateTime }) {
  const data = await resosFetch("/bookingFlow/availableTables", {
    query: { people: String(people), fromDateTime, toDateTime },
  });
  if (Array.isArray(data)) return { ok: data.length > 0, count: data.length, known: true };
  const arr = data && (data.tables || data.availableTables);
  if (Array.isArray(arr)) return { ok: arr.length > 0, count: arr.length, known: true };
  return { ok: true, count: null, known: false, raw: data };
}

/** PUT /bookings/{id} — partial update (status, note). */
export async function updateBooking(id, patch) {
  return resosFetch(`/bookings/${encodeURIComponent(id)}`, { method: "PUT", body: patch });
}

/** PUT /bookings/{id}/cancel — releases the seats. */
export async function cancelBooking(id) {
  return resosFetch(`/bookings/${encodeURIComponent(id)}/cancel`, { method: "PUT", body: {} });
}

/** POST /bookings/{id}/restaurantNote — staff-only note. */
export async function addRestaurantNote(id, text) {
  return resosFetch(`/bookings/${encodeURIComponent(id)}/restaurantNote`, {
    method: "POST",
    body: { text },
  });
}

/** POST /bookings/{id}/comment — with sendNotification, resOS emails the guest. */
export async function addGuestComment(id, text, { sendNotification = true } = {}) {
  return resosFetch(`/bookings/${encodeURIComponent(id)}/comment`, {
    method: "POST",
    body: { text, sendNotification },
  });
}

export { TZ };
