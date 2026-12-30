/* ------------------------------------------------------------------
   Off-season noindex for the Christmas page, at request time.

   The page is static, so its <meta robots> only changes on the next
   build. From CHRISTMAS.visibleUntil this adds X-Robots-Tag right away,
   with no deploy needed. Before that date it passes the page through
   untouched. The page itself stays online (URL kept for next season).
   ------------------------------------------------------------------ */

import { isChristmasOver } from "../../src/data/christmas.ts";

export default async (_req: Request, context: { next: () => Promise<Response> }) => {
  const res = await context.next();
  if (!isChristmasOver()) return res;
  const out = new Response(res.body, res);
  out.headers.set("X-Robots-Tag", "noindex, nofollow");
  return out;
};

export const config = { path: ["/christmas-dinner/", "/pt/jantar-de-natal/"] };
