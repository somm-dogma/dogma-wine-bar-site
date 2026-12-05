/* ------------------------------------------------------------------
   POST /api/christmas-availability
   Body: { date, pax, botField }
   → { slots: string[] }   start times bookable for the whole group

   Offers only times that are (a) in CHRISTMAS.slots, (b) returned by
   resOS /bookingFlow/times for this party size with onlyBookableOnline,
   and (c) at least minLeadHours away. Empty → the UI shows the
   friendly "sem disponibilidade" message. No hold, no payment here.
   ------------------------------------------------------------------ */

import {
  json, preflight, pickOrigin, isDisallowedOrigin, getClientIp, rateLimit, clampInt,
} from "../lib/http.mjs";
import { getAvailableTimes, ResosError } from "../lib/resos.mjs";
import { CHRISTMAS, isServiceDate, isSlotAllowed, isValidPax } from "../lib/christmas.mjs";

export default async (req, context) => {
  const origin = pickOrigin(req);
  if (req.method === "OPTIONS") return preflight(origin);
  if (req.method !== "POST") return json({ error: "Method not allowed." }, { status: 405, origin });
  if (isDisallowedOrigin(req)) return json({ error: "Forbidden." }, { status: 403, origin });

  const rl = rateLimit(getClientIp(req, context), { max: 20, windowMs: 60_000 });
  if (!rl.ok) return json({ error: "Too many requests — please slow down." }, { status: 429, origin });

  let body;
  try { body = await req.json(); } catch { return json({ error: "Invalid request." }, { status: 400, origin }); }
  const { date, botField } = body || {};
  if (botField) return json({ error: "Invalid submission." }, { status: 400, origin });

  const pax = clampInt(body?.pax);
  const fields = [];
  if (!isServiceDate(date)) fields.push("date");
  if (!isValidPax(pax)) fields.push("pax");
  if (fields.length) return json({ error: "Invalid booking details.", fields }, { status: 400, origin });

  try {
    const { times } = await getAvailableTimes({ date, people: pax, onlyBookableOnline: true });
    const offered = new Set(times);
    const slots = CHRISTMAS.slots.filter((s) => offered.has(s) && isSlotAllowed(date, s));
    console.log(`[christmas-availability] ${date} ${pax}pax → resOS [${times.join(",")}] → offered [${slots.join(",")}]`);
    return json({ slots }, { origin });
  } catch (err) {
    if (err instanceof ResosError && err.rateLimited) {
      return json({ error: "We're handling a lot of bookings right now — please try again in a moment." }, { status: 503, origin });
    }
    console.error("[christmas-availability]", err?.message);
    return json({ error: "Could not check availability. Please try again." }, { status: 502, origin });
  }
};
