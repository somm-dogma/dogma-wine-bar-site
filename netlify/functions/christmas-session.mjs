/* ------------------------------------------------------------------
   POST /api/christmas-session   Body: { s: "cs_..." }
   → { date, time, pax, tier, total, email, paid }

   Feeds the thank-you page. Reads the Stripe session server-side and
   returns only what that page shows. Session ids are unguessable and
   only ever reach the guest who paid (Stripe success_url).
   ------------------------------------------------------------------ */

import Stripe from "stripe";
import { json, preflight, pickOrigin, isDisallowedOrigin, getClientIp, rateLimit } from "../lib/http.mjs";

export default async (req, context) => {
  const origin = pickOrigin(req);
  if (req.method === "OPTIONS") return preflight(origin);
  if (req.method !== "POST") return json({ error: "Method not allowed." }, { status: 405, origin });
  if (isDisallowedOrigin(req)) return json({ error: "Forbidden." }, { status: 403, origin });
  const rl = rateLimit(getClientIp(req, context), { max: 20, windowMs: 60_000 });
  if (!rl.ok) return json({ error: "Too many requests." }, { status: 429, origin });
  if (!process.env.STRIPE_SECRET_KEY) return json({ error: "Not configured." }, { status: 500, origin });

  let s;
  try { s = (await req.json())?.s; } catch { return json({ error: "Invalid request." }, { status: 400, origin }); }
  if (typeof s !== "string" || !/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(s)) {
    return json({ error: "Invalid session." }, { status: 400, origin });
  }

  try {
    const session = await new Stripe(process.env.STRIPE_SECRET_KEY).checkout.sessions.retrieve(s);
    const m = session.metadata || {};
    if (m.kind !== "christmas") return json({ error: "Not found." }, { status: 404, origin });
    return json({
      date: m.date, time: m.time, pax: Number(m.pax), tier: m.tier,
      total: (session.amount_total ?? 0) / 100,
      email: session.customer_details?.email || session.customer_email || "",
      paid: session.payment_status === "paid",
    }, { origin });
  } catch (err) {
    console.error("[christmas-session]", err?.message);
    return json({ error: "Not found." }, { status: 404, origin });
  }
};
