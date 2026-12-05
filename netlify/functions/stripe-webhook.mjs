/* ------------------------------------------------------------------
   POST /.netlify/functions/stripe-webhook   (set this URL in Stripe)
   Stripe → us, on `checkout.session.completed`.

   Verifies the Stripe signature, then creates the resOS booking for
   the now-paid session. Idempotent (won't double-book on retries).
   If the slot was lost between payment and here, the charge is
   refunded automatically so nobody pays without a table.

   Needs env: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, RESOS_API_KEY.
   ------------------------------------------------------------------ */

import Stripe from "stripe";
import { createBooking, checkAvailability } from "../lib/resos.mjs";
import { getTasting } from "../lib/tastings.mjs";
import { notifyTelegram, esc } from "../lib/notify.mjs";
import { getCaseCategory } from "../lib/cases.mjs";
import { confirmChristmas, releaseChristmas, seenEvent, markEvent } from "../lib/christmas.mjs";

/* Jantar de Natal: the seats are already HELD in resOS (see
   christmas-checkout.mjs), so the webhook confirms or releases that hold.
   Idempotent by Stripe event id + per-step flags in the hold record.
   On a resOS failure it answers 500 so Stripe retries (up to 3 days);
   the sweeper is the second safety net. */
const CHRISTMAS_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
]);

async function handleChristmas(stripe, event) {
  const session = event.data.object;
  const bookingId = session.metadata?.resosBookingId || "";
  try {
    if (await seenEvent(event.id)) return new Response("already-processed", { status: 200 });
    console.log(`[stripe-webhook] christmas ${event.type} ${event.id} resOS ${bookingId}`);

    if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") {
      if (bookingId) await releaseChristmas(bookingId, event.type);
    } else if (session.payment_status === "paid") {
      await confirmChristmas(stripe, session);
    }
    // completed + unpaid = async method still settling → wait for the next event.

    await markEvent(event.id);
    return new Response("ok", { status: 200 });
  } catch (err) {
    console.error(`[stripe-webhook] christmas ${event.type} failed for resOS ${bookingId}:`, err?.message, err?.data ? JSON.stringify(err.data).slice(0, 300) : "");
    await notifyTelegram(
      `⚠️ <b>Natal webhook error</b> (${esc(event.type)}) — Stripe will retry\n` +
        `resOS <code>${esc(bookingId)}</code> · session ${esc(session.id)}\nError: ${esc(err?.message)}`
    ).catch(() => {});
    return new Response("retry", { status: 500 });
  }
}

