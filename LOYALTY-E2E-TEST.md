# Loyalty redemption — end-to-end test

Traces the full loyalty path against the code on `sumup-checkout`. Do this on
the **preview/sandbox** first; the backend is already deployed-but-dormant on live
(no public frontend link until 19 Dec). ~15 min.

Flow under test:
**intake form → `Loyalty Redemptions` tab → reviewer types "Approved" →
`onLoyaltyEdit_` mints a voucher → customer emailed a `SANCHA-TIN-XXXX-XXXX`
code → code entered at checkout → one free IKI tin → code marked Redeemed.**

Two Apps Script projects are involved (each opens the same sheet by `SHEET_ID`):
- **Forms** project — the intake form (`Forms.gs`, `doPost` route `loyalty-redemption`).
- **Checkout** project — voucher issuance (`onLoyaltyEdit_`) + redemption at
  checkout (`applyCode_`/`consumeCode_`). Already live, holds the LIVE SumUp key.

---

## 0. Preconditions (one-time)

- [ ] **Forms project redeployed** with the loyalty route. Paste `apps-script/Forms.gs`
      → **Run ▸ `setupLoyaltyCards`** (grants Drive, creates the `SANcha Loyalty Cards`
      folder) → **Deploy ▸ Manage deployments ▸ New version** (keep the same `/exec`).
      Verify: open the Forms `/exec` in a browser — it should say
      `… forms backend v3 … loyalty-redemption`.
- [ ] **Checkout project** already has the loyalty code (it does — gift cards shipped
      from the same file) and the onEdit trigger installed (**Run ▸ `installTriggers`**
      once, if ever unsure — safe to re-run). The trigger is what fires `onLoyaltyEdit_`.
- [ ] **Tabs exist** in the sheet. Either let them auto-create, or **Run ▸
      `setupGiftLoyaltyTabs`** (Checkout project) to pre-make `Loyalty Vouchers`
      and `Loyalty Serials`. `Loyalty Redemptions` is created by the Forms project
      on the first submission.
- [ ] **IKI in stock** on the `Tins` tab (the free tin is IKI — `FREE_TIN_MODE='product'`,
      `FREE_TIN_PRODUCT='IKI'`). Use a throwaway email you can check.

---

## 1. Submit the intake form

Open the redeem page (preview) and submit: **Name**, a real **Email** you can read,
a **Serial** (e.g. `SAN-TEST-0001`), and attach a **photo**.

Expect:
- [ ] A new row in **`Loyalty Redemptions`** with Status = `Pending`, your Name/Email/Serial,
      and a `Card Photos` link.
- [ ] The photo lands in the **`SANcha Loyalty Cards`** Drive folder.
- [ ] Auto-reply email: *"We've received your loyalty card"* (from `contact@`).

> Optional serial check: before submitting, add your serial to **`Loyalty Serials`**
> as `[SAN-TEST-0001 | Unused]`. The row's `Serial Check` column should then annotate
> it as found/Unused. With no serial list it records "No serial list" and a human reviews.

## 2. Approve it (mint the voucher)

In the **`Loyalty Redemptions`** tab, click the **Status** cell on your row and type
**`Approved`** (single-cell manual edit — that's what fires the installable trigger).

Expect within a few seconds:
- [ ] A **`Voucher Code`** column appears on the row with a `SANCHA-TIN-XXXX-XXXX` code.
- [ ] A new row in **`Loyalty Vouchers`**: `code | Issued | free-tin | Unused | serial | email`.
- [ ] Serial flipped to **`Used`** in `Loyalty Serials` (if you added it).
- [ ] Customer email: *"Your free tin is ready"* with the code.

> Re-typing "Approved" again must **not** mint a second voucher (guard: a code already
> on the row short-circuits). Confirm no duplicate row in `Loyalty Vouchers`.

## 3. Redeem at checkout (the happy path)

On the preview store: add **one IKI tin** to the basket, open the basket, paste the
code into the **code field**, click **Apply**.

Expect:
- [ ] "Code added — your discount is applied at payment."
- [ ] Review step shows a **Free tin −£19.90** discount line.
- [ ] Amount to pay = **£3.75** (shipping only — a free tin still pays delivery; that's
      intended). Complete the SumUp sandbox payment.
- [ ] Order lands in **`Orders`**; receipt email shows the "Free tin" discount line.
- [ ] Voucher row now Status = **`Redeemed`**, with `OrderRef` + `Redeemed` timestamp.

## 4. Negative cases (important)

- [ ] **Reuse:** enter the same (now Redeemed) code again → *"This code has already been used."*
- [ ] **No qualifying tin:** fresh unused voucher + basket with **YUAN only** → apply →
      *"Add an IKI tin to your basket to use your free-tin code."* (discount = 0, nothing applied).
- [ ] **Bad code:** type gibberish → *"That code wasn't recognised…"*.
- [ ] **IKI + YUAN together:** discount applies to IKI only; YUAN + shipping still charged.

---

## Gotchas / notes

- **Web-app `/exec` serves the deployed version** — a Forms.gs paste needs a *New version*
  redeploy (step 0) to take effect; the onEdit trigger (voucher issuance) does **not** —
  it runs the saved code immediately.
- **"Approved" must be a manual UI edit.** A programmatic/bulk/paste write won't carry a
  usable `e.value`; type it in the cell.
- Free tin is **IKI only** and the customer **pays £3.75 shipping** — so loyalty orders go
  through SumUp normally (not the £0 `placeFreeOrder` path; that's only when a code covers
  the entire total incl. shipping, e.g. a large gift card).
- Serial list is **optional**. Without `Loyalty Serials`, approval still issues a code; the
  anti-reuse guarantee then rests on the physical-card review + single-use voucher.
