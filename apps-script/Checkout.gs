/**
 * SANcha — SumUp checkout backend (Google Apps Script).  [SCAFFOLD]
 *
 * Deploy as a Web App:  Deploy ▸ New deployment ▸ Web app
 *   - Execute as: Me
 *   - Who has access: Anyone
 * Then paste the /exec URL into assets/checkout.js (CHECKOUT_ENDPOINT).
 *
 * Secrets live in  Project Settings ▸ Script properties  (never in this file / the repo):
 *   SUMUP_API_KEY   = SANDBOX secret key while testing; swap to the LIVE key at go-live
 *   SUMUP_MERCHANT  = matching SANDBOX merchant code; swap to LIVE at go-live
 *   ORDER_ALERT_TO  = email address that should be notified on each new order
 *   SHEET_ID        = the product spreadsheet's ID (from its URL:
 *                     docs.google.com/spreadsheets/d/<SHEET_ID>/edit)
 *
 * Catalogue + stock are read from the "Tins" (and "Shop") tabs; orders are written
 * to an auto-created "Orders" tab.
 *
 * IMPORTANT: this is a SEPARATE Apps Script project from the forms doPost
 * (waitlist/wholesale) — one project can only have one doPost. Because it's
 * standalone (not bound to the sheet) it opens the sheet by SHEET_ID.
 */

var SUMUP_API = 'https://api.sumup.com/v0.1';
var CURRENCY  = 'GBP';

/* --- Shipping (UK) --------------------------------------------------------
 * Royal Mail: £3.75 flat, up to 2kg (~65 tins) — well beyond any realistic
 * order, so a single flat rate is fine. Free delivery at/above £50 subtotal.
 *   SHIPPING_FLAT      flat delivery charge per order, in GBP (0 = free).
 *   SHIPPING_FREE_OVER subtotal at/above which delivery is free (null = never). */
var SHIPPING_FLAT      = 3.75;   // Royal Mail flat, up to 2kg
var SHIPPING_FREE_OVER = 50;     // free over £50

/* --- VAT ------------------------------------------------------------------
 * Client is VAT-registered; prices already INCLUDE VAT ('inc' = the displayed
 * price is the price paid — no maths adds anything on top).
 * 'none' = not registered; 'add' = add VAT on top at the rate below.
 * CONFIRMED 2026-11-15: the matcha is STANDARD-RATED at 20%, VAT-inclusive. So
 * receipts now show the VAT element included in the total (gross × 20/120),
 * alongside the VAT number — proper for a VAT-registered business. */
var VAT_MODE   = 'inc';          // 'none' | 'inc' | 'add'
var VAT_RATE   = 0.20;           // 20% — used to add ('add') or to show the included element ('inc')
var VAT_NUMBER = '526 9478 48';  // registration number for receipts

// VAT amount already contained in a VAT-inclusive gross (e.g. £30 incl → £5.00 at 20%).
function vatIncluded_(gross) { return (Number(gross) || 0) * VAT_RATE / (1 + VAT_RATE); }

function props_()   { return PropertiesService.getScriptProperties(); }
function cfg_(k)     { return props_().getProperty(k) || ''; }
// Standalone project → open the sheet by ID; falls back to bound sheet if present.
function getSS_()    { var id = cfg_('SHEET_ID'); return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet(); }
function json_(obj)  { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }

// Version marker — open the web app's /exec URL in a browser to confirm THIS code
// is the DEPLOYED version. If you see this text (with "v3" + in-store free tin),
// the latest code is live. If not, redeploy: Deploy ▸ Manage deployments ▸ New version.
function doGet() {
  return ContentService.createTextOutput(
    'SANcha checkout backend v3 — actions: createCheckout, finalizeOrder, placeFreeOrder, ' +
    'staffLogin, lookupGift, redeemGift (gift cards + in-store free-tin vouchers), issueGift ' +
    '(sell a gift card at the till), notifyMe. If you can read this, the latest code is deployed.');
}

function doPost(e) {
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    switch (req.action) {
      case 'createCheckout': return json_(createCheckout_(req));
      case 'finalizeOrder':  return json_(finalizeOrder_(req));
      case 'placeFreeOrder': return json_(placeFreeOrder_(req));
      case 'staffLogin':     return json_(staffLogin_(req));
      case 'lookupGift':     return json_(staffGift_(req, false));
      case 'redeemGift':     return json_(staffGift_(req, true));
      case 'issueGift':      return json_(staffIssue_(req));
      case 'notifyMe':       return json_(notifyMe_(req));
      default:               return json_({ error: 'unknown action' });
    }
  } catch (err) {
    return json_({ error: String(err) });
  }
}

/* 1) Create a SumUp checkout for the submitted cart.
 * Every line is re-validated against the sheet (price + stock) and the total is
 * computed HERE, server-side — the browser can never set its own price. */
function createCheckout_(req) {
  var cart = req.cart || [];
  if (!cart.length) throw new Error('empty cart');

  var products = loadProducts_();
  var lines = [], subtotal = 0, physical = 0;
  cart.forEach(function (item) {
    if (isGiftItem_(item)) {
      var amt = round2_(Number(item.giftAmount) || 0);
      if (amt < GIFT_MIN || amt > GIFT_MAX)
        throw new Error('Gift card amount must be between ' + gbp_(GIFT_MIN) + ' and ' + gbp_(GIFT_MAX) + '.');
      subtotal += amt;
      lines.push({ gift: true, name: 'Gift card', qty: 1, price: amt,
        recipientName: String(item.recipientName || '').trim(),
        recipientEmail: String(item.recipientEmail || '').trim(),
        buyerMessage: String(item.message || '').trim() });
      return;
    }
    var p = products[normKey_(item.id || item.name)];
    if (!p) throw new Error('unknown product: ' + (item.id || item.name));
    var qty = Math.max(1, parseInt(item.qty, 10) || 1);
    if (p.stock != null && qty > p.stock) throw new Error('out of stock: ' + p.name);
    subtotal  += p.price * qty;
    physical  += p.price * qty;
    lines.push({ key: p.key, name: p.name, qty: qty, price: p.price });
  });
  // Gift cards are digital (emailed) — they never add to `physical`, so they don't
  // unlock free delivery; and an order with no physical goods (gift-only) ships for £0.
  var shipping = physical > 0 ? shipping_(physical) : 0;
  var total    = round2_(subtotal + shipping);

  // Optional redemption code (gift card / loyalty voucher). Discount is computed
  // server-side; only the remainder is charged. No code → redemption is null and
  // everything below is exactly as before.
  var redemption = applyCode_(req.code, lines, subtotal, shipping);
  var discount   = redemption ? redemption.discount : 0;
  total = round2_(Math.max(0, total - discount));

  var reference = 'SANCHA-' + Date.now() + '-' + Math.floor(Math.random() * 1e4);
  var pending = {
    lines: lines, subtotal: round2_(subtotal), shipping: round2_(shipping),
    discount: round2_(discount), code: redemption ? redemption.code : '',
    codeType: redemption ? redemption.type : '', total: total, customer: req.customer || {}
  };

  // A code that covers the whole order → no card charge possible (SumUp can't take
  // £0). Stash it and tell the frontend to place it as a free order.
  if (total <= 0) {
    stashPending_(reference, pending);
    return {
      freeOrder: true, reference: reference,
      subtotal: round2_(subtotal), shipping: round2_(shipping),
      discount: round2_(discount), discountLabel: redemption ? redemption.label : '',
      amount: 0, currency: CURRENCY
    };
  }

  var checkout = sumup_('POST', '/checkouts', {
    checkout_reference: reference,
    amount: total,
    currency: CURRENCY,
    merchant_code: cfg_('SUMUP_MERCHANT'),
    description: 'SANcha order ' + reference
  });

  stashPending_(reference, pending);
  return {
    checkoutId: checkout.id, reference: reference,
    subtotal: round2_(subtotal), shipping: round2_(shipping),
    discount: round2_(discount), discountLabel: redemption ? redemption.label : '',
    amount: total, currency: CURRENCY
  };
}

/* UK delivery charge for a given subtotal. Free by default until the client
 * sets SHIPPING_FLAT / SHIPPING_FREE_OVER above. */
function shipping_(subtotal) {
  if (!SHIPPING_FLAT) return 0;
  if (SHIPPING_FREE_OVER != null && subtotal >= SHIPPING_FREE_OVER) return 0;
  return SHIPPING_FLAT;
}

/* 2) Finalise after the card widget reports success.
 * Re-checks the REAL status with SumUp (never trust the browser), then records
 * the order, decrements stock, and sends the emails. */
function finalizeOrder_(req) {
  if (!req.checkoutId) throw new Error('missing checkoutId');
  var co = sumup_('GET', '/checkouts/' + encodeURIComponent(req.checkoutId), null);
  if (co.status !== 'PAID') return { ok: false, status: co.status };

  var pending = popPending_(co.checkout_reference) || {};
  recordOrder_(co, pending);
  decrementStock_(pending.lines || []);
  consumeCode_(pending, co.checkout_reference);   // draw down gift / mark voucher used (no-op if no code)
  try { issueGiftCardsFor_(pending, co.checkout_reference); } catch (gcErr) { console.error('gift issue failed: ' + gcErr); }
  // Emails are best-effort: the payment has already succeeded and the order is
  // recorded, so a mail failure (e.g. auth/quota) must NOT fail the response —
  // otherwise the customer sees an error and may pay again. Log and carry on.
  var emailError = null;
  try { sendConfirmation_(co, pending); sendAlert_(co, pending); }
  catch (mailErr) { emailError = String(mailErr); console.error('order email failed: ' + emailError); }
  return { ok: true, status: 'PAID', reference: co.checkout_reference, emailError: emailError };
}

/* 3) Place an order whose code covered the WHOLE amount (no card charge). Mirrors
 * the confirmed-payment path minus the SumUp check. Guarded: the reference must
 * match a stashed pending with total 0, so a forged/replayed reference can't mint
 * a bogus order. */
function placeFreeOrder_(req) {
  var reference = String(req.reference || '').trim();
  if (!reference) throw new Error('missing reference');
  var pending = popPending_(reference);
  if (!pending) return { ok: false, error: 'order not found or already placed' };
  if (round2_(pending.total) > 0) { stashPending_(reference, pending); return { ok: false, error: 'order is not fully covered' }; }

  var co = { checkout_reference: reference, status: 'FREE', currency: CURRENCY };
  recordOrder_(co, pending);
  decrementStock_(pending.lines || []);
  consumeCode_(pending, reference);
  try { issueGiftCardsFor_(pending, reference); } catch (gcErr) { console.error('gift issue failed: ' + gcErr); }
  var emailError = null;
  try { sendConfirmation_(co, pending); sendAlert_(co, pending); }
  catch (mailErr) { emailError = String(mailErr); console.error('free order email failed: ' + emailError); }
  return { ok: true, status: 'FREE', reference: reference, emailError: emailError };
}

