/* ------------------------------------------------------------------
   Jantar de Natal — server rules + hold lifecycle.

   Config (prices, dates, slots, policy) is imported from the single
   shared file src/data/christmas.ts (esbuild bundles the TS). Anything
   the browser sends is re-validated here; the price comes from `tiers`.

   Lifecycle of one attempt (one hold per attempt):
     held     → resOS booking exists, flagged AWAITING PAYMENT; Stripe
                session open (expires after ~31 min)
     paid     → webhook: booking confirmed, notes + guest email sent
     released → session expired / failed / abandoned: booking cancelled

   State lives in Netlify Blobs (store "christmas"):
     held/<bookingId>  active holds (the sweeper only scans this prefix)
     done/<bookingId>  finished attempts (audit trail)
     event/<eventId>   processed Stripe events (webhook idempotency)
   ------------------------------------------------------------------ */

import { getStore } from "@netlify/blobs";
import {
  CHRISTMAS,
  CHRISTMAS_CONTACT,
  getTier,
  policyText,
} from "../../src/data/christmas.ts";
import {
  updateBooking,
  cancelBooking,
  addRestaurantNote,
  addGuestComment,
} from "./resos.mjs";
import { notifyTelegram, esc } from "./notify.mjs";
import { isValidDate, isValidTime } from "./http.mjs";

export { CHRISTMAS, CHRISTMAS_CONTACT, getTier };

const TZ = "Europe/Lisbon";

// --- time ------------------------------------------------------------------

/** Lisbon offset (ms) at a given instant. */
function lisbonOffsetMs(utcMs) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: TZ, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date(utcMs)).map((p) => [p.type, p.value])
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - utcMs;
}

/** "2026-12-20" + "18:30" (Lisbon wall time) → epoch ms. */
export function lisbonToEpoch(date, time) {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  return guess - lisbonOffsetMs(guess - lisbonOffsetMs(guess));
}

/** epoch ms → "HH:MM" in Lisbon. */
export function lisbonHHMM(ms) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .format(new Date(ms));
}

/** Date is inside the service window and on a service weekday. */
export function isServiceDate(date) {
  if (!isValidDate(date)) return false;
  const { from, to, weekdays } = CHRISTMAS.serviceDates;
  if (date < from || date > to) return false;
  const wd = new Date(`${date}T12:00:00Z`).getUTCDay();
  return weekdays.includes(wd);
}

/** Slot is one of ours AND starts at least minLeadHours from now. */
export function isSlotAllowed(date, time, now = Date.now()) {
  if (!isValidTime(time) || !CHRISTMAS.slots.includes(time)) return false;
  return lisbonToEpoch(date, time) - now >= CHRISTMAS.minLeadHours * 3600_000;
}

export function isValidPax(n) {
  return Number.isInteger(n) && n >= CHRISTMAS.minPax && n <= CHRISTMAS.maxPax;
}

/** Portuguese NIF (9 digits, mod-11 check) or an EU VAT id (e.g. ES B12345678). */
export function isValidNif(v) {
  const s = String(v).replace(/\s/g, "").toUpperCase();
  const pt = s.replace(/^PT/, "");
  if (/^\d{9}$/.test(pt)) {
    if (!/^[1-35-9]/.test(pt)) return false;
    let sum = 0;
    for (let i = 0; i < 8; i++) sum += Number(pt[i]) * (9 - i);
    const check = 11 - (sum % 11);
    return Number(pt[8]) === (check >= 10 ? 0 : check);
  }
  return /^[A-Z]{2}[A-Z0-9]{2,13}$/.test(s);
}

// --- hold store -------------------------------------------------------------

function store() {
  return getStore({ name: "christmas", consistency: "strong" });
}

export async function saveHold(rec) {
  await store().setJSON(`held/${rec.bookingId}`, rec);
}

export async function getHold(bookingId) {
  return (
    (await store().get(`held/${bookingId}`, { type: "json" })) ||
    (await store().get(`done/${bookingId}`, { type: "json" }))
  );
}

async function finishHold(rec, patch) {
  const s = store();
  await s.setJSON(`done/${rec.bookingId}`, { ...rec, ...patch, finishedAt: Date.now() });
  await s.delete(`held/${rec.bookingId}`);
}

export async function listHeld() {
  const s = store();
  const { blobs } = await s.list({ prefix: "held/" });
  const out = [];
  for (const b of blobs) {
    const rec = await s.get(b.key, { type: "json" });
    if (rec) out.push(rec);
  }
  return out;
}

export async function seenEvent(id) {
  return Boolean(await store().get(`event/${id}`));
}
export async function markEvent(id) {
  await store().set(`event/${id}`, String(Date.now()));
}

// --- confirm / release ------------------------------------------------------

const euroFmt = (cents) => `${(cents / 100).toFixed(2).replace(/\.00$/, "")} €`;