export default async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const sig = req.headers.get("stripe-signature");
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!sig || !secret || !stripeKey) {
    console.error("[stripe-webhook] missing signature or env");
    return new Response("Webhook not configured", { status: 500 });
  }

  const stripe = new Stripe(stripeKey);
  const raw = await req.text(); // raw body required for signature verification

  let event;
  try {
    event = stripe.webhooks.constructEvent(raw, sig, secret);
  } catch (err) {
    console.error("[stripe-webhook] bad signature:", err?.message);
    return new Response("Invalid signature", { status: 400 });
  }

  const obj = event.data?.object;
  if (CHRISTMAS_EVENTS.has(event.type) && obj?.metadata?.kind === "christmas") {
    return handleChristmas(stripe, event);
  }

  if (event.type !== "checkout.session.completed") {
    return new Response("ignored", { status: 200 });
  }

  const session = event.data.object;
  const m = session.metadata || {};

  if (session.payment_status !== "paid") {
    return new Response("ok", { status: 200 });
  }

  const piId = typeof session.payment_intent === "string" ? session.payment_intent : null;

  // ── Signature Case order ───────────────────────────────────────────────────
  if (m.kind === "case") {
    try {
      // Idempotency: skip if already processed.
      let pi = null;
      if (piId) {
        pi = await stripe.paymentIntents.retrieve(piId);
        if (pi.metadata?.caseOrderId) return new Response("already-processed", { status: 200 });
      }

      const category = getCaseCategory(m.categorySlug);
      const bottles  = parseInt(m.bottles, 10);
      const wineCents = Math.round((category?.pricePerBottle ?? 0) * bottles * 100);
      const shipCents = Math.round(parseFloat(m.shippingEur ?? "0") * 100);
      const total = `€${((session.amount_total ?? (wineCents + shipCents)) / 100).toFixed(2)}`;
      const guestEmail = session.customer_details?.email || session.customer_email || "";

      if (piId) {
        await stripe.paymentIntents.update(piId, {
          metadata: { ...(pi?.metadata || {}), caseOrderId: session.id },
        });
      }

      await notifyTelegram(
        `📦 <b>New Signature Case order</b>\n` +
          `${esc(m.categoryName)} · ${esc(m.bottles)} bottles\n` +
          `📍 Destination: ${esc(m.countryCode)}\n` +
          `💶 ${total} total (wines + shipping)\n` +
          `👤 ${esc(m.name)}${m.lang === "pt" ? " · 🇵🇹 booked in Portuguese" : ""}\n` +
          `📧 ${esc(guestEmail)} · 📞 ${esc(m.phone)}\n` +
          (m.comment ? `💬 ${esc(m.comment)}\n` : "") +
          `🔑 Stripe session: ${esc(session.id)}`
      );
      console.log(`[stripe-webhook] case order processed for session ${session.id}`);
      return new Response("case-received", { status: 200 });
    } catch (err) {
      console.error(`[stripe-webhook] case order failed for session ${session.id}:`, err?.message);
      await notifyTelegram(
        `⚠️ <b>Case order webhook FAILED</b>\n` +
          `Session ${esc(session.id)} — check Stripe dashboard\n` +
          `Error: ${esc(err?.message)}`
      ).catch(() => {});
      return new Response("error-handled", { status: 200 });
    }
  }

  // ── Tasting booking ───────────────────────────────────────────────────────
  if (m.kind !== "tasting") return new Response("ok", { status: 200 });

  try {
    // Idempotency: if we already booked this payment, stop.
    let pi = null;
    if (piId) {
      pi = await stripe.paymentIntents.retrieve(piId);
      if (pi.metadata?.resosBookingId) {
        return new Response("already-booked", { status: 200 });
      }
    }

    const people = parseInt(m.people, 10);
    const tasting = getTasting(m.tastingType);
    const extra = m.upgrade === "1" ? ` + ${tasting?.upgrade?.label || "upgrade"}` : "";

    // Re-check the slot is still free now that payment cleared (guards the rare
    // race where the last table was taken during checkout).
    const avail = await checkAvailability({ date: m.date, time: m.time, people });
    const amount = `€${(session.amount_total / 100).toFixed(2)}`;
    const guestEmail = session.customer_details?.email || session.customer_email || m.email;

    if (!avail.available) {
      if (piId) await stripe.refunds.create({ payment_intent: piId });
      console.error(`[stripe-webhook] slot lost after payment; refunded session ${session.id}`);
      await notifyTelegram(
        `⚠️ <b>Tasting payment refunded</b> — slot no longer available\n` +
          `${esc(m.label)} · ${people} guest(s)\n📅 ${esc(m.date)} at ${esc(m.time)}\n` +
          `👤 ${esc(m.name)} · 📞 ${esc(m.phone)}\n💶 ${amount} refunded`
      );
      return new Response("refunded", { status: 200 });
    }

    const bookingId = await createBooking({
      date: m.date,
      time: m.time,
      people,
      durationMin: tasting?.durationMin || 120,
      openingHourId: avail.openingHourId || m.openingHourId || null,
      guest: {
        name: m.name,
        email: session.customer_details?.email || session.customer_email,
        phone: m.phone,
      },
      note: `Tasting: ${m.label}${extra} — ${people} guest(s) · paid ${amount} via Stripe`,
      metadata: { source: "website-tasting", tastingType: m.tastingType, stripeSessionId: session.id },
      // resOS accepts "request" (pending) or "approved" (confirmed) on insert —
      // "confirmed" is rejected. Paid bookings go straight in as approved.
      status: "approved",
    });

    // Mark as processed so retries don't double-book.
    if (piId) {
      await stripe.paymentIntents.update(piId, {
        metadata: { ...(pi?.metadata || {}), resosBookingId: bookingId || "created" },
      });
    }

    console.log(`[stripe-webhook] resOS booking ${bookingId} created for session ${session.id}`);
    await notifyTelegram(
      `🍷 <b>New tasting booking</b>\n` +
        `${esc(m.label)}${esc(extra)} · ${people} guest(s)\n📅 ${esc(m.date)} at ${esc(m.time)}\n` +
        `👤 ${esc(m.name)}${m.lang === "pt" ? " · 🇵🇹 booked in Portuguese" : ""}\n📧 ${esc(guestEmail)} · 📞 ${esc(m.phone)}\n` +
        `💶 ${amount} paid · resOS <code>${esc(bookingId)}</code>`
    );
    return new Response("booked", { status: 200 });
  } catch (err) {
    console.error(
      `[stripe-webhook] booking failed for session ${session.id}:`,
      err?.message,
      err?.data ? JSON.stringify(err.data) : ""
    );
    // Don't leave the customer charged with no booking.
    let refunded = false;
    try {
      if (piId) {
        await stripe.refunds.create({ payment_intent: piId });
        refunded = true;
      }
    } catch (refundErr) {
      console.error("[stripe-webhook] refund also failed:", refundErr?.message);
    }
    await notifyTelegram(
      `⚠️ <b>Tasting booking FAILED after payment</b>\n` +
        `${esc(m.label)} · ${esc(m.people)} guest(s)\n📅 ${esc(m.date)} at ${esc(m.time)}\n` +
        `👤 ${esc(m.name)} · 📞 ${esc(m.phone)}\n` +
        `${refunded ? "💶 auto-refunded" : "❗️ refund FAILED — check Stripe"} · please follow up`
    );
    // Return 200 so Stripe doesn't retry into duplicate side-effects; handled + logged.
    return new Response("error-handled", { status: 200 });
  }
};