/* --- Redemption codes (gift cards + loyalty vouchers) ---------------------
 * One optional `code` per checkout. Gift cards draw down a BALANCE (Gift Cards
 * tab); loyalty vouchers grant one FREE TIN (Loyalty Vouchers tab, issued by
 * onLoyaltyEdit_). The discount is computed here, server-side, and consumed only
 * once the order is confirmed (finalizeOrder_ / placeFreeOrder_). */
var GIFT_CARDS_TAB = 'Gift Cards';
var GIFT_CARDS_HEADER = ['Code','Issued','OriginalValue','Balance','Currency','Status',
  'BuyerName','BuyerEmail','RecipientName','RecipientEmail','Message','OrderRef','LastUsed','Notes'];
var GIFT_MIN = 5, GIFT_MAX = 500;   // allowed purchase amount (GBP); UI offers £15/£25/£50 + custom
var STAFF_TAB = 'Staff';            // [PIN | Name] — per-staff PINs for the redemption page
var GIFT_LOG_TAB = 'Gift Card Log'; // one row per redemption, for audit
var GIFT_LOG_HEADER = ['Timestamp','Code','Redeemed','Balance after','Channel','By','Ref'];
// How the loyalty "free tin" applies:
//   'product'        = one specific tin is free (FREE_TIN_PRODUCT); only applies
//                      when that tin is in the basket.
//   'most_expensive' = the dearest tin in the basket is free.
//   'fixed'          = a set amount off (FREE_TIN_FIXED).
// CONFIRMED (client, 2026-11-30): customers can only redeem a free IKI tin.
var FREE_TIN_MODE    = 'product';
var FREE_TIN_PRODUCT = 'IKI';   // normalised match against the basket's tins
var FREE_TIN_FIXED   = 0;

// Validate a code against this order and return { type, code, discount, label },
// or null if no code was supplied. Throws a friendly error for an invalid code.
function applyCode_(rawCode, lines, subtotal, shipping) {
  var code = String(rawCode || '').trim();
  if (!code) return null;

  var gift = findGiftCard_(code);
  if (gift) {
    if (String(gift.status).trim().toLowerCase() === 'void') throw new Error('This gift card is no longer valid.');
    var bal = Number(gift.balance) || 0;
    if (bal <= 0) throw new Error('This gift card has no balance left.');
    return { type: 'gift', code: gift.code, label: 'Gift card',
             discount: round2_(Math.min(bal, round2_(subtotal + shipping))) };
  }

  var voucher = findVoucher_(code);
  if (voucher) {
    if (String(voucher.status).trim().toLowerCase() !== 'unused') throw new Error('This code has already been used.');
    var d = freeTinDiscount_(lines);
    if (d <= 0) throw new Error('Add ' + (FREE_TIN_MODE === 'product' ? ('an ' + FREE_TIN_PRODUCT) : 'a') +
      ' tin to your basket to use your free-tin code.');
    return { type: 'voucher', code: voucher.code, label: 'Free tin', discount: round2_(d) };
  }

  throw new Error('That code wasn\'t recognised. Please check and try again.');
}

// Value of the free tin for the current lines. In 'product' mode it's the unit
// price of the required tin (and only applies when that tin is in the basket);
// 'most_expensive' = the dearest tin; 'fixed' = a set amount. Gift-card lines
// never count as a free tin.
function freeTinDiscount_(lines) {
  lines = (lines || []).filter(function (l) { return !l.gift; });
  if (FREE_TIN_MODE === 'product') {
    var want = normKey_(FREE_TIN_PRODUCT), hit = null;
    lines.forEach(function (l) { if (normKey_(l.key) === want || normKey_(l.name) === want) hit = l; });
    return hit ? (Number(hit.price) || 0) : 0;
  }
  var prices = lines.map(function (l) { return Number(l.price) || 0; }).filter(function (p) { return p > 0; });
  if (!prices.length) return 0;
  if (FREE_TIN_MODE === 'fixed') return FREE_TIN_FIXED;
  return Math.max.apply(null, prices);
}

// Locate a code in the Gift Cards tab. Returns row + column indices for updating.
function findGiftCard_(code) {
  var sh = getSS_().getSheetByName(GIFT_CARDS_TAB);
  if (!sh || sh.getLastRow() < 2) return null;
  var vals = sh.getDataRange().getValues();
  var head = vals[0].map(function (h) { return String(h).trim().toLowerCase(); });
  var iCode = head.indexOf('code');
  if (iCode < 0) return null;
  var iBal = head.indexOf('balance'), iStatus = head.indexOf('status'), iOrig = head.indexOf('originalvalue'),
      iRName = head.indexOf('recipientname'), iBName = head.indexOf('buyername');
  var key = String(code).trim().toLowerCase();
  for (var r = 1; r < vals.length; r++) {
    if (String(vals[r][iCode] || '').trim().toLowerCase() === key)
      return { code: String(vals[r][iCode]).trim(), balance: vals[r][iBal], status: iStatus > -1 ? vals[r][iStatus] : '',
               originalValue: iOrig > -1 ? vals[r][iOrig] : '', recipientName: iRName > -1 ? vals[r][iRName] : '',
               buyerName: iBName > -1 ? vals[r][iBName] : '', row: r + 1, iBal: iBal, iStatus: iStatus };
  }
  return null;
}

// Locate a code in the Loyalty Vouchers tab.
function findVoucher_(code) {
  var sh = getSS_().getSheetByName(LOYALTY_VOUCHERS_TAB);
  if (!sh || sh.getLastRow() < 2) return null;
  var vals = sh.getDataRange().getValues();
  var head = vals[0].map(function (h) { return String(h).trim().toLowerCase(); });
  var iCode = head.indexOf('code'), iStatus = head.indexOf('status');
  if (iCode < 0) return null;
  var key = String(code).trim().toLowerCase();
  for (var r = 1; r < vals.length; r++) {
    if (String(vals[r][iCode] || '').trim().toLowerCase() === key)
      return { code: String(vals[r][iCode]).trim(), status: iStatus > -1 ? vals[r][iStatus] : '',
               row: r + 1, iStatus: iStatus };
  }
  return null;
}

// Draw down a gift-card balance / mark a voucher redeemed once the order is
// confirmed. Wrapped so a sheet error can never fail an already-paid order. No-op
// when the order carried no code.
function consumeCode_(pending, reference) {
  try {
    if (!pending || !pending.code) return;
    var ss = getSS_();
    if (pending.codeType === 'gift') {
      var g = findGiftCard_(pending.code);
      if (!g) return;
      var sh = ss.getSheetByName(GIFT_CARDS_TAB);
      var newBal = round2_(Math.max(0, (Number(g.balance) || 0) - (Number(pending.discount) || 0)));
      sh.getRange(g.row, g.iBal + 1).setValue(newBal);
      if (g.iStatus > -1) sh.getRange(g.row, g.iStatus + 1).setValue(newBal <= 0 ? 'Redeemed' : 'Active');
      stampByHeader_(sh, g.row, { orderref: reference, lastused: new Date() });
      logGiftRedemption_(g.code, round2_(Number(pending.discount) || 0), newBal, 'Online', '', reference);
    } else if (pending.codeType === 'voucher') {
      var v = findVoucher_(pending.code);
      if (!v || v.iStatus < 0) return;
      var vsh = ss.getSheetByName(LOYALTY_VOUCHERS_TAB);
      vsh.getRange(v.row, v.iStatus + 1).setValue('Redeemed');
      stampByHeader_(vsh, v.row, { orderref: reference, redeemed: new Date() });
    }
  } catch (err) { console.error('consumeCode_ failed: ' + err); }
}

// Write values into a row by (lower-cased) header name, skipping headers not present.
function stampByHeader_(sh, row, map) {
  var head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0]
    .map(function (h) { return String(h).trim().toLowerCase(); });
  Object.keys(map).forEach(function (k) {
    var i = head.indexOf(k);
    if (i > -1) sh.getRange(row, i + 1).setValue(map[k]);
  });
}

/* --- Gift cards: issue on purchase + deliver ------------------------------
 * A gift-card cart line (isGiftItem_) is paid for like any product; once the
 * order is confirmed we mint a unique code into the Gift Cards tab (balance =
 * value) and email the branded card to the recipient (+ a copy to the buyer).
 * Redeemed online via the same code engine (findGiftCard_/consumeCode_) or in
 * store via the staff page (staffGift_). */
function isGiftItem_(item) {
  return !!item && (item.gift === true || normKey_(item.id) === 'giftcard' || normKey_(item.type) === 'gift');
}

function issueGiftCardsFor_(pending, reference) {
  var gifts = (pending.lines || []).filter(function (l) { return l.gift; });
  if (!gifts.length) return;
  var ss = getSS_(), sh = ss.getSheetByName(GIFT_CARDS_TAB);
  if (!sh) { sh = ss.insertSheet(GIFT_CARDS_TAB); sh.appendRow(GIFT_CARDS_HEADER); }
  var buyer = pending.customer || {};
  gifts.forEach(function (g) {
    var code = 'SANCHA-GIFT-' + randToken_(4) + '-' + randToken_(4);
    sh.appendRow([code, new Date(), g.price, g.price, CURRENCY, 'Active',
      buyer.name || '', buyer.email || '', g.recipientName || '', g.recipientEmail || '',
      g.buyerMessage || '', reference, '', '']);
    try { sendGiftCard_(code, g, buyer); }
    catch (mailErr) { console.error('gift card email failed for ' + code + ': ' + mailErr); }
  });
}

// Fetch a QR PNG for `text` from a free, keyless generator; returns a Blob (named
// for inlining) or null on any failure, so a gift email never fails over the QR.
function qrBlob_(text) {
  try {
    var resp = UrlFetchApp.fetch('https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=8&data=' +
      encodeURIComponent(text), { muteHttpExceptions: true });
    return resp.getResponseCode() === 200 ? resp.getBlob().setName('giftqr.png') : null;
  } catch (e) { console.error('QR generation failed: ' + e); return null; }
}

// The gift-card QR encodes a SHOP link that carries the code (?gc=…). A customer
// scanning it with their phone lands on the shop (with the card auto-applied at
// checkout); the in-store staff scanner reads the same QR and pulls the code out.
function giftQrTarget_(code) { return SITE_URL + '/?gc=' + encodeURIComponent(code) + '#tins'; }

