# SANcha — Gift Card & Loyalty Go-Live Checklist

Updated 8 Dec 2026. Everything below is built and tested on the **preview**
(shun024.github.io/sancha-preview, using the **sandbox** Checkout project).
Nothing goes live until the steps below are run.

| Phase | Date | What goes live |
|---|---|---|
| 1 — Gift cards | **Fri 12 Dec** | Buy gift cards online · code box in the basket (checked on Apply) · staff page: redeem gift cards + free tins, issue gift cards in store, QR scan |
| 2 — Loyalty | **Fri 19 Dec** | The `/redeem` "claim your free tin" form (everything else for loyalty is already live after Phase 1) |

Who does what: **(Sheryl)** = Apps Script editor / Google Sheet · **(Claude)** = git / website release.

---

## Already done (no action on the day)

- **Forms project** is on v4 with the loyalty form route; `setupLoyaltyCards` has run (Drive folder + tabs exist).
- **Live Checkout project** has the latest code *saved* (not deployed), and `installTriggers` has run there.
  → Approving a loyalty row already sends the free-tin email with its QR.
- **Staff tab** `[PIN | Name]` is filled in — each staff member signs in with their own PIN.
- **Sandbox Checkout project** is on v4 and has **no triggers** (sheet triggers live only in the live project).

---

## Phase 1 — Gift cards (Fri 12 Dec)

### 0. The day before (Thu 11 Dec)
1. **(Sheryl)** Finish the loyalty end-to-end test (`LOYALTY-E2E-TEST.md`) on the preview.
2. **(Sheryl) Clean out ALL test data from the real sheet.** The preview writes to the same sheet,
   so test codes there are *real, spendable codes* once we go live:
   - **Gift Cards** — delete every test row (or set Status = `Void`).
   - **Loyalty Vouchers** — delete test rows (or set Status = `Redeemed`).
   - **Gift Card Log**, **Loyalty Redemptions** — delete test rows.
   - **Orders** — delete preview test orders.
   - **Tins** — check IKI / YUAN stock is correct (add back any tins test orders took off).
   - **Loyalty Serials** — remove `SAN-TEST-…` serials.
3. **(Sheryl)** Open the live Checkout project ▸ **Deploy ▸ Manage deployments** and **write down
   the current version number** (needed to roll back).

### A. Backend — live Checkout project (~5 min)
4. **(Claude)** Send the final `Checkout.gs`.
5. **(Sheryl)** Paste over everything (⌘A, ⌘V) ▸ **Save**.
6. **(Sheryl)** **Deploy ▸ Manage deployments ▸ ✏️ edit ▸ Version: New version ▸ Deploy**
   (same deployment → same `/exec` URL).
7. **(Sheryl)** Open the live `/exec` URL in a browser → must say **"SANcha checkout backend v4 … checkCode"**.
   If it still says v2/v3, the redeploy didn't take — repeat step 6.

> From this moment the backend accepts gift-card purchases and codes, but the live website
> doesn't show them until step 8 — so doing A first is safe.

### B. Website (~2 min)
8. **(Claude)** Release `sumup-checkout` to `main`, **keeping the loyalty `/redeem` page on its
   "opening soon" holding page**:
   ```
   git checkout main && git pull
   git merge --no-ff sumup-checkout -m "Release: gift cards (Phase 1)"
   git checkout origin/main -- redeem/index.html      # keep the holding page until 19 Dec
   git commit -m "Hold loyalty /redeem form until Phase 2"
   git push origin main
   ```
   GitHub Pages rebuilds in ~1 min. Shared JS/CSS are cache-busted (`?v=…`), so visitors get the new code.
