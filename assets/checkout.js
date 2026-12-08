/* SANcha — cart + SumUp checkout (frontend).
 *
 * Basket drawer + checkout flow. Talks to the checkout Apps Script web app
 * (CHECKOUT_ENDPOINT) and mounts the SumUp card widget. Product data comes from
 * the Google Sheet, but PRICE + STOCK are re-validated server-side before payment.
 */
(function () {
  "use strict";

  // Checkout Apps Script "/exec" URLs.
  //   LIVE    — the production deployment (holds the LIVE SumUp key); used on the
  //             real domain. Real cards are charged.
  //   SANDBOX — a SECOND deployment whose Script Properties hold the SANDBOX SumUp
  //             key (ideally with SHEET_ID pointing at a COPY of the sheet, so test
  //             orders don't touch real stock). Used only on the *.github.io PREVIEW
  //             so the client can trial the purchase flow with SumUp test cards — no
  //             real money moves (amount £11 always fails by design). Paste the
  //             sandbox deployment's /exec URL between the quotes to enable it.
  var LIVE_CHECKOUT_ENDPOINT    = "https://script.google.com/macros/s/AKfycbz05KCR_iDY4XhawaiE6Sh1tDdgsCr1-VcX7iMdqnqn9YXWgjAKEXMWUaDQelgDx-J6Gg/exec";
  var SANDBOX_CHECKOUT_ENDPOINT = "https://script.google.com/macros/s/AKfycbyB8Qn9kWtEnpfkFk7Zd4g9o2yRwEKIUGEvSnfhT_AzG1iDco9COuhVuk5tBNUFzrhC6g/exec";
  var IS_PREVIEW = /\.github\.io$/.test(location.hostname);
  var CHECKOUT_ENDPOINT = IS_PREVIEW ? SANDBOX_CHECKOUT_ENDPOINT : LIVE_CHECKOUT_ENDPOINT;

  // Customer-facing contact (matches the backend REPLY_TO).
  var CONTACT_EMAIL = "contact@sanchamatcha.co.uk";

  /* ---- cart state (persisted) --------------------------------------------- */
  var CART_KEY = "sancha_cart";
  function getCart()  { try { return JSON.parse(localStorage.getItem(CART_KEY)) || []; } catch (_) { return []; } }
  function saveCart(c){ localStorage.setItem(CART_KEY, JSON.stringify(c)); renderCount(); renderDrawer(); recheckCodeSoon(); }
  function find(c, id){ for (var i = 0; i < c.length; i++) if (c[i].id === id) return c[i]; return null; }
  function add(id, name, price, image) {
    var c = getCart(), r = find(c, id);
    if (r) { r.qty++; if (image && !r.image) r.image = image; }
    else c.push({ id: id, name: name, price: Number(price) || 0, qty: 1, image: image || "" });
    saveCart(c); open();
  }
  // Gift cards are distinct cart lines (unique id so they never merge) carrying
  // their own amount + recipient. qty is always 1 — no stepper shown in the drawer.
  function addGift(amount, recipientName, recipientEmail, message) {
    var amt = Number(amount) || 0;
    if (amt <= 0) return;
    var c = getCart();
    c.push({ id: "gift-" + Date.now() + "-" + Math.floor(Math.random() * 1e4), gift: true,
      name: "Gift card", price: amt, giftAmount: amt, qty: 1,
      recipientName: recipientName || "", recipientEmail: recipientEmail || "", message: message || "" });
    saveCart(c); open();
  }
  function setQty(id, qty) {
    var c = getCart().map(function (x) { if (x.id === id) x.qty = qty; return x; })
                     .filter(function (x) { return x.qty > 0; });
    saveCart(c);
  }
  function remove(id) { setQty(id, 0); }
  // Edit a gift card already in the basket: re-populate the gift form with its
  // values, remove the old line, and jump to the form so they can re-add it edited.
  function editGift(id) {
    var g = find(getCart(), id);
    if (!g || !g.gift) return;
    var form = document.getElementById("gift-form");
    if (!form) return;
    function set(elId, val) { var e = document.getElementById(elId); if (e) e.value = val || ""; }
    set("gift-rname", g.recipientName);
    set("gift-remail", g.recipientEmail);
    set("gift-msg", g.message);
    var amt = Number(g.price) || 0;
    var isPreset = ["15", "25", "50"].indexOf(String(amt)) > -1;
    var radio = form.querySelector('input[name="gift-amt"][value="' + (isPreset ? amt : "custom") + '"]');
    if (radio) { radio.checked = true; radio.dispatchEvent(new Event("change", { bubbles: true })); }
    if (!isPreset) set("gift-custom-amt", amt);
    remove(id); close();
    var sec = document.getElementById("giftcards");
    if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  function count() { return getCart().reduce(function (t, x) { return t + x.qty; }, 0); }
  function total() { return getCart().reduce(function (t, x) { return t + x.price * x.qty; }, 0); }
  // Subtotal of shippable goods only. Gift cards are digital (emailed), so their
  // value never counts towards the free-shipping threshold — mirrors the backend,
  // which charges shipping on the `physical` subtotal, not the gift-inclusive one.
  function physicalTotal() { return getCart().reduce(function (t, x) { return x.gift ? t : t + x.price * x.qty; }, 0); }
  function money(n) { return "£" + (Number(n) || 0).toFixed(2); }

  /* ---- helpers ------------------------------------------------------------ */
  function el(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (m) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]; }); }

  /* ---- drawer open/close + steps ------------------------------------------ */
  function open() {
    var d = el("cart-drawer"), o = el("cart-overlay"); if (!d) return;
    showStep("basket"); renderDrawer();
    o.hidden = false;
    requestAnimationFrame(function () { o.classList.add("open"); d.classList.add("open"); });
    d.setAttribute("aria-hidden", "false");
  }
  function close() {
    var d = el("cart-drawer"), o = el("cart-overlay"); if (!d) return;
    d.classList.remove("open"); o.classList.remove("open"); d.setAttribute("aria-hidden", "true");
    setTimeout(function () { o.hidden = true; }, 320);
  }
  function showStep(name) {
    var steps = document.querySelectorAll("#cart-drawer .cart-step");
    for (var i = 0; i < steps.length; i++) steps[i].hidden = steps[i].getAttribute("data-step") !== name;
    var titles = { basket: "Your basket", details: cartHasPhysical() ? "Delivery details" : "Your details", payment: "Review your order", processing: "Processing", done: "Order confirmed" };
    var t = el("cart-title"); if (t) t.textContent = titles[name] || "Your basket";
  }

  /* ---- render ------------------------------------------------------------- */
  function renderCount() { var b = el("cart-count"); if (b) { b.textContent = count(); b.hidden = count() === 0; } }
  function renderDrawer() {
    var wrap = el("cart-items"); if (!wrap) return;
    var c = getCart();
    wrap.innerHTML = c.map(function (x) {
      if (x.gift) {
        var d = [];
        if (x.recipientName)  d.push("To: " + esc(x.recipientName));
        if (x.recipientEmail) d.push(esc(x.recipientEmail));
        if (x.message)        d.push("&ldquo;" + esc(x.message) + "&rdquo;");
        return '<div class="cart-line gift-line">' +
          '<div class="nm"><b>' + esc(x.name) + ' &middot; ' + money(x.price) + '</b>' +
            (d.length ? '<span class="gift-detail">' + d.join("<br>") + '</span>' : '') +
            '<span class="gift-actions"><button class="cart-edit" data-edit="' + esc(x.id) + '">Edit</button>' +
            '<button class="cart-rm" data-rm="' + esc(x.id) + '">Remove</button></span></div>' +
          '<div class="lp">' + money(x.price) + '</div></div>';
      }
      return '<div class="cart-line">' +
        (x.image ? '<div class="cart-thumb"><img src="' + esc(x.image) + '" alt="" loading="lazy"></div>' : '') +
        '<div class="nm"><b>' + esc(x.name) + '</b><span>' + money(x.price) + ' each</span>' +
          '<button class="cart-rm" data-rm="' + esc(x.id) + '">Remove</button></div>' +
        '<div class="qty"><button data-dec="' + esc(x.id) + '" aria-label="Decrease">&minus;</button>' +
          '<span>' + x.qty + '</span>' +
          '<button data-inc="' + esc(x.id) + '" aria-label="Increase">+</button></div>' +
        '<div class="lp">' + money(x.price * x.qty) + '</div></div>';
    }).join("");
    var has = c.length > 0;
    if (el("cart-empty"))    el("cart-empty").hidden    = has;
    if (el("cart-sub-row"))  el("cart-sub-row").hidden  = !has;
    if (el("cart-code-box")) el("cart-code-box").hidden = !has;
    if (el("cart-note"))     el("cart-note").hidden     = !has;
    if (el("to-details"))    el("to-details").disabled  = !has;
    if (el("cart-subtotal"))el("cart-subtotal").textContent = money(total());
    renderShipBar();
  }

  // Compact item list (with thumbnail) shown in the review, above the totals.
  function paySummaryItems() {
    return getCart().map(function (x) {
      return '<div class="pay-line">' +
        (x.image ? '<div class="cart-thumb pay-thumb"><img src="' + esc(x.image) + '" alt="" loading="lazy"></div>' : '') +
        '<div class="pay-nm"><b>' + esc(x.name) + '</b><span>Qty ' + x.qty + '</span></div>' +
        '<div class="pay-lp">' + money(x.price * x.qty) + '</div></div>';
    }).join("");
  }

  // Client-side shipping estimate for the review (server is authoritative and
  // overwrites it the moment createCheckout responds). Mirrors the backend rule.
  var SHIP_FLAT = 3.75, SHIP_FREE_OVER = 50, SHIP_LABEL = "Royal Mail Tracked 48 · 2–3 days";
  function estShipping(sub) { return sub >= SHIP_FREE_OVER ? 0 : SHIP_FLAT; }
  // A cart is "physical" if it has any non-gift line. Gift-card-only orders are
  // digital (emailed) — no address, no shipping, no delivery wording anywhere.
  function cartHasPhysical() { return getCart().some(function (x) { return !x.gift; }); }

  // Free-shipping progress bar shown in the basket: how much more to spend to unlock
  // free UK delivery, with a filled track. Updates on every cart change.
  function renderShipBar() {
    var bar = el("ship-bar"); if (!bar) return;
    if (!getCart().length) { bar.hidden = true; return; }
    if (!cartHasPhysical()) { bar.hidden = true; return; }   // gift-only: nothing ships
    bar.hidden = false;
    var sub = physicalTotal(), remaining = SHIP_FREE_OVER - sub;
    var pct = Math.max(0, Math.min(100, Math.round(sub / SHIP_FREE_OVER * 100)));
    bar.innerHTML =
      '<div class="ship-bar-msg">' + (remaining > 0
        ? 'Spend <b>' + money(remaining) + '</b> more for <b>free UK shipping</b>'
        : 'You&rsquo;ve unlocked <b>free UK shipping</b> &#127881;') + '</div>' +
      '<div class="ship-bar-track"><div class="ship-bar-fill' + (remaining > 0 ? '' : ' is-full') +
        '" style="width:' + pct + '%"></div></div>';
  }

  // "Review your order" block shown before card entry. `res` = createCheckout
  // response when available (authoritative figures), else null (provisional estimate).
  function renderReview(res) {
    var c = _lastCustomer || {};
    var physical = cartHasPhysical();
    var hasServer = res && res.subtotal != null;
    var sub   = hasServer ? res.subtotal : total();
    var shipN = hasServer ? (res.shipping || 0) : (physical ? estShipping(physicalTotal()) : 0);
    var tot   = hasServer ? res.amount : (sub + shipN);
    var shipTxt = shipN ? money(shipN) : "Free";
    var change = '<button type="button" class="rev-change" data-back="details">Change</button>';
    var shipTo = [c.name, c.address, c.postcode].filter(function (x) { return x; }).map(esc).join("<br>");
    return '' +
      '<div class="review">' +
        '<div class="rev-sec"><div class="rev-top"><span class="rev-k">Contact</span>' + change + '</div>' +
          '<div class="rev-v">' + esc(c.email || "") + '</div></div>' +
        '<div class="rev-sec"><span class="rev-k">Your order</span>' + paySummaryItems() + '</div>' +
        (physical
          ? '<div class="rev-sec"><div class="rev-top"><span class="rev-k">Ship to</span>' + change + '</div>' +
              '<div class="rev-v">' + shipTo + '</div>' +
              '<div class="rev-ship"><span>' + SHIP_LABEL + '</span><b>' + shipTxt + '</b></div></div>'
          : '<div class="rev-sec"><span class="rev-k">Delivery</span>' +
              '<div class="rev-v">By email — your gift card code is sent to the recipient.</div></div>') +
        '<div class="rev-totals">' +
          '<div class="rev-line"><span>Subtotal</span><span>' + money(sub) + '</span></div>' +
          (physical ? '<div class="rev-line"><span>Shipping</span><span>' + shipTxt + '</span></div>' : '') +
          ((res && res.discount) ? '<div class="rev-line"><span>' + esc(res.discountLabel || "Discount") +
            '</span><span>&minus;' + money(res.discount) + '</span></div>' : '') +
          '<div class="rev-line rev-grand"><span>Total</span><b>' + money(tot) + '</b></div></div>' +
        '<div class="rev-sec rev-pay"><span class="rev-k">Payment</span>' +
          '<div class="rev-note">Pay securely by card, Apple&nbsp;Pay or Google&nbsp;Pay below.</div></div>' +
      '</div>';
  }

  /* ---- checkout flow ------------------------------------------------------ */
  function startDetails() { if (getCart().length) { syncDetailsFields(); showStep("details"); } }

  // Gift-card-only orders don't ship, so hide + un-require the address + postcode
  // fields (required on a hidden field would also break native form validation).
  function syncDetailsFields() {
    var physical = cartHasPhysical();
    ["address", "postcode"].forEach(function (nm) {
      var inp = document.querySelector('#details-form [name="' + nm + '"]');
      if (!inp) return;
      var field = inp.closest(".wf-field") || inp.parentNode;
      field.hidden = !physical;
      inp.required = physical;
    });
  }

  function submitDetails(e) {
    e.preventDefault();
    var f = e.target;
    if (!f.checkValidity()) { f.reportValidity(); return; }
    var customer = {
      name:     f.elements["name"].value.trim(),
      email:    f.elements["email"].value.trim(),
      phone:    f.elements["phone"].value.trim(),
      address:  f.elements["address"].value.trim(),
      postcode: f.elements["postcode"].value.trim()
    };
    if (!validateDetails(customer)) return;
    clearDetailsErr();
    startCheckout(customer);
  }

  /* ---- details validation (catch email / address typos) ------------------- */
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  var UK_POSTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/i;
  var COMMON_DOMAINS = ["gmail.com","googlemail.com","yahoo.com","yahoo.co.uk","hotmail.com",
    "hotmail.co.uk","outlook.com","live.com","icloud.com","me.com","aol.com","btinternet.com","sky.com"];
  var _emailConfirmed = "";   // email the customer kept despite a typo nudge

  function detailsErr(html, focusName) {
    var e = el("details-err"); if (e) { e.hidden = false; e.innerHTML = html; }
    if (focusName) { var inp = document.querySelector('#details-form [name="' + focusName + '"]'); if (inp) inp.focus(); }
  }
  function clearDetailsErr() { var e = el("details-err"); if (e) { e.hidden = true; e.textContent = ""; } }

  function validateDetails(c) {
    if (!EMAIL_RE.test(c.email)) {
      detailsErr("Please enter a valid email address — that's where your order confirmation goes.", "email"); return false;
    }
    if (c.phone.replace(/[^\d]/g, "").length < 10) {
      detailsErr("Please enter a valid contact number — the courier may need it for delivery.", "phone"); return false;
    }
    if (cartHasPhysical()) {   // address only matters when something ships
      if (!UK_POSTCODE_RE.test(c.postcode)) {
        detailsErr("Please enter a valid UK postcode (e.g. SW1A 1AA).", "postcode"); return false;
      }
      if (c.address.replace(/\s/g, "").length < 6) {
        detailsErr("Please enter your full delivery address.", "address"); return false;
      }
    }
    // Soft nudge for a likely mistyped email domain (e.g. gmial.com → gmail.com).
    var sug = suggestEmail(c.email);
    if (sug && _emailConfirmed !== c.email.toLowerCase()) {
      _emailConfirmed = c.email.toLowerCase();   // 2nd press with same value = accept as-is
      detailsErr('Did you mean <button type="button" class="email-fix" data-email="' + esc(sug) + '">' +
        esc(sug) + '</button>? If your address is correct, press "Continue to payment" again.');
      return false;
    }
    return true;
  }

  // Suggest a corrected domain if it's a close misspelling of a common provider.
  function suggestEmail(email) {
    var at = email.lastIndexOf("@"); if (at < 1) return null;
    var dom = email.slice(at + 1).toLowerCase();
    if (!dom || COMMON_DOMAINS.indexOf(dom) > -1) return null;
    var best = null, bestD = 99;
    COMMON_DOMAINS.forEach(function (d) { var dist = lev(dom, d); if (dist < bestD) { bestD = dist; best = d; } });
    return (best && bestD > 0 && bestD <= 2) ? email.slice(0, at + 1) + best : null;
  }
  function lev(a, b) {   // Levenshtein distance
    var m = a.length, n = b.length, i, j, d = [];
    for (i = 0; i <= m; i++) d[i] = [i];
    for (j = 0; j <= n; j++) d[0][j] = j;
    for (i = 1; i <= m; i++) for (j = 1; j <= n; j++)
      d[i][j] = Math.min(d[i-1][j] + 1, d[i][j-1] + 1, d[i-1][j-1] + (a.charAt(i-1) === b.charAt(j-1) ? 0 : 1));
    return d[m][n];
  }

  // A gift-card / loyalty-voucher code the shopper applied in the basket. It's
  // validated against the basket THE MOMENT they press Apply (backend checkCode —
  // read-only, nothing is charged or used up), so a bad code is flagged right there
  // instead of on the "Review your order" step. createCheckout re-checks it at
  // payment anyway (the server is always authoritative).
  //   appliedCode = a code that passed the check (sent with createCheckout)
  //   _codeTried  = the last code entered, valid or not — re-checked whenever the
  //                 basket changes (e.g. adding the IKI tin a free-tin code needs,
  //                 or removing it again)
  var appliedCode = "", _codeTried = "", _codeSeq = 0, _codeTimer = null;
  function codeMsg(text, cls) {
    var msg = el("cart-code-msg"); if (!msg) return;
    msg.hidden = !text;
    msg.className = "cart-code-msg" + (cls ? " " + cls : "");
    msg.textContent = text || "";
  }
  function describeCode(res) {
    if (res.type === "voucher")
      return "Free tin applied — 1 " + (res.freeTin || "tin") + " free (−" + money(res.discount) + ").";
    var left = res.balance != null ? Math.max(0, res.balance - res.discount) : null;
    return "Gift card applied — −" + money(res.discount) + " off this order" +
      (left ? " (" + money(left) + " stays on the card)." : ".");
  }
  function checkCode(code) {
    _codeTried = code;
    var btn = el("cart-code-apply"), seq = ++_codeSeq;
    if (!getCart().length) { codeMsg("Code saved — it'll be checked when you add something to your basket.", "ok"); return; }
    if (btn) btn.disabled = true;
    codeMsg("Checking your code…", "");
    function done() { if (btn && seq === _codeSeq) btn.disabled = false; }
    post({ action: "checkCode", cart: getCart(), code: code })
      .then(function (res) {
        if (seq !== _codeSeq) return;   // a newer check superseded this one
        if (res && res.ok) {
          appliedCode = res.code;
          var inp = el("cart-code"); if (inp) inp.value = res.code;
          codeMsg(describeCode(res), "ok");
        } else if (res && /unknown action/i.test(res.error || "")) {
          // Backend not yet redeployed with checkCode — fall back to checking at payment.
          appliedCode = code;
          codeMsg("Code added — your discount is applied at payment.", "ok");
        } else {
          appliedCode = "";
          codeMsg(String((res && res.error) || "That code couldn't be applied.").replace(/^Error:\s*/, ""), "err");
        }
        done();
      })
      .catch(function () {
        if (seq !== _codeSeq) return;
        appliedCode = code;   // network hiccup: keep it; createCheckout validates at payment
        codeMsg("Couldn't check the code just now — it'll be checked again at payment.", "");
        done();
      });
  }
  function applyCodeFromInput() {
    var inp = el("cart-code");
    var code = (inp && inp.value || "").trim().toUpperCase();
    if (!code) {
      var had = appliedCode;
      appliedCode = ""; _codeTried = ""; _codeSeq++;
      codeMsg(had ? "Code removed." : "Enter a code above.", "");
      return;
    }
    checkCode(code);
  }
  // Basket changed → re-check the code against the new contents (debounced so a
  // few quick +/− taps make one call).
  function recheckCodeSoon() {
    if (!_codeTried) return;
    clearTimeout(_codeTimer);
    _codeTimer = setTimeout(function () { if (_codeTried) checkCode(_codeTried); }, 500);
  }

  var _lastCustomer = null;   // kept so a declined payment can retry with a fresh checkout
  function startCheckout(customer) {
    if (!getCart().length) return;
    _lastCustomer = customer;
    if (el("pay-err")) el("pay-err").hidden = true;
    showStep("payment");
    // Provisional review (client-side shipping estimate) until the server returns
    // the authoritative breakdown — then we re-render it below.
    if (el("pay-summary")) el("pay-summary").innerHTML = renderReview(null);
    var card = el("sumup-card");
    if (card) card.innerHTML = "<p style='color:#6a6a60;font-size:14px'>Loading secure payment…</p>";
    post({ action: "createCheckout", cart: getCart(), customer: customer, code: appliedCode || undefined })
      .then(function (res) {
        console.log("[checkout] createCheckout response:", res);
        if (!res || res.error) throw new Error((res && res.error) || "createCheckout failed");
        if (res.freeOrder) { showFreeOrder(res); return; }   // code covered the whole order
        if (!res.checkoutId) throw new Error("No checkout id returned — please try again.");
        // Real figures from the server (authoritative) — show shipping + the
        // actual amount the card will be charged, so there are no surprises.
        if (el("pay-summary")) el("pay-summary").innerHTML = renderReview(res);
        if (card) card.innerHTML = "";
        mountWidget(res.checkoutId);
      })
      .catch(payError);
  }

  // The applied code covered the whole order (£0 to pay) — SumUp can't take a £0
  // card payment, so there's no widget. Show the summary + a "Place order" button
  // that records the order via placeFreeOrder.
  function showFreeOrder(res) {
    if (el("pay-summary")) el("pay-summary").innerHTML = renderReview(res);
    var card = el("sumup-card");
    if (card) card.innerHTML =
      '<p style="margin:0 0 12px;color:#6a6a60;font-size:14px">Your code covers the whole order — nothing to pay.</p>' +
      '<button class="btn btn-solid cart-full" id="place-free" type="button">Place order</button>';
    var btn = el("place-free");
    if (!btn) return;
    btn.addEventListener("click", function () {
      btn.disabled = true; btn.textContent = "Placing…";
      showStep("processing");
      post({ action: "placeFreeOrder", reference: res.reference })
        .then(function (r) {
          console.log("[checkout] placeFreeOrder response:", r);
          if (r && r.ok) {
            appliedCode = "";
            localStorage.removeItem(CART_KEY); renderCount(); renderDrawer();
            if (el("done-msg")) el("done-msg").textContent =
              "Your order (" + (r.reference || "") + ") is confirmed. A confirmation email is on its way.";
            showStep("done");
          } else {
            finalizeError(r && r.error ? r.error : null);
          }
        })
        .catch(function (e) { console.error("[checkout]", e); finalizeError(null); });
    });
  }

  // Live SumUp widget instance. Must be unmounted before re-mounting — leaving a
  // stale instance alive while mounting a new one makes the SDK fail with an
  // opaque "undefined: undefined" on the second payment attempt.
  var cardWidget = null;
  function unmountWidget() {
    if (cardWidget && typeof cardWidget.unmount === "function") {
      try { cardWidget.unmount(); } catch (_) {}
    }
    cardWidget = null;
  }

  function mountWidget(checkoutId) {
    if (!window.SumUpCard) { payError("Payment library not loaded — please refresh."); return; }
    unmountWidget();
    cardWidget = SumUpCard.mount({
      id: "sumup-card",
      checkoutId: checkoutId,
      onResponse: function (type, body) {
        console.log("[checkout] widget response:", type, body);
        if (type === "success") finalize(checkoutId);
        else if (type === "error" || type === "fail")
          payError((body && body.message) ? body.message
                   : ("Payment didn't go through (" + type + "). Please try again."));
        // "sent" / "invalid" / "auth-screen" → handled by the widget
      }
    });
  }

  function finalize(checkoutId) {
    // Payment succeeded — swap the card form for a "confirming…" view while the
    // backend records the order (SumUp status re-check + sheet writes + emails).
    showStep("processing");
    post({ action: "finalizeOrder", checkoutId: checkoutId })
      .then(function (res) {
        console.log("[checkout] finalizeOrder response:", res);
        if (res && res.ok) {
          appliedCode = "";
          localStorage.removeItem(CART_KEY); renderCount(); renderDrawer();
          if (res.reference && el("done-msg"))
            el("done-msg").textContent = "Your order (" + res.reference + ") is confirmed. A confirmation email is on its way.";
          showStep("done");
        } else if (res && (res.status === "FAILED" || res.status === "EXPIRED")) {
          // The card was DECLINED — no funds taken. Send them back to try again
          // with a fresh checkout (the failed one can't be reused). Do NOT show
          // the "your payment is safe" message — that's only for the ambiguous case.
          declinedRetry(res.status);
        } else {
          // Ambiguous (e.g. PAID but recording threw, or an unexpected status):
          // the payment may have succeeded, so never send them to pay again.
          finalizeError(res && res.status ? "Status: " + res.status : (res && res.error ? res.error : null));
        }
      })
      .catch(function (e) { console.error("[checkout]", e); finalizeError(null); });
  }

  // Declined payment → back to the payment step with a fresh checkout + a clear
  // "try again" message. Safe: FAILED/EXPIRED means no money was taken.
  function declinedRetry(status) {
    if (_lastCustomer) startCheckout(_lastCustomer);
    else showStep("payment");
    payError("Your payment didn't go through (" + String(status).toLowerCase() + "). Please try again or use a different card.");
  }

  // Payment succeeded but the backend couldn't confirm the order. NEVER send the
  // customer back to pay again — reassure them and give a contact route.
  function finalizeError(detail) {
    showStep("processing");
    var box = document.querySelector('[data-step="processing"] .cart-done');
    if (box) box.innerHTML =
      '<h4>Almost there</h4>' +
      '<p>Your payment went through, but we hit a snag confirming your order automatically. ' +
      'Don\'t worry — your payment is safe. Please email ' +
      '<a href="mailto:' + CONTACT_EMAIL + '">' + CONTACT_EMAIL + '</a> and we\'ll sort it straight away.' +
      (detail ? '<br><br><small style="color:#6a6a60">' + esc(detail) + '</small>' : '') + '</p>';
  }

  function payError(e) {
    var p = el("pay-err");
    if (p) { p.hidden = false; p.textContent = (typeof e === "string" ? e : (e && e.message) || "Something went wrong."); }
    console.error("[checkout]", e);
  }

  /* ---- network ------------------------------------------------------------ */
  function post(body) {
    if (!CHECKOUT_ENDPOINT) return Promise.reject(IS_PREVIEW
      ? "This is a preview — online payment runs in test mode and isn't switched on here yet."
      : "CHECKOUT_ENDPOINT is empty — paste the Apps Script /exec URL in assets/checkout.js");
    // text/plain keeps it a "simple" request so the browser skips the CORS
    // preflight that Apps Script can't answer. Backend reads e.postData.contents.
    return fetch(CHECKOUT_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(body)
    }).then(function (r) { return r.json(); });
  }

  /* ---- back-in-stock notify (per product) --------------------------------- */
  // Expands a sold-out tin's "Notify me" button into an inline email form that
  // posts { action:"notifyMe", product } to the backend (records + confirms).
  function openNotify(btn) {
    if (btn.dataset.open) return;
    btn.dataset.open = "1";
    var id = btn.getAttribute("data-id"), name = btn.getAttribute("data-name") || "this tin";
    var box = document.createElement("div");
    box.className = "notify-form";
    box.innerHTML =
      '<p class="notify-lead">We\'ll email you when <b>' + esc(name) + '</b> is back.</p>' +
      '<input type="text" class="notify-name" placeholder="Your name" aria-label="Your name" autocomplete="name">' +
      '<input type="email" class="notify-email" placeholder="you@example.com" aria-label="Email address" autocomplete="email">' +
      '<button type="button" class="btn btn-solid notify-send">Notify me</button>' +
      '<p class="notify-msg" hidden></p>';
    btn.insertAdjacentElement("afterend", box);
    btn.style.display = "none";   // .btn sets an explicit display, so [hidden] alone won't hide it
    var nameInput = box.querySelector(".notify-name"),
        email = box.querySelector(".notify-email"),
        send  = box.querySelector(".notify-send"),
        msg   = box.querySelector(".notify-msg");
    function fail(m) { msg.hidden = false; msg.textContent = m; }
    function submit() {
      var nm = (nameInput.value || "").trim();
      var v = (email.value || "").trim();
      if (!nm) { fail("Please enter your name."); nameInput.focus(); return; }
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) { fail("Please enter a valid email address."); email.focus(); return; }
      send.disabled = true; send.textContent = "…"; msg.hidden = true;
      post({ action: "notifyMe", product: id, name: nm, email: v })
        .then(function (res) {
          if (!res || res.error) throw new Error((res && res.error) || "Couldn't sign you up — please try again.");
          box.innerHTML = '<p class="notify-msg ok">✓ You\'re on the list — we\'ll email you when it\'s back.</p>';
        })
        .catch(function (e) {
          send.disabled = false; send.textContent = "Notify me";
          fail(typeof e === "string" ? e : (e && e.message) || "Something went wrong.");
        });
    }
    send.addEventListener("click", submit);
    function onEnter(e) { if (e.key === "Enter") { e.preventDefault(); submit(); } }
    nameInput.addEventListener("keydown", onEnter);
    email.addEventListener("keydown", onEnter);
    nameInput.focus();
  }

  /* ---- events (delegated) ------------------------------------------------- */
  document.addEventListener("click", function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var addb = t.closest(".add-btn");
    if (addb) { add(addb.getAttribute("data-id"), addb.getAttribute("data-name"), addb.getAttribute("data-price"), addb.getAttribute("data-image")); return; }
    var nb = t.closest(".notify-btn");
    if (nb) { openNotify(nb); return; }
    var fix = t.closest(".email-fix");
    if (fix) {
      var em = document.querySelector('#details-form [name="email"]');
      if (em) { em.value = fix.getAttribute("data-email"); em.focus(); }
      _emailConfirmed = ""; clearDetailsErr(); return;
    }
    if (t.id === "cart-code-apply") { applyCodeFromInput(); return; }
    if (t.closest("#cart-btn")) { open(); return; }
    if (t.classList.contains("cart-close") || t.closest("[data-close]")) { close(); return; }
    if (t.id === "cart-overlay") { close(); return; }
    if (t.id === "to-details") { startDetails(); return; }
    if (t.getAttribute("data-back")) { showStep(t.getAttribute("data-back")); return; }
    var dec = t.getAttribute("data-dec"); if (dec) { var r = find(getCart(), dec); if (r) setQty(dec, r.qty - 1); return; }
    var inc = t.getAttribute("data-inc"); if (inc) { var r2 = find(getCart(), inc); if (r2) setQty(inc, r2.qty + 1); return; }
    var ed = t.getAttribute("data-edit"); if (ed) { editGift(ed); return; }
    var rm = t.getAttribute("data-rm"); if (rm) { remove(rm); return; }
  });
  document.addEventListener("submit", function (e) { if (e.target && e.target.id === "details-form") submitDetails(e); });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") close();
    if (e.key === "Enter" && e.target && e.target.id === "cart-code") { e.preventDefault(); applyCodeFromInput(); }
  });

  /* ---- gift card arriving via a scanned QR (?gc=CODE) ----------------------
   * The gift-card QR links here. A STAFF till device (signed in before, flagged
   * in localStorage) is sent straight to the redemption page with the code; a
   * customer's phone stays on the shop with the code pre-applied at checkout. */
  (function () {
    try {
      var gc = (location.search.match(/[?&]gc=([^&#]+)/) || [])[1];
      if (!gc) return;
      gc = decodeURIComponent(gc).trim();
      if (!gc) return;
      var isStaff = false;
      try { isStaff = !!JSON.parse(localStorage.getItem("sancha_staff") || "null"); } catch (e) {}
      if (isStaff) {
        var base = location.pathname.replace(/[^/]*$/, "");   // this dir → /gift-redeem/
        location.replace(base + "gift-redeem/?code=" + encodeURIComponent(gc));
        return;
      }
      gc = gc.toUpperCase();
      var inp = el("cart-code"); if (inp) inp.value = gc;
      checkCode(gc);   // validated against the basket now (or once items are added)
    } catch (e) { /* ignore */ }
  })();

  /* ---- expose for product buttons ----------------------------------------- */
  window.SANchaCart = { add: add, addGift: addGift, open: open, close: close, count: count, total: total, suggestEmail: suggestEmail };
  renderCount();
})();
