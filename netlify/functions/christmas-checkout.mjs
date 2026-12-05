/* ------------------------------------------------------------------
   POST /api/christmas-checkout
   Body: { date, time, pax, tier, name, email, phone, company, nif,
           allergies, notes, consent, botField, lang }
   → { url }                         Stripe Checkout to redirect to
   → { available:false, slots }      seats gone meanwhile (no hold made)

   Order matters — the seats are HELD in resOS before any payment, so two
   groups can never pay for the same tables:
     1. re-validate everything (never trust pax/tier/price from the client)
     2. re-check resOS: /times (slot) + /availableTables (whole 90 min)
     3. POST /bookings  → hold, flagged AWAITING PAYMENT, no guest email
     4. record the hold (Netlify Blobs) for the sweeper
     5. Stripe Checkout, 100 %, expires in ~31 min (Stripe minimum is 30)
   If step 5 fails the hold is cancelled on the spot.
   ------------------------------------------------------------------ */

import Stripe from "stripe";
import {
  json, preflight, pickOrigin, isDisallowedOrigin, getClientIp, rateLimit,
  isNonEmptyString, isValidEmail, isValidPhone, normalizePhone, clampInt,
} from "../lib/http.mjs";
import {
  getAvailableTimes, getAvailableTables, createBooking, cancelBooking, ResosError,
} from "../lib/resos.mjs";
import {
  CHRISTMAS, getTier, isServiceDate, isSlotAllowed, isValidPax, isValidNif,
  lisbonToEpoch, lisbonHHMM, saveHold, releaseChristmas,
} from "../lib/christmas.mjs";
import { pickLang, stripeLocale, langPath } from "../lib/lang.mjs";

const SITE = process.env.URL || "https://dogmawinebar.com";
const optional = (v, max) => v == null || v === "" || (typeof v === "string" && v.length <= max);
const clean = (v) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "");

