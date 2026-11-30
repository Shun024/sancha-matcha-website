# SANcha — Gift Card & Loyalty Go-Live Checklist

Both features are built, tested, and committed on the `sumup-checkout` branch —
**not pushed, not deployed**. The live site, checkout, and stock sync are
unaffected until the steps below are run. Targets: **Gift cards 12 Dec 2026**,
**Loyalty redemption 19 Dec 2026**.

Ownership key: **(You)** = client/you in the Apps Script editor or sheet · **(Me)** = dev (git/push).

---

## Phase 1 — Gift Cards (target 12 Dec)

### A. Backend — Checkout Apps Script project
1. **(Me)** Hand over the final `Checkout.gs`.
2. **(You)** Paste it over the project's code → Save.
3. **(You)** **Deploy ▸ Manage deployments ▸ edit the web app ▸ New version ▸ Deploy**
   (keeps the same `/exec` URL; required so the web app serves the new gift/code actions).
4. **(You)** **Project Settings ▸ Script Properties ▸ add `STAFF_PIN`** = a PIN of your
   choice. The staff redemption page stays disabled until this is set.
5. **(You, optional)** Run **`setupGiftLoyaltyTabs`** once to pre-create the Gift Cards /
   Loyalty Vouchers / Loyalty Serials tabs so you can see the columns (otherwise they
   auto-create on first use).

### B. Frontend — website
6. **(Me)** Push the gift-card pieces live (gift section, basket code field, staff page).
   Staged so the loyalty `/redeem` form does **not** go out yet.

### C. Test
7. Buy a small gift card to yourself (e.g. £5) → branded email arrives + a row appears in **Gift Cards**.
8. Redeem at checkout: **partial** (add a tin, enter code → balance comes off, pay remainder)
   and **full** (a basket the card fully covers → "Place order", no card charge).
9. Open **`/gift-redeem`**, enter the PIN + code → check balance → redeem £1 in store → balance drops.

**Done when:** a gift card can be bought, emailed, and spent online + in store.

---

## Phase 2 — Loyalty Redemption (target 19 Dec)

### A. Backend — Forms Apps Script project
1. **(You)** Paste the final `Forms.gs` → Save.
2. **(You)** Run **`setupLoyaltyCards`** once (grants Drive access + creates the card-photo folder).
3. **(You)** **Deploy ▸ Manage deployments ▸ New version** (same `/exec`).

> The loyalty voucher logic lives in the Checkout project and is already live from Phase 1
> (dormant until now). It uses the existing edit trigger — nothing to re-install.

### B. Sheet
4. **(You)** Create a **`Loyalty Serials`** tab (`Serial | Status`). Paste in the serials
   printed on your cards, each `Status` = `Unused`. (Dev can supply a serial batch.)
5. The **Loyalty Redemptions** and **Loyalty Vouchers** tabs auto-create on first use.

### C. Frontend
6. **(Me)** Push the `/redeem` intake form live.

### D. Test
7. Submit a test card at `/redeem` with a real serial + a photo → a **Loyalty Redemptions**
   row appears + the "card received" email arrives.
8. Set that row's `Status` to **`Approved`** → a `SANCHA-TIN-…` code is written back, the
   serial flips to `Used`, and the customer gets the code email.
9. At checkout, add an **IKI** tin, enter the code → IKI comes off (£19.90), pay any
   remainder/shipping. The voucher flips to `Redeemed`.

**Done when:** full card → form → approval → emailed code → free IKI at checkout works end to end.
Then distribute / announce the loyalty cards.

---

## Cross-cutting (both)
- Gift/loyalty emails send from the same account as your order emails — check the first one
  isn't in spam, mark "not spam" if so.
- The free loyalty tin is configured as **IKI only** (a code only applies when an IKI tin is
  in the basket). To change later it's a one-line setting (`FREE_TIN_MODE` in `Checkout.gs`).
- Neither phase changes the live tin checkout or the in-store stock sync.