function sendGiftCard_(code, g, buyer) {
  var amount = gbp_(g.price);
  var qr = qrBlob_(giftQrTarget_(code));        // inline QR → shop link carrying the code (null if it fails)
  var qrImg = qr ? ('<p style="margin:16px 0 0;text-align:center;"><img src="cid:giftqr" alt="Gift card QR code" ' +
    'width="150" height="150" style="display:inline-block;border:0;background:#fff;padding:8px;border-radius:12px;"></p>' +
    '<p style="margin:6px 0 0;text-align:center;color:' + C_STONE + ';font-size:12px;">Scan to shop online, or show this in store to redeem</p>') : '';
  function opt_(html) {
    var o = { name: FROM_NAME, replyTo: REPLY_TO, htmlBody: brandEmail_(html) };
    if (qr) o.inlineImages = { giftqr: qr.copyBlob() };   // fresh copy per email
    return Object.assign(o, fromOpt_());
  }
  // To the recipient (the gift itself), when a recipient email was given.
  if (g.recipientEmail) {
    GmailApp.sendEmail(g.recipientEmail, 'You\'ve received a SANcha gift card',
      giftText_(code, amount, buyer.name, g.buyerMessage),
      opt_(giftInner_(code, amount, g.recipientName, buyer.name, g.buyerMessage, null, qrImg)));
  }
  // To the buyer (purchase confirmation + the code, in case they're self-gifting
  // or the recipient address bounces).
  if (buyer.email && buyer.email !== g.recipientEmail) {
    var note = g.recipientEmail ? ('We\'ve emailed it to ' + escHtml_(g.recipientName || g.recipientEmail) + '.') :
                                  'Here\'s the code to pass on whenever you like.';
    GmailApp.sendEmail(buyer.email, 'Your SANcha gift card purchase',
      'Thank you for your SANcha gift card purchase (' + amount + ').\nCode: ' + code +
        (g.recipientEmail ? ('\nSent to ' + (g.recipientName || g.recipientEmail)) : '') + '\n\n' + SITE_URL,
      opt_(giftInner_(code, amount, buyer.name, buyer.name, '', note, qrImg)));
  }
}

// Branded inner HTML for a gift-card email: headline, amount, code box, optional
// message, QR, redeem note, CTA.
function giftInner_(code, amount, toName, fromName, message, overrideNote, qrImg) {
  return '' +
    '<h1 style="margin:0 0 6px;color:' + C_GREEN + ';font-size:24px;font-weight:normal;">A SANcha gift card</h1>' +
    '<p style="margin:0 0 4px;color:' + C_MAROON + ';font-size:13px;letter-spacing:.08em;text-transform:uppercase;">Worth ' + amount + '</p>' +
    '<p style="margin:16px 0 0;color:' + C_GREEN + ';font-size:15px;line-height:1.6;">' +
      (fromName ? ('A gift' + (toName ? ' for ' + escHtml_(toName) : '') + ' from ' + escHtml_(fromName) + '.') : 'Enjoy your SANcha gift card.') + '</p>' +
    (message ? '<p style="margin:12px 0 0;color:' + C_GREEN + ';font-size:15px;line-height:1.6;font-style:italic;">&ldquo;' + escHtml_(message) + '&rdquo;</p>' : '') +
    '<p style="margin:18px 0 0;text-align:center;"><span style="display:inline-block;background:' + C_CREAM +
      ';border:1px dashed ' + C_STONE + ';border-radius:10px;padding:14px 22px;color:' + C_GREEN +
      ';font-size:20px;letter-spacing:.06em;font-weight:bold;">' + escHtml_(code) + '</span></p>' +
    (qrImg || '') +
    '<p style="margin:18px 0 0;color:' + C_GREEN + ';font-size:15px;line-height:1.6;">' +
      (overrideNote || 'Enter this code at checkout to spend it — online or in store. You can use it across several orders until the balance runs out.') + '</p>' +
    ctaButton_(SITE_URL + '#tins', 'Shop the matcha');
}
function giftText_(code, amount, fromName, message) {
  return 'You\'ve received a SANcha gift card worth ' + amount + '!' +
    (fromName ? ('\nFrom: ' + fromName) : '') + (message ? ('\nMessage: ' + message) : '') +
    '\n\nYour code: ' + code +
    '\nEnter it at checkout to spend it, online or in store. It can be used across several orders until the balance runs out.\n\n' + SITE_URL;
}

/* --- Staff lookup / in-store redemption (gift cards + loyalty free tins) ---
 * Powers a private staff page. Each staff member has their own PIN + name (a
 * 'Staff' tab [PIN | Name]); the audit log records who redeemed. One code field
 * accepts either a gift card (SANCHA-GIFT-…, draws down a balance) or a loyalty
 * free-tin voucher (SANCHA-TIN-…, single-use, no balance). lookup returns the
 * card/voucher + its redemption history; redeem logs it, and staff charge any
 * remainder (gift) or ring the free tin up as a £0 sale (voucher) on SumUp. */
function staffGift_(req, doRedeem) {
  var who = staffName_(req.pin);
  if (!who) return { error: 'Not authorised' };
  var code = String(req.code || '').trim();

  // Gift card (SANCHA-GIFT-…) — draws down a balance.
  var g = findGiftCard_(code);
  if (g) {
    var bal = round2_(Number(g.balance) || 0);
    if (!doRedeem) {
      return { ok: true, kind: 'gift', staff: who, code: g.code, balance: bal, status: String(g.status || 'Active'),
               originalValue: round2_(Number(g.originalValue) || 0),
               recipientName: String(g.recipientName || ''), buyerName: String(g.buyerName || ''),
               history: giftHistory_(g.code) };
    }
    var amt = round2_(Number(req.amount) || 0);
    if (amt <= 0) return { error: 'Enter an amount to redeem.' };
    if (amt > bal) return { error: 'Amount exceeds the ' + gbp_(bal) + ' balance.' };
    var newBal = round2_(bal - amt);
    var sh = getSS_().getSheetByName(GIFT_CARDS_TAB);
    sh.getRange(g.row, g.iBal + 1).setValue(newBal);
    if (g.iStatus > -1) sh.getRange(g.row, g.iStatus + 1).setValue(newBal <= 0 ? 'Redeemed' : 'Active');
    stampByHeader_(sh, g.row, { lastused: new Date() });
    logGiftRedemption_(g.code, amt, newBal, 'In-store', who, String(req.note || '').trim());
    return { ok: true, kind: 'gift', staff: who, code: g.code, redeemed: amt, balance: newBal,
             status: newBal <= 0 ? 'Redeemed' : 'Active', history: giftHistory_(g.code) };
  }

  // Loyalty free-tin voucher (SANCHA-TIN-…) — one free tin, single use, no balance.
  var v = findVoucher_(code);
  if (v) return staffVoucher_(v, who, doRedeem, req);

  return { error: 'Code not found — check it’s a gift card or free-tin code.' };
}

// In-store redemption of a loyalty free-tin voucher. There is no balance: the code
// is either Unused (redeemable) or already used. Redeeming marks it Redeemed, logs
// it for audit, and deducts the free tin from stock here — a free tin given away in
// store never goes through SumUp (a genuine £0 sale isn't recorded), so the normal
// in-store stock sync can't see it. The same code can also be used online; the
// shared Status column enforces single use across both channels.
function staffVoucher_(v, who, doRedeem, req) {
  var status = String(v.status || 'Unused').trim();
  var used = status.toLowerCase() !== 'unused';
  if (!doRedeem) {
    return { ok: true, kind: 'voucher', staff: who, code: v.code, status: status || 'Unused',
             used: used, freeTin: FREE_TIN_PRODUCT, history: giftHistory_(v.code) };
  }
  if (used) return { error: 'This free-tin code has already been used.' };
  var vsh = getSS_().getSheetByName(LOYALTY_VOUCHERS_TAB);
  if (v.iStatus > -1) vsh.getRange(v.row, v.iStatus + 1).setValue('Redeemed');
  stampByHeader_(vsh, v.row, { redeemed: new Date(), orderref: 'In-store' });
  logGiftRedemption_(v.code, 0, 0, 'In-store', who, String(req.note || '').trim());
  // Deduct the free tin (FREE_TIN_PRODUCT, e.g. IKI) from the sheet. Best-effort: a
  // stock hiccup must never fail a redemption the staff member has already made.
  try {
    if (FREE_TIN_MODE === 'product') {
      var fp = loadProducts_()[normKey_(FREE_TIN_PRODUCT)];
      if (fp && fp.stock != null && fp.stockCol) decrementStock_([{ key: fp.key, name: fp.name, qty: 1 }]);
    }
  } catch (stkErr) { console.error('free-tin stock decrement failed: ' + stkErr); }
  return { ok: true, kind: 'voucher', staff: who, code: v.code, status: 'Redeemed',
           used: true, freeTin: FREE_TIN_PRODUCT, history: giftHistory_(v.code) };
}

// Sell a gift card at the till: mint a new code (paid on the SumUp machine
// separately) and email it to the recipient if an address was given. Staff can
// also read/copy the code off the page to text it. Mirrors an online purchase's
// minting (issueGiftCardsFor_) but without a website order. Amount validated
// server-side against GIFT_MIN/GIFT_MAX. Gift cards aren't a Tins/Shop product,
// so the SumUp sale is ignored by stock sync — no stock impact.
function staffIssue_(req) {
  var who = staffName_(req.pin);
  if (!who) return { error: 'Not authorised' };
  var amt = round2_(Number(req.amount) || 0);
  if (amt < GIFT_MIN || amt > GIFT_MAX)
    return { error: 'Amount must be between ' + gbp_(GIFT_MIN) + ' and ' + gbp_(GIFT_MAX) + '.' };

  var ss = getSS_(), sh = ss.getSheetByName(GIFT_CARDS_TAB);
  if (!sh) { sh = ss.insertSheet(GIFT_CARDS_TAB); sh.appendRow(GIFT_CARDS_HEADER); }
  var recipName  = String(req.recipientName  || '').trim();
  var recipEmail = String(req.recipientEmail || '').trim();
  var recipPhone = String(req.recipientPhone || '').trim();
  var method     = String(req.deliveryMethod || 'email').trim().toLowerCase();  // email | sms | both
  var message    = String(req.message || '').trim();
  var note       = String(req.note || '').trim();
  var code = 'SANCHA-GIFT-' + randToken_(4) + '-' + randToken_(4);
  // GIFT_CARDS_HEADER: Code,Issued,OriginalValue,Balance,Currency,Status,BuyerName,
  // BuyerEmail,RecipientName,RecipientEmail,Message,OrderRef,LastUsed,Notes
  // Phone + chosen delivery method are recorded in Notes (no schema change).
  var notes = 'Issued in store by ' + who + ' · send: ' + method + (recipPhone ? ' · ' + recipPhone : '');
  sh.appendRow([code, new Date(), amt, amt, CURRENCY, 'Active',
    '', '', recipName, recipEmail, message,
    'In-store' + (note ? ' ' + note : ''), '', notes]);

  // Email only when the chosen method includes email. SMS is handled by staff
  // texting the code from the shop phone (no SMS gateway), so there's nothing to
  // send here — the staff page surfaces a one-tap pre-filled text.
  var emailed = false;
  if ((method === 'email' || method === 'both') && recipEmail) {
    try {
      sendGiftCard_(code, { price: amt, recipientName: recipName, recipientEmail: recipEmail, buyerMessage: message }, {});
      emailed = true;
    } catch (mailErr) { console.error('in-store gift card email failed for ' + code + ': ' + mailErr); }
  }
  return { ok: true, staff: who, code: code, amount: amt, method: method,
           emailed: emailed, recipientEmail: recipEmail, recipientPhone: recipPhone };
}