9. **(Claude)** Add `Disallow: /gift-redeem/` to `robots.txt` (staff page; it's already `noindex`).

### C. Live smoke test (~15 min, real money — small amounts)
10. **Buy** a £5 gift card on sanchamatcha.co.uk to yourself →
    - pays £5, **no shipping** charged, no address asked
    - receipt email has no delivery wording; gift-card email arrives **with QR**
    - new row in **Gift Cards** (Balance £5, Active)
11. **Apply in the basket** — add an IKI tin, type the code ▸ Apply → *"Gift card applied — −£5.00"*.
    Then a made-up code → *"not recognised"* in red.
12. **Spend online** — pay the remainder → Gift Cards balance → £0 / Redeemed, row in **Gift Card Log** (Online).
    *(Optional: refund the tin order in the SumUp dashboard and add the IKI back in Tins.)*
13. **Staff page** — open `sanchamatcha.co.uk/gift-redeem/` **in Safari** on the shop iPhone,
    sign in with a staff PIN.
    - **Issue** a £5 card to yourself → code + QR shown, email arrives.
    - **Redeem** £1 by scanning the email QR → balance £4, log shows your name.
    - Then set that test card's Status to `Void` in **Gift Cards**.
14. **QR routing** — on the signed-in shop iPhone, scan a gift-card QR with the Camera app → it
    should open the staff page. On a personal phone → it opens the shop with the code applied.

**Done when:** 10–14 pass. Tell the client gift cards are live.

### Rollback (if something is badly wrong)
- **Website:** (Claude) `git revert -m 1 <release merge commit>` + revert the hold commit, push `main` → old site back in ~1 min.
- **Backend:** (Sheryl) **Deploy ▸ Manage deployments ▸ ✏️ ▸ Version: <number from step 3> ▸ Deploy.**
- Gift cards already sold stay valid in the sheet — they can be honoured in store from the sheet.

---

## Phase 2 — Loyalty (Fri 19 Dec)

Backend is already live from Phase 1 (voucher issuance, free-tin redemption online + in store).

### A. Sheet
1. **(Sheryl)** Paste the real card serials into **Loyalty Serials** (`Serial | Status`), each `Unused`.
   (Serials are kept out of the public repo on purpose.)

### B. Website
2. **(Claude)** Put the real form back on `/redeem`:
   ```
   git checkout main && git pull
   git checkout sumup-checkout -- redeem/index.html
   git commit -m "Release: loyalty /redeem form (Phase 2)" && git push origin main
   ```
   *(A plain re-merge won't do it — main's "hold" commit is newer, so git would keep the holding page.)*

### C. Live smoke test
3. Submit `/redeem` with a real serial + card photo → **Pending** row in Loyalty Redemptions + "card received" email.
4. Type **`Approved`** in that row's Status → `SANCHA-TIN-…` written back, serial → `Used`, email **with QR** arrives.
5. **Online:** basket with IKI → apply code → *"Free tin applied — 1 IKI free (−£19.90)"* → pay £3.75 shipping → voucher `Redeemed`.
6. **In store:** with a second approved code, scan its QR on the staff page → **Mark free tin redeemed** →
   voucher `Redeemed` **and IKI stock −1** automatically.
7. Clean up the test rows / voucher, add the IKI back, reset the serial.

**Done when:** 3–6 pass. Then hand out / announce the loyalty cards.

---

## Staff notes (share with the shop)
- **Free tins in store:** use the staff page only — it takes the IKI off stock automatically.
  **Don't** also ring it up on SumUp as a £0 sale.
- **Staff sign in on the shop iPhone in Safari** (not a Home-Screen icon), so scanned QR codes open the staff page.
- **Cash tin sales** still need taking off the sheet by hand until the cash-sale recorder is built
  (option pending the client's reply).
- Codes are checked the moment a customer presses **Apply**; payment re-checks them, so nothing can be double-spent.

## Settings worth knowing
- Free loyalty tin = **IKI only** (`FREE_TIN_MODE = 'product'`, `FREE_TIN_PRODUCT = 'IKI'` in `Checkout.gs`).
- Gift-card amounts: £5–£500 (`GIFT_MIN` / `GIFT_MAX`); UI offers £15 / £25 / £50 + custom.
- Gift cards: partial use, no expiry, emailed to recipient + buyer.
- Emails send from the same Google account as order emails — check the first ones aren't in spam.