function confirmationText(m, amountCents) {
  const lang = m.lang === "en" ? "en" : "pt";
  const tier = getTier(m.tier);
  const tierName = tier ? tier.name[lang] : m.tier;
  const head =
    lang === "pt"
      ? `Jantar de Natal confirmado — pagamento recebido.\n` +
        `${m.date} às ${m.time} · ${m.pax} pessoas · ${tierName} · ${euroFmt(amountCents)} pagos.\n` +
        `Menu único, sem alternativa vegetariana. As alergias que nos indicou foram registadas.\n` +
        `Até breve, à nossa mesa. — Dogma Wine Bar`
      : `Christmas Dinner confirmed — payment received.\n` +
        `${m.date} at ${m.time} · ${m.pax} guests · ${tierName} · ${euroFmt(amountCents)} paid.\n` +
        `Single set menu, no vegetarian alternative. The allergies you gave us have been recorded.\n` +
        `See you at our table. — Dogma Wine Bar`;
  return `${head}\n\n${policyText(lang)}`;
}

/**
 * Paid session → confirm the held booking. Safe to call more than once:
 * every step is skipped if the hold record says it is already done.
 * Throws on a resOS failure so the webhook answers 500 and Stripe retries.
 */
export async function confirmChristmas(stripe, session) {
  const m = session.metadata || {};
  const bookingId = m.resosBookingId;
  if (!bookingId) throw new Error("session has no resosBookingId");

  const rec = (await getHold(bookingId)) || { bookingId, createdAt: null, checkoutSessionId: session.id };
  if (rec.status === "paid") return { already: true };
  const steps = rec.steps || {};
  const amount = session.amount_total ?? 0;
  const pi = typeof session.payment_intent === "string" ? session.payment_intent : "";
  const tier = getTier(m.tier);
  const tierEn = tier ? tier.name.en : m.tier;

  console.log(`[christmas] confirm ${bookingId} session ${session.id}`);

  if (rec.status === "released") {
    // The hold was already given back (should not happen: the sweeper checks
    // Stripe first). Money is in, seats may be gone → a human must decide.
    await notifyTelegram(
      `⚠️ <b>Natal PAID after hold was released</b>\nresOS <code>${esc(bookingId)}</code> · ${esc(m.date)} ${esc(m.time)} · ${esc(m.pax)} pax\n` +
        `💶 ${euroFmt(amount)} · ${esc(pi)}\nRe-instate the booking in resOS or refund in Stripe.`
    );
    await finishHold(rec, { status: "paid-orphan", paidAt: Date.now() });
    return { orphan: true };
  }

  if (!steps.updated) {
    await updateBooking(bookingId, {
      status: "approved",
      note: `Natal · ${tierEn} · ${m.pax} pax · PAGO`,
    });
    steps.updated = true;
    await saveHold({ ...rec, steps });
    console.log(`[christmas] ${bookingId} status/note updated`);
  }
  if (!steps.note) {
    const nif = m.nif ? ` · NIF ${m.nif}` : "";
    const company = m.company ? ` · ${m.company}` : "";
    await addRestaurantNote(bookingId, `PAGO 100% · ${euroFmt(amount)} · ${pi} · ${tierEn}${company}${nif}`);
    steps.note = true;
    await saveHold({ ...rec, steps });
    console.log(`[christmas] ${bookingId} restaurant note added`);
  }
  if (!steps.comment) {
    await addGuestComment(bookingId, confirmationText(m, amount), { sendNotification: true });
    steps.comment = true;
    await saveHold({ ...rec, steps });
    console.log(`[christmas] ${bookingId} guest confirmation sent`);
  }

  if (pi) {
    try {
      const intent = await stripe.paymentIntents.retrieve(pi);
      await stripe.paymentIntents.update(pi, { metadata: { ...(intent.metadata || {}), resosBookingId: bookingId } });
    } catch (e) {
      console.error(`[christmas] ${bookingId} PI metadata update failed:`, e?.message);
    }
  }

  await finishHold(rec, { status: "paid", steps, paidAt: Date.now(), amount, paymentIntent: pi });

  const email = session.customer_details?.email || session.customer_email || "";
  await notifyTelegram(
    `🎄 <b>Jantar de Natal — PAGO</b>\n` +
      `${esc(tierEn)} · ${esc(m.pax)} pax\n📅 ${esc(m.date)} às ${esc(m.time)}\n` +
      `👤 ${esc(m.name)}${m.company ? ` · 🏢 ${esc(m.company)}` : ""}${m.nif ? ` · NIF ${esc(m.nif)}` : ""}\n` +
      `📧 ${esc(email)} · 📞 ${esc(m.phone)}\n` +
      `💶 ${euroFmt(amount)} · resOS <code>${esc(bookingId)}</code>\n` +
      `🧾 Fatura: emitir no Vendus`
  );
  return { confirmed: true };
}

/** Expired / failed / abandoned → cancel the hold. Never touches a paid one. */
export async function releaseChristmas(bookingId, reason) {
  const rec = await getHold(bookingId);
  if (rec && (rec.status === "paid" || rec.status === "released")) return { skipped: rec.status };
  await cancelBooking(bookingId);
  console.log(`[christmas] ${bookingId} hold cancelled (${reason})`);
  if (rec) await finishHold(rec, { status: "released", reason });
  return { released: true };
}