// Verify a staff PIN and return their name. A 'Staff' tab [PIN | Name] lets each
// person have their own PIN (so the page greets them + the log records who). Falls
// back to a single STAFF_PIN Script property (name 'Staff'). No Staff tab AND no
// STAFF_PIN = feature disabled (never silently open). Returns name or null.
function staffName_(pin) {
  pin = String(pin || '').trim();
  if (!pin) return null;
  var sh = getSS_().getSheetByName(STAFF_TAB);
  if (sh && sh.getLastRow() >= 2) {
    var vals = sh.getDataRange().getValues();
    for (var r = 1; r < vals.length; r++) {
      if (String(vals[r][0]).trim() === pin) return String(vals[r][1] || 'Staff').trim() || 'Staff';
    }
    return null;
  }
  var single = cfg_('STAFF_PIN');
  return (single && pin === single) ? 'Staff' : null;
}

// Step 1 of the staff page: verify the PIN, greet by name.
function staffLogin_(req) {
  var who = staffName_(req.pin);
  return who ? { ok: true, name: who } : { error: 'Incorrect PIN. Please try again.' };
}

// Append one row per redemption (online or in-store) to the Gift Card Log, for audit.
function logGiftRedemption_(code, amount, balanceAfter, channel, by, ref) {
  try {
    var ss = getSS_(), sh = ss.getSheetByName(GIFT_LOG_TAB);
    if (!sh) { sh = ss.insertSheet(GIFT_LOG_TAB); sh.appendRow(GIFT_LOG_HEADER); }
    sh.appendRow([new Date(), code, round2_(amount), round2_(balanceAfter), channel || '', by || '', ref || '']);
  } catch (err) { console.error('logGiftRedemption_ failed: ' + err); }
}

// Redemption history for a code (most recent first) from the Gift Card Log.
function giftHistory_(code) {
  var sh = getSS_().getSheetByName(GIFT_LOG_TAB);
  if (!sh || sh.getLastRow() < 2) return [];
  var vals = sh.getDataRange().getValues();
  var head = vals[0].map(function (h) { return String(h).trim().toLowerCase(); });
  var iT = head.indexOf('timestamp'), iC = head.indexOf('code'), iA = head.indexOf('redeemed'),
      iB = head.indexOf('balance after'), iCh = head.indexOf('channel'), iBy = head.indexOf('by');
  var key = String(code).trim().toLowerCase(), out = [];
  for (var r = 1; r < vals.length; r++) {
    if (String(vals[r][iC] || '').trim().toLowerCase() !== key) continue;
    var t = vals[r][iT];
    out.push({ time: t instanceof Date ? t.toISOString() : String(t),
               amount: round2_(Number(vals[r][iA]) || 0), balance: round2_(Number(vals[r][iB]) || 0),
               channel: String(vals[r][iCh] || ''), by: iBy > -1 ? String(vals[r][iBy] || '') : '' });
  }
  return out.reverse();
}

/* --- SumUp REST helper ---------------------------------------------------- */
function sumup_(method, path, body) {
  var opts = {
    method: method,
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + cfg_('SUMUP_API_KEY') },
    muteHttpExceptions: true
  };
  if (body) opts.payload = JSON.stringify(body);
  var resp = UrlFetchApp.fetch(SUMUP_API + path, opts);
  var code = resp.getResponseCode(), text = resp.getContentText();
  if (code < 200 || code >= 300) throw new Error('SumUp ' + code + ': ' + text);
  return text ? JSON.parse(text) : {};
}

/* --- Catalogue + stock (from the sheet) ----------------------------------- */
// Returns { key: { key, name, price(Number), stock(Number|null), tab, row } }
function loadProducts_() {
  var out = {};
  ['Tins', 'Shop'].forEach(function (tab) {
    var sh = getSS_().getSheetByName(tab);
    if (!sh) return;
    var values = sh.getDataRange().getValues();
    if (values.length < 2) return;
    var head = values[0].map(function (h) { return String(h).trim().toLowerCase(); });
    var iName = head.indexOf('name') > -1 ? head.indexOf('name') : head.indexOf('title');
    var iPrice = head.indexOf('price'), iStock = head.indexOf('stock');
    for (var r = 1; r < values.length; r++) {
      var name = String(values[r][iName] || '').trim();
      if (!name) continue;
      out[normKey_(name)] = {
        key: normKey_(name),
        name: name,
        price: parsePrice_(values[r][iPrice]),
        stock: iStock > -1 && values[r][iStock] !== '' ? Number(values[r][iStock]) : null,
        tab: tab, row: r + 1, stockCol: iStock > -1 ? iStock + 1 : null
      };
    }
  });
  return out;
}

function decrementStock_(lines) {
  var products = loadProducts_();
  lines.forEach(function (l) {
    var p = products[l.key];
    if (!p || p.stock == null || !p.stockCol) return;
    var sh = getSS_().getSheetByName(p.tab);
    sh.getRange(p.row, p.stockCol).setValue(Math.max(0, p.stock - l.qty));
  });
}

/* --- Orders tab + pending stash ------------------------------------------- */
var ORDERS_HEADER = ['Timestamp','Reference','Status','Name','Email','Phone','Address','Postcode','Items','Total','Currency','Tracking','Dispatched'];
function recordOrder_(co, pending) {
  var ss = getSS_();
  var sh = ss.getSheetByName('Orders');
  if (!sh) { sh = ss.insertSheet('Orders'); sh.appendRow(ORDERS_HEADER); }
  var c = pending.customer || {};
  var items = (pending.lines || []).map(function (l) { return l.qty + '× ' + l.name; }).join(', ');
  // Tracking + Dispatched are filled later by the client (triggers the dispatch email).
  sh.appendRow([new Date(), co.checkout_reference, co.status, c.name || '', c.email || '', c.phone || '', c.address || '', c.postcode || '', items, pending.total, co.currency || CURRENCY, '', '']);
}
function stashPending_(ref, data) { props_().setProperty('PENDING_' + ref, JSON.stringify(data)); }
function popPending_(ref) {
  var k = 'PENDING_' + ref, v = props_().getProperty(k);
  if (v) props_().deleteProperty(k);
  return v ? JSON.parse(v) : null;
}

/* --- Emails --------------------------------------------------------------- */
var FROM_NAME = 'SANcha Matcha';
var FROM_EMAIL = 'orders@sanchamatcha.co.uk';          // branded sender (see fromOpt_)
var REPLY_TO  = 'contact@sanchamatcha.co.uk';
var SITE_URL  = 'https://sanchamatcha.co.uk';
var LOGO_URL  = SITE_URL + '/assets/logo-cream.png';   // cream logo for the dark header
// TODO client: approve / replace these thank-you lines.
var THANKYOU_COPY = 'Thank you for your order — every tin is whisked and packed with care. ' +
  'We\'ll email you tracking as soon as it\'s on its way.';
// Used when the order is a gift card only (digital — nothing ships, no tracking).
var GIFT_THANKYOU_COPY = 'Thank you for your purchase! Your gift card code has been emailed to the ' +
  'recipient, with a copy to you. It can be spent at checkout online or in store, across several ' +
  'orders until the balance runs out.';
// Shown as a dedicated "Delivery" line on the receipt (physical orders only).
var DELIVERY_ESTIMATE = 'Dispatched within 1–2 working days &middot; Royal Mail delivery in 2–3 days';

// True if the order contains anything that physically ships (i.e. not gift-card-only).
function hasPhysical_(pending) {
  return (pending.lines || []).some(function (l) { return !l.gift; });
}
// Business details for the receipt footer (legal name + registered address + VAT).
var BUSINESS_FOOTER = 'VS Partners Ltd trading as SANcha &middot; ' +
  '3rd Floor, 86-90 Paul Street, London, England, EC2A 4NE' +
  ' &middot; Company No. 16185759' +
  (VAT_NUMBER ? ' &middot; VAT ' + VAT_NUMBER : '') + '<br>sanchamatcha.co.uk';

/* Send FROM the branded orders@ address — but ONLY once it's been set up as a
 * verified "Send mail as" alias on the sending Gmail account (Gmail ▸ Settings ▸
 * Accounts ▸ Send mail as). Until then, including an unverified `from` throws, so
 * we fall back to the account's own address and the branded FROM_NAME. */
function fromOpt_() {
  try {
    if (FROM_EMAIL && GmailApp.getAliases().indexOf(FROM_EMAIL) > -1) return { from: FROM_EMAIL };
  } catch (e) { /* no alias access → fall through */ }
  return {};
}

// Brand palette (kept in sync with index.html :root)
var C_GREEN = '#293D30', C_CREAM = '#FFF4D6', C_MAROON = '#6C2C25',
    C_STONE = '#c9b79a', C_LINE = '#e7ddbe';

function gbp_(n) { return '£' + (Number(n) || 0).toFixed(2); }

/* Run this ONCE from the Apps Script editor (Run ▸ authorizeAndPreviewEmail) to
 * grant the Gmail (gmail.send) permission and send yourself a sample of the
 * branded confirmation email. Clears the "authorization required" error that
 * otherwise makes order emails fail silently. Sends to the signed-in owner. */
function authorizeAndPreviewEmail() {
  var co = { checkout_reference: 'SANCHA-TEST-0001', status: 'PAID', currency: 'GBP' };
  var pending = {
    lines: [{ name: 'IKI', qty: 1, price: 24 }, { name: 'YUAN', qty: 2, price: 26 }],
    subtotal: 76, shipping: 0, total: 76,
    customer: {
      name: 'Test Buyer', email: Session.getActiveUser().getEmail(),
      address: '1 Test Street, Testville', postcode: 'TE5 7ST'
    }
  };
  sendConfirmation_(co, pending);
}

function sendConfirmation_(co, pending) {
  var c = pending.customer || {};
  if (!c.email) return;
  GmailApp.sendEmail(c.email, 'Your SANcha order ' + co.checkout_reference,
    confirmationText_(co, pending), Object.assign({   // plain-text fallback
      name: FROM_NAME,
      replyTo: REPLY_TO,
      htmlBody: confirmationHtml_(co, pending)
    }, fromOpt_()));
}

// Plain-text fallback for clients that don't render HTML.
function confirmationText_(co, pending) {
  var lines = (pending.lines || []).map(function (l) {
    return '  ' + l.qty + ' x ' + l.name + '  ' + gbp_(l.price * l.qty);
  }).join('\n');
  var physical = hasPhysical_(pending);
  var t = (physical ? 'Thank you for your order!' : 'Thank you for your gift card purchase!') +
    '\n\nOrder ' + co.checkout_reference + '\n\n' + lines +
    '\n\nSubtotal: ' + gbp_(pending.subtotal != null ? pending.subtotal : pending.total);
  if (physical) t += '\nShipping: ' + (pending.shipping ? gbp_(pending.shipping) : 'Free');
  if (pending.discount) t += '\n' + (pending.codeType === 'voucher' ? 'Free tin' : 'Gift card') + ': -' + gbp_(pending.discount);
  t += '\nTotal: ' + gbp_(pending.total);
  if (VAT_MODE === 'inc') t += '\n\nIncludes VAT (' + Math.round(VAT_RATE * 100) + '%): ' + gbp_(vatIncluded_(pending.total)) +
    (VAT_NUMBER ? '\nVAT no. ' + VAT_NUMBER : '');
  t += physical ? ('\n\nDelivery: ' + DELIVERY_ESTIMATE.replace(/&middot;/g, '·'))
                : '\n\nYour gift card code has been emailed to the recipient (and a copy to you).';
  t += '\n\n' + SITE_URL;
  return t;
}

