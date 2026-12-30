/* ------------------------------------------------------------------
   Jantar de Natal — the ONE config for the seasonal group dinner.

   Unlike tastings/cases (two hand-synced catalogues), this file is
   imported by BOTH the page (src/views/Christmas.astro) and the Netlify
   Functions (netlify/lib/christmas.mjs, bundled by esbuild). So the
   price table, dates, slots and the cancellation policy exist exactly
   once. The browser still never sends a price: the functions read
   `tiers[].price` from here, server-side, and ignore anything else.

   Keep this file dependency-free (no Astro / DOM imports) — it runs in
   Node inside the functions.
   ------------------------------------------------------------------ */

export type ChristmasLang = "en" | "pt";
export type TierId = "dogma" | "topo" | "iconica";

export const CHRISTMAS = {
  minPax: 6,
  maxPax: 18,
  currency: "eur",
  paymentPercent: 100,
  // Hero button reverts to "Menu" from this moment (build time AND runtime).
  visibleUntil: "2027-01-10T00:00:00+00:00",
  // Mon–Sat (0 = Sunday excluded), including 24/25 Dec, 31 Dec and 1 Jan.
  // `from` = go-live: bookable as soon as deployed; the lead time does the rest.
  // Special opening hours (24/25 Dec, 1 Jan) are resOS's job: only slots resOS
  // returns are ever offered.
  serviceDates: { from: "2026-12-05", to: "2027-01-09", weekdays: [1, 2, 3, 4, 5, 6] },
  minLeadHours: 24, // decided 2026-12-05
  slots: ["16:30", "17:00", "17:30", "18:00", "18:30", "19:00", "19:30", "20:00"],
  durationMinutes: 90, // latest start 20:00 → ends 21:30, inside the 22:00 close
  holdMinutes: 30, // seats held in resOS while the guest is on Stripe
  tiers: [
    { id: "dogma", price: 48, name: { pt: "Seleção Dogma", en: "Dogma Selection" } },
    { id: "topo", price: 72, name: { pt: "Seleção de Topo", en: "Top Selection" } },
    { id: "iconica", price: 96, name: { pt: "Seleção Icónica", en: "Iconic Selection" } },
  ] as { id: TierId; price: number; name: Record<ChristmasLang, string> }[],
  defaultTier: "dogma" as TierId,
  recommendedTier: "topo" as TierId,
} as const;

/** Season over → page goes noindex + out of the sitemap, hero shows "Menu".
 *  Checked at build (Astro, sitemap) and per request (edge function). */
export function isChristmasOver(now = Date.now()): boolean {
  return now >= Date.parse(CHRISTMAS.visibleUntil);
}

/** "2026" — the eyebrow year follows serviceDates, so next season only edits the config. */
export const CHRISTMAS_SEASON = CHRISTMAS.serviceDates.from.slice(0, 4);

export function getTier(id: unknown) {
  return CHRISTMAS.tiers.find((t) => t.id === id) ?? null;
}

/** Contact address quoted in the policy, the emails and the error messages. */
export const CHRISTMAS_CONTACT = "somm@dogmawinebar.com";

/* Cancellation / change policy — rendered on the page, linked from the
   consent checkbox, sent in the confirmation (resOS comment) and shown on
   the thank-you page. Edit HERE only. PT approved by Vasilii; EN is the
   faithful translation. */
export const CHRISTMAS_POLICY: Record<ChristmasLang, { title: string; items: string[] }> = {
  pt: {
    title: "Cancelamentos e alterações",
    items: [
      "Até 7 dias antes do jantar: reembolso de 100%.",
      "Entre 7 dias e 72 horas antes: reembolso de 50%.",
      "Com menos de 72 horas, ou em caso de não comparência: sem reembolso.",
      "O número de pessoas pode ser reduzido (mínimo 6) até 7 dias antes; a diferença é reembolsada. Depois dessa data, é cobrado o valor total.",
      "A data pode ser alterada sem custos até 7 dias antes, sujeita a disponibilidade.",
      `Para cancelar ou alterar, escreva para ${CHRISTMAS_CONTACT}. Os reembolsos são feitos pelo meio de pagamento original.`,
    ],
  },
  en: {
    title: "Cancellations and changes",
    items: [
      "Up to 7 days before the dinner: 100% refund.",
      "Between 7 days and 72 hours before: 50% refund.",
      "Less than 72 hours before, or no-show: no refund.",
      "The number of guests can be reduced (minimum 6) up to 7 days before; the difference is refunded. After that, the full amount is charged.",
      "The date can be changed free of charge up to 7 days before, subject to availability.",
      `To cancel or make a change, write to ${CHRISTMAS_CONTACT}. Refunds are made to the original payment method.`,
    ],
  },
};

/** Plain-text policy, for the confirmation email body. */
export function policyText(lang: ChristmasLang): string {
  const p = CHRISTMAS_POLICY[lang];
  return `${p.title}\n${p.items.map((i) => `• ${i}`).join("\n")}`;
}

/* Display-only copy (page). Same menu for every tier — only the wines change. */
export const CHRISTMAS_MENU: Record<ChristmasLang, string[]> = {
  pt: [
    "Pão, azeite, azeitonas e pesto de tomate seco",
    "Pimentos padrón",
    "Presunto de porco alentejano, 100% bolota",
    "Lombo de bacalhau assado com puré de feijão branco",
    "Rabanada à moda do Porto",
  ],
  en: [
    "Bread, olive oil, olives and sun-dried tomato pesto",
    "Padrón peppers",
    "Alentejo black-pig ham, 100% acorn-fed",
    "Roast cod loin with white-bean purée",
    "Porto-style rabanada (Portuguese Christmas French toast)",
  ],
};

export const CHRISTMAS_TIER_COPY: Record<ChristmasLang, Record<TierId, string>> = {
  pt: {
    dogma: "Vinhos portugueses de pequenos produtores, escolhidos para acompanhar cada momento do menu.",
    topo: "Produtores de referência e vinhos de maior profundidade, com um vinho do Porto à altura do final da noite.",
    iconica: "Rótulos que marcaram a história do vinho português. Garrafas raras, para uma noite que se recorda.",
  },
  en: {
    dogma: "Portuguese wines from small producers, chosen to accompany every moment of the menu.",
    topo: "Benchmark producers and wines of greater depth, with a Port worthy of the end of the night.",
    iconica: "Labels that shaped the history of Portuguese wine. Rare bottles, for a night to remember.",
  },
};
