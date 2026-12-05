/* ------------------------------------------------------------------
   POST /api/christmas-release   Body: { h: <resOS booking id> }

   Called by the page when the guest comes back from Stripe via
   "cancel". Without it their own hold would block the seats for 30 min
   and a retry for the last tables would fail. Stripe decides: the
   session is expired first, and a paid / completing one is never
   released. Always answers { ok:true } (no information leak).
   ------------------------------------------------------------------ */

import Stripe from "stripe";
import { json, preflight, pickOrigin, isDisallowedOrigin, getClientIp, rateLimit } from "../lib/http.mjs";
import { getHold, releaseChristmas } from "../lib/christmas.mjs";

export default async (req, context) => {
  const origin = pickOrigin(req);
  if (req.method === "OPTIONS") return preflight(origin);
  if (req.method !== "POST") return json({ error: "Method not allowed." }, { status: 405, origin });
  if (isDisallowedOrigin(req)) return json({ error: "Forbidden." }, { status: 403, origin });
  const rl = rateLimit(getClientIp(req, context), { max: 10, windowMs: 60_000 });
  if (!rl.ok) return json({ ok: true }, { origin });

  let h;
  try { h = (await req.json())?.h; } catch { return json({ ok: true }, { origin }); }
  if (typeof h !== "string" || !/^[A-Za-z0-9_-]{6,64}$/.test(h) || !process.env.STRIPE_SECRET_KEY) {
    return json({ ok: true }, { origin });
  }

  try {
    const rec = await getHold(h);
    if (!rec || rec.status !== "held" || !rec.checkoutSessionId) return json({ ok: true }, { origin });
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    let session = await stripe.checkout.sessions.retrieve(rec.checkoutSessionId);
    if (session.status === "open") session = await stripe.checkout.sessions.expire(session.id);
    if (session.status === "expired" && session.payment_status !== "paid") {
      await releaseChristmas(h, "guest-cancelled");
    }
  } catch (err) {
    console.error(`[christmas-release] ${h}:`, err?.message);
  }
  return json({ ok: true }, { origin });
};