// On-brand HTML confirmation. Table layout + inline styles for email-client
// compatibility; absolute image/URL paths; web-safe font fallbacks.
function confirmationHtml_(co, pending) {
  var c = pending.customer || {};
  var rows = (pending.lines || []).map(function (l) {
    return '<tr>' +
      '<td style="padding:10px 0;border-bottom:1px solid ' + C_LINE + ';color:' + C_GREEN + ';font-size:15px;">' +
        '<strong>' + l.qty + '&times;</strong> ' + escHtml_(l.name) + '</td>' +
      '<td align="right" style="padding:10px 0;border-bottom:1px solid ' + C_LINE + ';color:' + C_GREEN + ';font-size:15px;white-space:nowrap;">' +
        gbp_(l.price * l.qty) + '</td></tr>';
  }).join('');

  var physical = hasPhysical_(pending);
  var hasBreak = pending.subtotal != null;
  var shipTxt = pending.shipping ? gbp_(pending.shipping) : 'Free';
  var discRow = pending.discount
    ? totalRow_(pending.codeType === 'voucher' ? 'Free tin' : 'Gift card', '&minus;' + gbp_(pending.discount), false)
    : '';
  var totalsRows =
    (hasBreak ? totalRow_('Subtotal', gbp_(pending.subtotal), false) +
                (physical ? totalRow_('Shipping', shipTxt, false) : '') : '') +
    discRow +
    totalRow_('Total', gbp_(pending.total), true);

  var addr = [c.name, c.address, c.postcode].filter(function (x) { return x; })
    .map(escHtml_).join('<br>');

  return '' +
  '<!doctype html><html><body style="margin:0;padding:0;background:' + C_LINE + ';">' +
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:' + C_LINE + ';padding:24px 0;">' +
    '<tr><td align="center">' +
      '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:' + C_CREAM + ';border-radius:14px;overflow:hidden;font-family:Georgia,\'Times New Roman\',serif;">' +
        // header
        '<tr><td align="center" style="background:' + C_GREEN + ';padding:28px 24px;">' +
          '<img src="' + LOGO_URL + '" alt="SANcha Matcha" width="150" style="display:block;border:0;max-width:150px;height:auto;"></td></tr>' +
        // body
        '<tr><td style="padding:32px 32px 8px;">' +
          '<h1 style="margin:0 0 6px;color:' + C_GREEN + ';font-size:24px;font-weight:normal;">Thank you for your order</h1>' +
          '<p style="margin:0 0 4px;color:' + C_MAROON + ';font-size:13px;letter-spacing:.08em;text-transform:uppercase;">Order ' + escHtml_(co.checkout_reference) + '</p>' +
          '<p style="margin:16px 0 0;color:' + C_GREEN + ';font-size:15px;line-height:1.6;">' + escHtml_(physical ? THANKYOU_COPY : GIFT_THANKYOU_COPY) + '</p>' +
        '</td></tr>' +
        // order summary
        '<tr><td style="padding:16px 32px 8px;">' +
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">' + rows + totalsRows + '</table>' +
          (VAT_MODE === 'inc' ? '<p style="margin:10px 0 0;color:' + C_STONE + ';font-size:12px;">Includes VAT (' +
            Math.round(VAT_RATE * 100) + '%): ' + gbp_(vatIncluded_(pending.total)) +
            (VAT_NUMBER ? ' &middot; VAT no. ' + escHtml_(VAT_NUMBER) : '') + '</p>' : '') +
        '</td></tr>' +
        // delivery estimate + address — physical orders only (gift cards are emailed)
        (physical
          ? '<tr><td style="padding:16px 32px 0;">' +
              '<p style="margin:0 0 6px;color:' + C_MAROON + ';font-size:12px;letter-spacing:.08em;text-transform:uppercase;">Delivery</p>' +
              '<p style="margin:0;color:' + C_GREEN + ';font-size:15px;line-height:1.5;">' + DELIVERY_ESTIMATE + '</p></td></tr>' +
            (addr ? '<tr><td style="padding:16px 32px;">' +
              '<p style="margin:0 0 6px;color:' + C_MAROON + ';font-size:12px;letter-spacing:.08em;text-transform:uppercase;">Delivering to</p>' +
              '<p style="margin:0;color:' + C_GREEN + ';font-size:15px;line-height:1.5;">' + addr + '</p></td></tr>' : '')
          : '<tr><td style="padding:16px 32px;">' +
              '<p style="margin:0 0 6px;color:' + C_MAROON + ';font-size:12px;letter-spacing:.08em;text-transform:uppercase;">Your gift card</p>' +
              '<p style="margin:0;color:' + C_GREEN + ';font-size:15px;line-height:1.5;">The code has been emailed to the recipient, with a copy to you — spend it online at checkout or in store.</p></td></tr>') +
        // footer
        '<tr><td style="padding:24px 32px 32px;border-top:1px solid ' + C_LINE + ';">' +
          '<p style="margin:0;color:' + C_GREEN + ';font-size:13px;line-height:1.6;">Questions? Just reply to this email and it\'ll reach us at ' + REPLY_TO + '.</p>' +
          '<p style="margin:12px 0 0;color:' + C_STONE + ';font-size:12px;">' + BUSINESS_FOOTER + '</p>' +
        '</td></tr>' +
      '</table>' +
    '</td></tr>' +
  '</table></body></html>';
}

function totalRow_(label, value, bold) {
  var w = bold ? 'bold' : 'normal';
  var top = bold ? 'border-top:2px solid ' + C_GREEN + ';' : '';
  var size = bold ? '17px' : '14px';
  return '<tr>' +
    '<td style="padding:8px 0;' + top + 'color:' + C_GREEN + ';font-size:' + size + ';font-weight:' + w + ';">' + label + '</td>' +
    '<td align="right" style="padding:8px 0;' + top + 'color:' + C_GREEN + ';font-size:' + size + ';font-weight:' + w + ';white-space:nowrap;">' + value + '</td></tr>';
}

function escHtml_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function sendAlert_(co, pending) {
  var to = cfg_('ORDER_ALERT_TO');
  if (!to) return;
  var c = pending.customer || {};
  var items = (pending.lines || []).map(function (l) { return l.qty + '× ' + l.name; }).join(', ');
  GmailApp.sendEmail(to, 'New SANcha order ' + co.checkout_reference,
    'Reference: ' + co.checkout_reference +
    '\nCustomer: ' + (c.name || '') + ' <' + (c.email || '') + '>' +
    '\nPhone: ' + (c.phone || '') +
    '\nShip to: ' + (c.address || '') + ', ' + (c.postcode || '') +
    '\nItems: ' + items + '\nTotal: £' + pending.total,
    Object.assign({ name: FROM_NAME, replyTo: c.email || REPLY_TO }, fromOpt_()));
}

/* --- Back-in-stock waitlist (per product) ---------------------------------
 * Separate from the general launch list (that posts to the forms project). Here
 * each signup is tied to a SPECIFIC sold-out product so we can email exactly the
 * people waiting on it when it's restocked. Stored in a "Waitlist" tab. */
// Own tab — do NOT reuse the general launch-list "Waitlist" tab (different columns).
var WAITLIST_TAB = 'Stock Waitlist';
var WAITLIST_HEADER = ['Timestamp','ProductKey','Product','Name','Email','Status','Notified'];

// doPost action: a customer asks to be told when a sold-out product is restocked.
function notifyMe_(req) {
  var email = String(req.email || '').trim();
  var name  = String(req.name  || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('valid email required');

  var p = loadProducts_()[normKey_(req.product || req.id || req.name)];
  if (!p) throw new Error('unknown product');

  var ss = getSS_(), sh = ss.getSheetByName(WAITLIST_TAB);
  if (!sh) { sh = ss.insertSheet(WAITLIST_TAB); sh.appendRow(WAITLIST_HEADER); }

  // Dedup: if this email is already 'Waiting' for this product, don't add again.
  var rows = sh.getDataRange().getValues();
  for (var r = 1; r < rows.length; r++) {
    if (normKey_(rows[r][1]) === p.key &&
        String(rows[r][4]).trim().toLowerCase() === email.toLowerCase() &&
        String(rows[r][5]).trim().toLowerCase() === 'waiting') {
      return { ok: true, already: true };
    }
  }
  sh.appendRow([new Date(), p.key, p.name, name, email, 'Waiting', '']);
  try { sendWaitlistConfirm_(email, name, p.name); }
  catch (mailErr) { console.error('waitlist confirm email failed: ' + mailErr); }
  return { ok: true };
}

/* --- Installable onEdit: dispatch emails + restock notifications ----------
 * ONE trigger on the product/orders spreadsheet. Run installTriggers() ONCE
 * from the editor to create it (and grant the permissions).
 *   - type a Royal Mail tracking number into Orders ▸ Tracking  → dispatch email
 *   - raise a sold-out stock cell in Tins/Shop above 0          → back-in-stock blast
 * Only single-cell edits fire (uses e.value / e.oldValue), so a paste or bulk
 * edit can't accidentally trigger a blast. */
function onSheetEdit_(e) {
  try {
    if (!e || !e.range) return;
    var sh = e.range.getSheet(), tab = sh.getName();
    if (tab === 'Orders') return onOrdersEdit_(e, sh);
    if (tab === 'Tins' || tab === 'Shop') return onStockEdit_(e, sh);
    if (tab === LOYALTY_REDEMPTIONS_TAB) return onLoyaltyEdit_(e, sh);
  } catch (err) { console.error('onSheetEdit_ failed: ' + err); }
}

// 0-based index of a header (case-insensitive), or -1.
function headerIndex_(sh, name) {
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0]
    .map(function (h) { return String(h).trim().toLowerCase(); })
    .indexOf(String(name).toLowerCase());
}

// Dispatch email when a Tracking number is entered on an order not yet shipped.
function onOrdersEdit_(e, sh) {
  var iTrack = headerIndex_(sh, 'tracking');
  if (iTrack < 0 || e.range.getColumn() !== iTrack + 1 || e.range.getRow() < 2) return;
  var tracking = String(e.value || e.range.getValue() || '').trim();
  if (!tracking) return;   // cleared, not set

  var col = {};
  sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0]
    .forEach(function (h, i) { col[String(h).trim().toLowerCase()] = i; });
  var row = sh.getRange(e.range.getRow(), 1, 1, sh.getLastColumn()).getValues()[0];

  if (col.dispatched != null && String(row[col.dispatched]).trim()) return;  // already dispatched
  var email = String(row[col.email] || '').trim();
  if (!email) return;
  sendDispatch_(email, {
    name: row[col.name] || '', reference: row[col.reference] || '',
    items: row[col.items] || '', tracking: tracking
  });
  if (col.dispatched != null) sh.getRange(e.range.getRow(), col.dispatched + 1).setValue(new Date());
}

