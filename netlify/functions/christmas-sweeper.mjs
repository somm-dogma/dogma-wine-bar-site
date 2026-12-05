/* ------------------------------------------------------------------
   Scheduled safety net (every 10 min) for Jantar de Natal holds.

   resOS webhooks are "not live yet" and a Stripe webhook can be missed,
   so this re-reads every open hold and asks STRIPE (source of truth):
     paid                  → run the confirm flow (webhook was missed)
     open, past expiry     → expire the session, then release the hold
     expired / no session  → release the hold (seats back on sale)
     complete but unpaid   → async method (MB WAY) still settling: wait,
                             release only after 2 h
   Holds younger than holdMinutes + 10 are left alone.
   ------------------------------------------------------------------ */

import Stripe from "stripe";
import { CHRISTMAS, listHeld, saveHold, confirmChristmas, releaseChristmas } from "../lib/christmas.mjs";
import { notifyTelegram, esc } from "../lib/notify.mjs";

export const config = { schedule: "*/10 * * * *" };

const GRACE_MS = (CHRISTMAS.holdMinutes + 10) * 60_000;
const ASYNC_MAX_MS = 2 * 3600_000;

export default async () => {
  if (!process.env.STRIPE_SECRET_KEY) {
    console.error("[christmas-sweeper] STRIPE_SECRET_KEY missing");
    return new Response("not configured", { status: 500 });
  }
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const now = Date.now();
  const held = await listHeld();
  let released = 0, confirmed = 0, waiting = 0;

  for (const rec of held) {
    const age = now - (rec.createdAt || 0);
    if (age < GRACE_MS) { waiting++; continue; }
    try {
      if (!rec.checkoutSessionId) {
        // Function died between the hold and Stripe: nobody can pay this.
        await releaseChristmas(rec.bookingId, "no-session");
        released++;
        continue;
      }
      let session = await stripe.checkout.sessions.retrieve(rec.checkoutSessionId);
      if (session.payment_status === "paid") {
        await confirmChristmas(stripe, session);
        confirmed++;
        continue;
      }
      if (session.status === "open") {
        session = await stripe.checkout.sessions.expire(session.id);
      }
      if (session.status === "complete" && age < ASYNC_MAX_MS) { waiting++; continue; }
      await releaseChristmas(rec.bookingId, `sweeper:${session.status}/${session.payment_status}`);
      released++;
    } catch (err) {
      console.error(`[christmas-sweeper] ${rec.bookingId}:`, err?.message);
      if (age > ASYNC_MAX_MS && !rec.alerted) {
        await saveHold({ ...rec, alerted: true }).catch(() => {});
        await notifyTelegram(
          `⚠️ <b>Natal hold stuck</b> — resOS <code>${esc(rec.bookingId)}</code> · ${esc(rec.date)} ${esc(rec.time)} · ${esc(rec.pax)} pax\n` +
            `Could not confirm or release automatically: ${esc(err?.message)}. Check Stripe + resOS.`
        );
      }
    }
  }
  console.log(`[christmas-sweeper] held=${held.length} released=${released} confirmed=${confirmed} waiting=${waiting}`);
  return new Response("ok", { status: 200 });
};