export default async (req, context) => {
  const origin = pickOrigin(req);
  if (req.method === "OPTIONS") return preflight(origin);
  if (req.method !== "POST") return json({ error: "Method not allowed." }, { status: 405, origin });
  if (isDisallowedOrigin(req)) return json({ error: "Forbidden." }, { status: 403, origin });

  const rl = rateLimit(getClientIp(req, context), { max: 6, windowMs: 60_000 });
  if (!rl.ok) return json({ error: "Too many requests — please slow down." }, { status: 429, origin });

  if (!process.env.STRIPE_SECRET_KEY) {
    console.error("[christmas-checkout] STRIPE_SECRET_KEY missing");
    return json({ error: "Payment is not configured yet." }, { status: 500, origin });
  }

  let body;
  try { body = await req.json(); } catch { return json({ error: "Invalid request." }, { status: 400, origin }); }
  const b = body || {};
  if (b.botField) return json({ error: "Invalid submission." }, { status: 400, origin });

  const lang = pickLang(b.lang);
  const pax = clampInt(b.pax);
  const tier = getTier(b.tier);
  const { date, time } = b;

  // ── 1. validate ────────────────────────────────────────────────────────────
  const fields = [];
  if (!isServiceDate(date)) fields.push("date");
  if (!isSlotAllowed(date, time)) fields.push("time");
  if (!isValidPax(pax)) fields.push("pax");
  if (!tier) fields.push("tier");
  if (!isNonEmptyString(b.name, 120)) fields.push("name");
  if (!isValidEmail(b.email)) fields.push("email");
  if (!isValidPhone(b.phone)) fields.push("phone");
  if (!optional(b.company, 120)) fields.push("company");
  if (!optional(b.nif, 20) || (b.nif && !isValidNif(b.nif))) fields.push("nif");
  if (!optional(b.allergies, 800)) fields.push("allergies");
  if (!optional(b.notes, 800)) fields.push("notes");
  if (b.consent !== true) fields.push("consent");
  if (fields.length) {
    console.warn("[christmas-checkout] rejected fields:", fields.join(","));
    return json({ error: "Please check the form and try again.", fields }, { status: 400, origin });
  }

  const name = clean(b.name);
  const phone = normalizePhone(b.phone);
  const company = clean(b.company);
  const nif = clean(b.nif).replace(/\s/g, "").toUpperCase();
  const allergies = typeof b.allergies === "string" ? b.allergies.trim() : "";
  const notes = typeof b.notes === "string" ? b.notes.trim() : "";

  let bookingId = null;
  try {
    // ── 2. re-check availability ─────────────────────────────────────────────
    const { times, openingHourByTime } = await getAvailableTimes({ date, people: pax, onlyBookableOnline: true });
    const freshSlots = () => CHRISTMAS.slots.filter((s) => times.includes(s) && isSlotAllowed(date, s));
    if (!openingHourByTime.has(time)) {
      console.log(`[christmas-checkout] ${date} ${time} ${pax}pax no longer in /times`);
      return json({ available: false, slots: freshSlots() }, { origin });
    }
    const start = lisbonToEpoch(date, time);
    const end = start + CHRISTMAS.durationMinutes * 60_000;
    const tables = await getAvailableTables({
      people: pax,
      fromDateTime: new Date(start).toISOString(),
      toDateTime: new Date(end).toISOString(),
    });
    if (!tables.known) console.warn("[christmas-checkout] availableTables: unexpected shape", JSON.stringify(tables.raw)?.slice(0, 300));
    if (!tables.ok) {
      console.log(`[christmas-checkout] ${date} ${time} ${pax}pax no tables for full ${CHRISTMAS.durationMinutes} min`);
      return json({ available: false, slots: freshSlots().filter((s) => s !== time) }, { origin });
    }

    // ── 3. hold the seats ────────────────────────────────────────────────────
    const now = Date.now();
    const expiresAt = Math.floor(now / 1000) + 31 * 60; // Stripe minimum is 30 min
    const holdUntil = lisbonHHMM(expiresAt * 1000);
    const comment = [
      allergies && `Alergias/restrições: ${allergies}`,
      notes && `Notas: ${notes}`,
    ].filter(Boolean).join("\n");

    try {
      bookingId = await createBooking({
        date, time, people: pax,
        durationMin: CHRISTMAS.durationMinutes,
        openingHourId: openingHourByTime.get(time) || null,
        guest: { name, email: b.email.trim(), phone },
        note: `AWAITING PAYMENT until ${holdUntil} · Natal · ${tier.name.en} · ${pax} pax`,
        ...(comment ? { comment } : {}),
        metadata: { source: "website-christmas", tier: tier.id },
        // Blocks capacity for sure (a "request" may not). The note above makes the
        // unpaid state obvious in resOS until the webhook clears it.
        status: "approved",
        notifyGuest: false,
        languageCode: lang,
      });
    } catch (err) {
      // resOS refused (capacity, opening hours, party size) — never forceInsert.
      if (err instanceof ResosError && !err.rateLimited && err.status >= 400 && err.status < 500) {
        console.log(`[christmas-checkout] resOS refused hold ${date} ${time} ${pax}pax: ${err.message}`);
        return json({ available: false, slots: freshSlots().filter((s) => s !== time) }, { origin });
      }
      throw err;
    }
    if (!bookingId) throw new Error("resOS returned no booking id");
    console.log(`[christmas-checkout] hold ${bookingId} created ${date} ${time} ${pax}pax ${tier.id}`);

    // ── 4. record the hold ───────────────────────────────────────────────────
    const rec = { bookingId, createdAt: now, checkoutSessionId: null, status: "held", date, time, pax, tier: tier.id };
    await saveHold(rec);

    // ── 5. Stripe Checkout ───────────────────────────────────────────────────
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const tierName = tier.name[lang];
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      locale: stripeLocale(lang),
      customer_email: b.email.trim(),
      // Card covers Apple Pay / Google Pay. MB WAY only once it is enabled on the
      // Stripe account. Never Multibanco: a voucher outlives the 30-min hold.
      payment_method_types: process.env.STRIPE_CHRISTMAS_MBWAY === "1" ? ["card", "mb_way"] : ["card"],
      expires_at: expiresAt,
      line_items: [{
        quantity: pax,
        price_data: {
          currency: CHRISTMAS.currency,
          unit_amount: Math.round(tier.price * 100), // server table, never the client
          product_data: {
            name: lang === "pt" ? `Jantar de Natal — ${tierName}` : `Christmas Dinner — ${tierName}`,
            description: lang === "pt" ? `${date} às ${time} · ${pax} pessoas` : `${date} at ${time} · ${pax} guests`,
          },
        },
      }],
      metadata: {
        kind: "christmas",
        resosBookingId: bookingId,
        date, time, pax: String(pax), tier: tier.id,
        name, phone,
        company: company.slice(0, 120),
        nif,
        lang,
      },
      payment_intent_data: {
        metadata: { kind: "christmas", resosBookingId: bookingId, date, time, pax: String(pax), tier: tier.id, company: company.slice(0, 120), nif },
      },
      success_url: `${SITE}${langPath(lang, "christmasThanks")}?s={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE}${langPath(lang, "christmas")}?canceled=1&h=${encodeURIComponent(bookingId)}#reservar`,
    });

    await saveHold({ ...rec, checkoutSessionId: session.id });
    console.log(`[christmas-checkout] hold ${bookingId} → session ${session.id}`);
    return json({ url: session.url }, { origin });
  } catch (err) {
    console.error(`[christmas-checkout] failed (hold ${bookingId || "none"}):`, err?.message, err?.data ? JSON.stringify(err.data).slice(0, 300) : "");
    if (bookingId) {
      try { await releaseChristmas(bookingId, "checkout-failed"); }
      catch (e) {
        console.error(`[christmas-checkout] could not release ${bookingId}:`, e?.message);
        try { await cancelBooking(bookingId); } catch {}
      }
    }
    if (err instanceof ResosError && err.rateLimited) {
      return json({ error: "We're handling a lot of bookings right now — please try again in a moment." }, { status: 503, origin });
    }
    return json({ error: "Could not start checkout. Please try again." }, { status: 502, origin });
  }
};