// Back-in-stock blast when a sold-out item is restocked (stock 0/blank → >0).
function onStockEdit_(e, sh) {
  var iStock = headerIndex_(sh, 'stock');
  if (iStock < 0 || e.range.getColumn() !== iStock + 1 || e.range.getRow() < 2) return;
  var oldV = e.oldValue, newV = Number(e.value);
  if (!(newV > 0)) return;
  if (!(oldV === undefined || oldV === '' || Number(oldV) <= 0)) return;  // was in stock → not a restock

  var iName = headerIndex_(sh, 'name'); if (iName < 0) iName = headerIndex_(sh, 'title');
  if (iName < 0) return;
  var name = String(sh.getRange(e.range.getRow(), iName + 1).getValue() || '').trim();
  if (name) notifyWaitlist_(normKey_(name), name);
}

// Email everyone currently 'Waiting' for a product, then mark them 'Notified'
// so a later restock won't email the same people again. New signups after this
// come in as 'Waiting' and get the NEXT restock's email only.
function notifyWaitlist_(productKey, productName) {
  var sh = getSS_().getSheetByName(WAITLIST_TAB);
  if (!sh) return;
  var values = sh.getDataRange().getValues();
  for (var r = 1; r < values.length; r++) {
    if (normKey_(values[r][1]) !== productKey) continue;
    if (String(values[r][5]).trim().toLowerCase() !== 'waiting') continue;
    var email = String(values[r][4] || '').trim(), name = String(values[r][3] || '').trim();
    if (!email) continue;
    try {
      sendBackInStock_(email, name, productName);
      sh.getRange(r + 1, 6).setValue('Notified');
      sh.getRange(r + 1, 7).setValue(new Date());
    } catch (mailErr) { console.error('back-in-stock email failed for ' + email + ': ' + mailErr); }
  }
}

/* --- Loyalty voucher issuance (approve a redemption -> emailed free-tin code) --
 * The forms project records completed-card submissions in the 'Loyalty Redemptions'
 * tab (Status = Pending). A human reviews the serial + photo, then types 'Approved'
 * in the Status column — this fires onLoyaltyEdit_, which mints a single-use code
 * into the 'Loyalty Vouchers' tab, writes it back to the row, marks the serial used,
 * and emails the customer their code. The code is consumed later at checkout (online)
 * or honoured in store. Re-issue is blocked once a code is on the row. */
var LOYALTY_REDEMPTIONS_TAB = 'Loyalty Redemptions';
var LOYALTY_VOUCHERS_TAB    = 'Loyalty Vouchers';
var LOYALTY_VOUCHERS_HEADER = ['Code','Issued','Type','Status','Serial','Email','OrderRef','Redeemed'];

function onLoyaltyEdit_(e, sh) {
  var iStatus = headerIndex_(sh, 'status');
  if (iStatus < 0 || e.range.getColumn() !== iStatus + 1 || e.range.getRow() < 2) return;
  if (String(e.value || '').trim().toLowerCase() !== 'approved') return;   // only act on approval

  var col = {};
  sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0]
    .forEach(function (h, i) { col[String(h).trim().toLowerCase()] = i; });
  var r = e.range.getRow();
  var row = sh.getRange(r, 1, 1, sh.getLastColumn()).getValues()[0];

  // Ensure a 'Voucher Code' column exists (the reviewer sees the issued code there).
  var iCode = col['voucher code'];
  if (iCode == null) { iCode = sh.getLastColumn(); sh.getRange(1, iCode + 1).setValue('Voucher Code'); }
  if (String(row[iCode] || '').trim()) return;   // already issued → no re-issue

  var email  = String(row[col.email]  || '').trim();
  var name   = String(row[col.name]   || '').trim();
  var serial = String(row[col.serial] || '').trim();
  if (!email) return;

  var code = issueLoyaltyVoucher_(serial, email);
  sh.getRange(r, iCode + 1).setValue(code);
  markSerialUsed_(serial, email);
  try { sendLoyaltyCode_(email, name, code); }
  catch (mailErr) { console.error('loyalty code email failed: ' + mailErr); }
}

// Mint a single-use free-tin voucher into the Loyalty Vouchers tab; returns the code.
function issueLoyaltyVoucher_(serial, email) {
  var code = 'SANCHA-TIN-' + randToken_(4) + '-' + randToken_(4);
  var ss = getSS_(), sh = ss.getSheetByName(LOYALTY_VOUCHERS_TAB);
  if (!sh) { sh = ss.insertSheet(LOYALTY_VOUCHERS_TAB); sh.appendRow(LOYALTY_VOUCHERS_HEADER); }
  sh.appendRow([code, new Date(), 'free-tin', 'Unused', serial || '', email || '', '', '']);
  return code;
}

// Random, unambiguous token (no 0/O/1/I) so printed/typed codes aren't misread.
function randToken_(n) {
  var A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', s = '';
  for (var i = 0; i < n; i++) s += A.charAt(Math.floor(Math.random() * A.length));
  return s;
}

// Flip the serial's status to 'Used' in an optional 'Loyalty Serials' tab, so the
// same physical card can't be redeemed twice.
function markSerialUsed_(serial, email) {
  if (!serial) return;
  var sh = getSS_().getSheetByName('Loyalty Serials');
  if (!sh) return;
  var vals = sh.getDataRange().getValues(), key = normKey_(serial);
  for (var r = 1; r < vals.length; r++) {
    if (normKey_(vals[r][0]) === key) { sh.getRange(r + 1, 2).setValue('Used'); return; }
  }
}

function sendLoyaltyCode_(email, name, code) {
  // Same QR as gift cards: a shop link carrying the code (?gc=…). The staff page's
  // scanner pulls the code out of it (and a signed-in staff device is routed straight
  // to the redemption page); a customer scanning it lands on the shop with the code
  // pre-applied. Null on failure → email goes out code-only.
  var qr = qrBlob_(giftQrTarget_(code));
  var qrImg = qr ? ('<p style="margin:0 0 0;text-align:center;"><img src="cid:tinqr" alt="Free tin QR code" ' +
    'width="150" height="150" style="display:inline-block;border:0;background:#fff;padding:8px;border-radius:12px;"></p>' +
    '<p style="margin:6px 0 18px;text-align:center;color:' + C_STONE + ';font-size:12px;">Show this in store to redeem, or scan to shop online</p>') : '';
  var inner =
    '<h1 style="margin:0 0 6px;color:' + C_GREEN + ';font-size:24px;font-weight:normal;">Your free tin is ready</h1>' +
    '<p style="margin:0 0 4px;color:' + C_MAROON + ';font-size:13px;letter-spacing:.08em;text-transform:uppercase;">Six stickers &middot; one free tin</p>' +
    '<p style="margin:16px 0 0;color:' + C_GREEN + ';font-size:15px;line-height:1.6;">Congratulations' + firstName_(name) +
      ' — you\'ve collected all six stickers! Here\'s your single-use code for a free tin of ceremonial matcha.</p>' +
    '<p style="margin:18px 0;text-align:center;"><span style="display:inline-block;background:' + C_CREAM +
      ';border:1px dashed ' + C_STONE + ';border-radius:10px;padding:14px 22px;color:' + C_GREEN +
      ';font-size:20px;letter-spacing:.06em;font-weight:bold;">' + escHtml_(code) + '</span></p>' +
    qrImg +
    '<p style="margin:0;color:' + C_GREEN + ';font-size:15px;line-height:1.6;">Enter it at checkout online, or show this email in store. One use only.</p>' +
    ctaButton_(SITE_URL + '#tins', 'Shop now');
  var opts = { name: FROM_NAME, replyTo: REPLY_TO, htmlBody: brandEmail_(inner) };
  if (qr) opts.inlineImages = { tinqr: qr };
  GmailApp.sendEmail(email, 'Your free tin code — SANcha',
    'Congratulations — you\'ve collected all six stickers!\n\nYour single-use free-tin code: ' + code +
    '\nEnter it at checkout online, or show this email in store. One use only.\n\n' + SITE_URL,
    Object.assign(opts, fromOpt_()));
}

/* TEST — Run ▸ testLoyaltyEmail to send YOURSELF a sample free-tin email (dummy
 * code, nothing written to the sheet) and log whether the QR image was generated. */
function testLoyaltyEmail() {
  var me = Session.getActiveUser().getEmail();
  var qr = qrBlob_(giftQrTarget_('SANCHA-TIN-TEST-TEST'));
  Logger.log('QR generated: ' + (qr ? 'YES (' + qr.getBytes().length + ' bytes)' : 'NO — QR service unreachable'));
  sendLoyaltyCode_(me, 'Test', 'SANCHA-TIN-TEST-TEST');
  Logger.log('Sample free-tin email sent to ' + me);
}

/* Run ONCE from the editor (Run ▸ installTriggers) to create the onEdit trigger
 * and authorize it. Safe to re-run — clears any previous copy first. */
function installTriggers() {
  var id = cfg_('SHEET_ID');
  if (!id) throw new Error('set SHEET_ID in Script properties first');
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'onSheetEdit_') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('onSheetEdit_').forSpreadsheet(id).onEdit().create();
}

/* --- Branded transactional emails (dispatch / waitlist) ------------------- */
function royalMailTrack_(t) {
  return 'https://www.royalmail.com/track-your-item#/tracking-results/' + encodeURIComponent(t);
}
function ctaButton_(href, label) {
  return '<p style="margin:20px 0 0;"><a href="' + href + '" style="display:inline-block;background:' +
    C_GREEN + ';color:' + C_CREAM + ';text-decoration:none;padding:12px 22px;border-radius:999px;font-size:15px;">' +
    label + '</a></p>';
}
function firstName_(name) { return name ? ', ' + escHtml_(String(name).trim().split(/\s+/)[0]) : ''; }

function sendDispatch_(email, o) {
  var url = royalMailTrack_(o.tracking);
  var inner =
    '<h1 style="margin:0 0 6px;color:' + C_GREEN + ';font-size:24px;font-weight:normal;">Your order\'s on its way</h1>' +
    (o.reference ? '<p style="margin:0 0 4px;color:' + C_MAROON + ';font-size:13px;letter-spacing:.08em;text-transform:uppercase;">Order ' + escHtml_(o.reference) + '</p>' : '') +
    '<p style="margin:16px 0 0;color:' + C_GREEN + ';font-size:15px;line-height:1.6;">Good news' + firstName_(o.name) +
      ' — your SANcha order has been dispatched via Royal Mail' + (o.items ? ' (' + escHtml_(o.items) + ')' : '') + '.</p>' +
    '<p style="margin:16px 0 0;color:' + C_GREEN + ';font-size:15px;line-height:1.6;">Tracking number: <strong>' + escHtml_(o.tracking) + '</strong></p>' +
    ctaButton_(url, 'Track your parcel');
  GmailApp.sendEmail(email, 'Your SANcha order is on its way' + (o.reference ? ' (' + o.reference + ')' : ''),
    'Your SANcha order has been dispatched via Royal Mail.\nTracking number: ' + o.tracking +
    '\nTrack it: ' + url + '\n\n' + SITE_URL,
    Object.assign({ name: FROM_NAME, replyTo: REPLY_TO, htmlBody: brandEmail_(inner) }, fromOpt_()));
}

