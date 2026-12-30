/* The walk-in tasting flights on the menu (€33–81) are a different product from
   the bookable tastings in tastings.ts, and they end on 1 March 2027.
   From this moment the Tastings tab leaves /menu/ and /pt/carta/ by itself:
   checked at build time AND in the browser, so no deploy is needed on the day.
   Kept out of menu.ts because the weekly Numbers sync rewrites that file. */
export const MENU_TASTINGS_ID = "tastings";
export const MENU_TASTINGS_UNTIL = "2027-03-01T00:00:00+00:00"; // Porto time (UTC in winter)

export const menuTastingsOver = (now = Date.now()) => now >= Date.parse(MENU_TASTINGS_UNTIL);