function sendBackInStock_(email, name, product) {
  var inner =
    '<h1 style="margin:0 0 6px;color:' + C_GREEN + ';font-size:24px;font-weight:normal;">It\'s back in stock</h1>' +
    '<p style="margin:0 0 4px;color:' + C_MAROON + ';font-size:13px;letter-spacing:.08em;text-transform:uppercase;">' + escHtml_(product) + '</p>' +
    '<p style="margin:16px 0 0;color:' + C_GREEN + ';font-size:15px;line-height:1.6;">Good news' + firstName_(name) +
      ' — <strong>' + escHtml_(product) + '</strong> is back in stock. Tins tend to go quickly, so grab yours while they last.</p>' +
    ctaButton_(SITE_URL + '#tins', 'Shop now');
  GmailApp.sendEmail(email, product + ' is back in stock — SANcha',
    product + ' is back in stock! Shop now: ' + SITE_URL + '#tins\n\n' + SITE_URL,
    Object.assign({ name: FROM_NAME, replyTo: REPLY_TO, htmlBody: brandEmail_(inner) }, fromOpt_()));
}

function sendWaitlistConfirm_(email, name, product) {
  var inner =
    '<h1 style="margin:0 0 6px;color:' + C_GREEN + ';font-size:24px;font-weight:normal;">You\'re on the list</h1>' +
    '<p style="margin:0 0 4px;color:' + C_MAROON + ';font-size:13px;letter-spacing:.08em;text-transform:uppercase;">' + escHtml_(product) + '</p>' +
    '<p style="margin:16px 0 0;color:' + C_GREEN + ';font-size:15px;line-height:1.6;">Thanks' + firstName_(name) +
      ' — we\'ll email you the moment <strong>' + escHtml_(product) + '</strong> is back in stock. You only need to sign up once.</p>';
  GmailApp.sendEmail(email, 'You\'re on the waiting list — SANcha',
    'Thanks — we\'ll email you the moment ' + product + ' is back in stock.\n\n' + SITE_URL,
    Object.assign({ name: FROM_NAME, replyTo: REPLY_TO, htmlBody: brandEmail_(inner) }, fromOpt_()));
}

// Shared on-brand HTML shell: dark header w/ cream logo, cream card, footer.
function brandEmail_(innerHtml) {
  return '' +
  '<!doctype html><html><body style="margin:0;padding:0;background:' + C_LINE + ';">' +
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:' + C_LINE + ';padding:24px 0;">' +
    '<tr><td align="center">' +
      '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:' + C_CREAM + ';border-radius:14px;overflow:hidden;font-family:Georgia,\'Times New Roman\',serif;">' +
        '<tr><td align="center" style="background:' + C_GREEN + ';padding:28px 24px;">' +
          '<img src="' + LOGO_URL + '" alt="SANcha Matcha" width="150" style="display:block;border:0;max-width:150px;height:auto;"></td></tr>' +
        '<tr><td style="padding:32px 32px 24px;">' + innerHtml + '</td></tr>' +
        '<tr><td style="padding:20px 32px 28px;border-top:1px solid ' + C_LINE + ';">' +
          '<p style="margin:0;color:' + C_GREEN + ';font-size:13px;line-height:1.6;">Questions? Just reply to this email and it\'ll reach us at ' + REPLY_TO + '.</p>' +
          '<p style="margin:12px 0 0;color:' + C_STONE + ';font-size:12px;">' + BUSINESS_FOOTER + '</p>' +
        '</td></tr>' +
      '</table>' +
    '</td></tr>' +
  '</table></body></html>';
}

/* --- In-store stock sync (SumUp in-store sales -> Sheet) -------------------
 * Keeps the Google Sheet as the single source of truth for stock. The website
 * already decrements the Sheet on ONLINE orders; this pulls IN-STORE SumUp sales
 * and decrements the Sheet too, so both channels share one count.
 *
 * DIRECTION: read-only FROM SumUp. SumUp has no public API to WRITE its own
 * catalogue stock, so website sales can't push back into SumUp's in-app number —
 * the Sheet is the master; SumUp's own count will drift and can be ignored.
 *
 * Applies every SUCCESSFUL in-store transaction = any payment_type EXCEPT ECOM
 * (the website's own online orders, already deducted at checkout). So card (POS),
 * CASH, and fully-discounted £0 cash sales all count. Each transaction is applied
 * AT MOST ONCE (logged in a 'Stock Sync' tab), so overlapping windows can't double-count.
 * Items are matched to Tins/Shop by product NAME — in-store sales must be rung up
 * as the named catalogue items (not a custom amount) to be counted; anything
 * unmatched (e.g. a kiosk drink) is harmlessly ignored.
 *
 * SETUP: run installStockSync() ONCE from the editor to schedule it (every 15 min).
 * Needs the LIVE SumUp key + merchant in Script properties — in-store sales live on
 * the real account, not the sandbox. Run syncInStoreStock() by hand to test.
 */
var SUMUP_API_V21     = 'https://api.sumup.com/v2.1';
var STOCK_SYNC_TAB    = 'Stock Sync';
var STOCK_SYNC_HEADER = ['Synced','Transaction code','Sale time','Tins deducted'];
var STOCK_SYNC_SINCE_KEY = 'STOCK_SYNC_SINCE';   // ISO cursor in Script properties

function syncInStoreStock() {
  var mc = cfg_('SUMUP_MERCHANT');
  if (!mc) { console.error('stock sync: SUMUP_MERCHANT not set'); return; }

  // Incremental: from the saved cursor (first run = now, so no retroactive apply)
  // to now. oldest_time is inclusive, so the boundary txn is re-seen next run and
  // deduped — no gaps, no doubles.
  var sinceIso = cfg_(STOCK_SYNC_SINCE_KEY) || new Date().toISOString();
  var nowIso   = new Date().toISOString();

  var processed = loadProcessedTxns_();        // { transaction_code: true }
  var sales     = listPosSales_(mc, sinceIso); // [{ id, code, time }] (SUCCESSFUL in-store: card + cash)
  var ss = getSS_(), applied = 0;

  sales.forEach(function (t) {
    if (!t.code || processed[t.code]) return;
    var lines;
    try {
      lines = txnProductLines_(getTxnDetail_(mc, t));   // [{ key, name, qty }]
    } catch (err) {
      console.error('stock sync: detail fetch failed for ' + t.code + ': ' + err);
      return;   // leave it for the next run (cursor only advances past clean passes)
    }
    if (lines.length) {
      decrementStock_(lines);
      recordStockSync_(ss, t, lines);   // log only real deductions — drinks aren't recorded
      applied++;
    }
    processed[t.code] = true;
  });

  props_().setProperty(STOCK_SYNC_SINCE_KEY, nowIso);
  console.log('stock sync: applied ' + applied + ' of ' + sales.length + ' in-store sales since ' + sinceIso);
}

// List SUCCESSFUL in-store sales created at/after sinceIso, following the cursor
// links until the pages run out. In-store = every payment_type EXCEPT ECOM (the
// website's online orders, already deducted at checkout) — so this includes POS
// (card at the till), CASH, and fully-discounted £0 cash sales. We filter here,
// not via `statuses`/`payment_types` query params (SumUp rejects those arrays).
function listPosSales_(mc, sinceIso) {
  var out = [], guard = 0;
  var base = SUMUP_API_V21 + '/merchants/' + encodeURIComponent(mc) + '/transactions/history?limit=100';
  var url  = base + '&oldest_time=' + encodeURIComponent(sinceIso);
  while (url && guard++ < 50) {
    var page  = sumupGet_(url);
    var items = page.items || (Array.isArray(page) ? page : []);
    items.forEach(function (it) {
      if (String(it.payment_type).toUpperCase() === 'ECOM') return;       // online — already deducted by the website
      if (String(it.status).toUpperCase() !== 'SUCCESSFUL') return;       // skip failed/refunded
      out.push({ id: it.id, code: it.transaction_code, time: it.timestamp });
    });
    var ref = nextRef_(page);
    url = ref ? (base + '&oldest_ref=' + encodeURIComponent(ref)) : '';
  }
  return out;
}

// The oldest_ref cursor from a history page's rel="next" link, if any. SumUp's
// next-link href is a relative fragment that's awkward to use directly, so we pull
// just the cursor out of it and rebuild the next URL on our own base — robust.
function nextRef_(page) {
  var links = (page && page.links) || [];
  for (var i = 0; i < links.length; i++) {
    if (String(links[i].rel) !== 'next' || !links[i].href) continue;
    var m = String(links[i].href).match(/oldest_ref=([^&]+)/);
    if (m) return decodeURIComponent(m[1]);
  }
  return '';
}

// Full detail for one transaction (the history list omits line items).
function getTxnDetail_(mc, t) {
  var q = t.id ? ('id=' + encodeURIComponent(t.id)) : ('transaction_code=' + encodeURIComponent(t.code));
  return sumupGet_(SUMUP_API_V21 + '/merchants/' + encodeURIComponent(mc) + '/transactions?' + q);
}

// Match a SumUp item name to a sheet tin. Exact (normalised) first, then with a
// trailing size suffix stripped — the till names tins "IKI 30g"/"YUAN 30g" while
// the sheet calls them "IKI"/"YUAN". Drinks have no weight token so never collide.
function matchProduct_(catalogue, name) {
  var key = normKey_(name);
  if (catalogue[key]) return catalogue[key];
  var stripped = key.replace(/\s*\d+\s*g\b.*$/, '').trim();   // drop " 30g" and anything after
  if (stripped && stripped !== key && catalogue[stripped]) return catalogue[stripped];
  return null;
}

// Turn a transaction's products array into decrementable lines, keeping only the
// items that match a tin in the sheet (by name). Others (e.g. drinks) are dropped.
function txnProductLines_(detail) {
  var products = (detail && detail.products) || [];
  if (!products.length) return [];
  var catalogue = loadProducts_(), lines = [];
  products.forEach(function (pr) {
    var name = String(pr.name || '').trim();
    if (!name) return;
    var p = matchProduct_(catalogue, name);
    if (!p) return;
    lines.push({ key: p.key, name: p.name, qty: Math.max(1, parseInt(pr.quantity, 10) || 1) });
  });
  return lines;
}

function recordStockSync_(ss, t, lines) {
  var sh = ensureStockSyncTab_(ss);
  var items = (lines || []).map(function (l) { return l.qty + '× ' + l.name; }).join(', ');
  sh.appendRow([new Date(), t.code || '', t.time || '', items]);
}
function ensureStockSyncTab_(ss) {
  var sh = ss.getSheetByName(STOCK_SYNC_TAB);
  if (!sh) { sh = ss.insertSheet(STOCK_SYNC_TAB); sh.appendRow(STOCK_SYNC_HEADER); }
  return sh;
}

// Transaction codes already applied (from the Stock Sync tab) — makes re-runs idempotent.
function loadProcessedTxns_() {
  var sh = getSS_().getSheetByName(STOCK_SYNC_TAB), set = {};
  if (!sh) return set;
  var vals = sh.getDataRange().getValues();
  for (var r = 1; r < vals.length; r++) {
    var code = String(vals[r][1] || '').trim();   // 'Transaction code' column
    if (code) set[code] = true;
  }
  return set;
}

// Authorized GET against an absolute SumUp URL (transactions live under v2.1, not
// the v0.1 base the checkout calls use).
function sumupGet_(url) {
  var resp = UrlFetchApp.fetch(url, {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + cfg_('SUMUP_API_KEY') },
    muteHttpExceptions: true
  });
  var code = resp.getResponseCode(), text = resp.getContentText();
  if (code < 200 || code >= 300) throw new Error('SumUp ' + code + ': ' + text);
  return text ? JSON.parse(text) : {};
}

/* Run ONCE from the editor (Run ▸ installStockSync) to schedule the sync every
 * 15 minutes (and grant the external-request permission). Safe to re-run — clears
 * any previous copy first. */
function installStockSync() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncInStoreStock') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncInStoreStock').timeBased().everyMinutes(15).create();
  ensureStockSyncTab_(getSS_());   // create the audit tab now so it's visible
  Logger.log('In-store stock sync scheduled every 15 minutes. "Stock Sync" tab ready.');
}

/* Run RIGHT AFTER setting the stock baseline in the sheet: resets the sync so it
 * only counts in-store sales from NOW on. Prevents a sale in the gap being counted
 * both in your baseline and by the sync. */
function resetStockSyncCursor() {
  props_().setProperty(STOCK_SYNC_SINCE_KEY, new Date().toISOString());
  Logger.log('Stock sync cursor reset to now — only sales after this point will be applied.');
}

/* Run ONCE from the editor (Run ▸ setupGiftLoyaltyTabs) before go-live to pre-create
 * the gift-card + loyalty-voucher + loyalty-serials tabs with headers, so you can
 * see the columns ahead of time. Safe to re-run (only creates what's missing). The
 * 'Loyalty Redemptions' tab is created by the Forms project on first submission. */
function setupGiftLoyaltyTabs() {
  var ss = getSS_();
  ensureTab_(ss, GIFT_CARDS_TAB, GIFT_CARDS_HEADER);
  ensureTab_(ss, GIFT_LOG_TAB, GIFT_LOG_HEADER);
  ensureTab_(ss, STAFF_TAB, ['PIN', 'Name']);
  ensureTab_(ss, LOYALTY_VOUCHERS_TAB, LOYALTY_VOUCHERS_HEADER);
  ensureTab_(ss, 'Loyalty Serials', ['Serial', 'Status']);
  Logger.log('Ready: ' + [GIFT_CARDS_TAB, GIFT_LOG_TAB, STAFF_TAB, LOYALTY_VOUCHERS_TAB, 'Loyalty Serials'].join(', '));
}
function ensureTab_(ss, name, header) {
  var sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); sh.appendRow(header); }
  return sh;
}

/* DIAGNOSTIC — Run ▸ previewInStoreStock to see what SumUp returns over the last
 * 90 days WITHOUT touching any stock. Logs the total transaction count, a breakdown
 * by type/status, and how many are in-store (POS) sales ready to sync. On the
 * sandbox you'll see ECOM (online) test payments and no POS — that's why the live
 * sync finds nothing to apply. Use this to confirm the connection + the live key. */
function previewInStoreStock() {
  var mc = cfg_('SUMUP_MERCHANT');
  if (!mc) { Logger.log('SUMUP_MERCHANT not set'); return; }
  var since = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString();
  var base  = SUMUP_API_V21 + '/merchants/' + encodeURIComponent(mc) + '/transactions/history?limit=100';
  var url   = base + '&oldest_time=' + encodeURIComponent(since);
  var total = 0, byType = {}, inStore = 0, guard = 0;
  while (url && guard++ < 50) {
    var page  = sumupGet_(url);
    var items = page.items || (Array.isArray(page) ? page : []);
    items.forEach(function (it) {
      total++;
      var k = (it.payment_type || '?') + ' / ' + (it.status || '?');
      byType[k] = (byType[k] || 0) + 1;
      if (String(it.payment_type).toUpperCase() !== 'ECOM' &&
          String(it.status).toUpperCase() === 'SUCCESSFUL') inStore++;
    });
    var ref = nextRef_(page);
    url = ref ? (base + '&oldest_ref=' + encodeURIComponent(ref)) : '';
  }
  Logger.log('Transactions in last 90 days: ' + total);
  Object.keys(byType).forEach(function (k) { Logger.log('  ' + k + ': ' + byType[k]); });
  Logger.log('In-store (non-ECOM, successful — card + cash) ready to sync: ' + inStore);
}

/* DIAGNOSTIC — Run ▸ previewPosItems to see the PRODUCT NAMES on recent in-store
 * sales and whether each matches a tin in the sheet. This is the key go-live check:
 * the sync matches by name, so an in-store tin named differently in SumUp (e.g.
 * "IKI 30g") than in the sheet ("IKI") won't be counted. Inspects the last 7 days,
 * up to 15 sales. Touches no stock. */
function previewPosItems() {
  var mc = cfg_('SUMUP_MERCHANT');
  if (!mc) { Logger.log('SUMUP_MERCHANT not set'); return; }
  var since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  var sales = listPosSales_(mc, since);
  var catalogue = loadProducts_();
  Logger.log('Sheet tins: ' + Object.keys(catalogue).map(function (k) { return catalogue[k].name; }).join(', '));
  var scan = Math.min(250, sales.length);   // cap detail calls to stay well under the run-time limit
  Logger.log('POS sales in last 7 days: ' + sales.length + ' — scanning ' + scan + ' for tin matches…');
  var matches = 0, byTin = {};
  for (var i = 0; i < scan; i++) {
    var products = (getTxnDetail_(mc, sales[i]).products) || [];
    products.forEach(function (pr) {
      var p = matchProduct_(catalogue, String(pr.name || '').trim());
      if (!p) return;
      var q = Math.max(1, parseInt(pr.quantity, 10) || 1);
      matches++; byTin[p.name] = (byTin[p.name] || 0) + q;
      Logger.log('  MATCH: "' + pr.name + '" ×' + q + ' -> ' + p.name);
    });
  }
  if (!matches) Logger.log('No tin sales found in the ' + scan + ' scanned — you may just not have sold IKI/YUAN tins in this window.');
  else Logger.log('Tin sales matched: ' + Object.keys(byTin).map(function (t) { return byTin[t] + '× ' + t; }).join(', '));
}

/* DIAGNOSTIC — Run ▸ diagnoseZeroSales to see how SumUp reports £0 / cash sales.
 * Looks at EVERY transaction (no filtering) in the last DIAG_HOURS hours and logs:
 *  - a breakdown by payment_type / status,
 *  - every non-card or £0 transaction (type, status, amount, time, code),
 *  - every transaction that contains a tin, and whether the sync would apply it.
 * Optional: put a transaction code from the SumUp app's receipt in DIAG_TXN_CODE
 * to dump that one sale in full. Touches no stock. */
var DIAG_HOURS    = 48;
var DIAG_TXN_CODE = '';   // e.g. 'TEENK3ABCD' — leave '' to skip

function diagnoseZeroSales() {
  var mc = cfg_('SUMUP_MERCHANT');
  if (!mc) { Logger.log('SUMUP_MERCHANT not set'); return; }

  if (DIAG_TXN_CODE) {
    try {
      var one = getTxnDetail_(mc, { code: DIAG_TXN_CODE });
      Logger.log('TXN ' + DIAG_TXN_CODE + ': ' + JSON.stringify(one));
    } catch (e) { Logger.log('TXN ' + DIAG_TXN_CODE + ' lookup failed: ' + e); }
  }

  var since = new Date(Date.now() - DIAG_HOURS * 3600 * 1000).toISOString();
  var base  = SUMUP_API_V21 + '/merchants/' + encodeURIComponent(mc) + '/transactions/history?limit=100';
  var url   = base + '&oldest_time=' + encodeURIComponent(since);
  var all = [], guard = 0;
  while (url && guard++ < 50) {
    var page  = sumupGet_(url);
    (page.items || (Array.isArray(page) ? page : [])).forEach(function (it) { all.push(it); });
    var ref = nextRef_(page);
    url = ref ? (base + '&oldest_ref=' + encodeURIComponent(ref)) : '';
  }
  all.sort(function (a, b) { return String(b.timestamp).localeCompare(String(a.timestamp)); }); // newest first

  var byType = {};
  all.forEach(function (it) {
    var k = (it.payment_type || '?') + ' / ' + (it.status || '?');
    byType[k] = (byType[k] || 0) + 1;
  });
  Logger.log('All transactions in last ' + DIAG_HOURS + 'h: ' + all.length);
  Object.keys(byType).forEach(function (k) { Logger.log('  ' + k + ': ' + byType[k]); });

  var odd = all.filter(function (it) {
    return String(it.payment_type).toUpperCase() !== 'POS' || Number(it.amount) === 0;
  });
  Logger.log('Non-card or £0 transactions: ' + odd.length);
  odd.forEach(function (it) {
    Logger.log('  ' + it.timestamp + '  ' + it.payment_type + ' / ' + it.status +
               '  £' + it.amount + '  code=' + it.transaction_code);
  });

  // Tin sales among the newest 200 (detail calls are slow — cap them).
  var catalogue = loadProducts_(), scan = Math.min(200, all.length), tins = 0;
  Logger.log('Scanning newest ' + scan + ' for tins…');
  for (var i = 0; i < scan; i++) {
    var it = all[i], products;
    try { products = (getTxnDetail_(mc, { id: it.id, code: it.transaction_code }).products) || []; }
    catch (e) { Logger.log('  detail failed ' + it.transaction_code + ': ' + e); continue; }
    var hit = products.filter(function (pr) { return matchProduct_(catalogue, String(pr.name || '').trim()); });
    if (!hit.length) continue;
    tins++;
    var wouldSync = String(it.payment_type).toUpperCase() !== 'ECOM' &&
                    String(it.status).toUpperCase() === 'SUCCESSFUL';
    Logger.log('  TIN ' + it.timestamp + '  ' + it.payment_type + ' / ' + it.status + '  £' + it.amount +
               '  code=' + it.transaction_code + '  items=' +
               hit.map(function (p) { return p.quantity + '× ' + p.name; }).join(', ') +
               '  -> ' + (wouldSync ? 'SYNCS' : 'SKIPPED by filter'));
  }
  if (!tins) Logger.log('  No tin sales in the newest ' + scan + '.');
}

/* --- utils ---------------------------------------------------------------- */
function normKey_(s)   { return String(s || '').trim().toLowerCase(); }
function round2_(n)    { return Math.round(n * 100) / 100; }
function parsePrice_(v){ return Number(String(v == null ? '' : v).replace(/[^0-9.]/g, '')) || 0; }
