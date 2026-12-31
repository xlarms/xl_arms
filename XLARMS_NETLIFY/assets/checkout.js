// checkout.js — XL Arms online checkout (Authorize.net Accept.js).
//
// Flow: load the public checkout config from /api/authnet-charge (mode,
// apiLoginID, clientKey, Accept.js URL), load that Accept.js script, then
// on Pay: tokenize the card IN THE BROWSER with Accept.dispatchData — the
// card number, expiry and CVV go straight to Authorize.net and NEVER touch
// our server or this site's storage. Accept.js returns a one-time
// opaqueData token, which is POSTed with the order to /api/authnet-charge.
// The server re-prices the cart from the catalog and charges only what IT
// computes.
//
// Money model (2026-12-30): pickup = FULL items + Georgia sales tax
// (Norcross 6%) paid online up front, balance $0 at pickup; pickup
// itself is free. Ship to FFL = items total + shipping ($20 within
// Georgia, $45 out of Georgia) + Georgia sales tax at the destination
// rate (out of state = 0%), where Georgia tax is on items + shipping.
// The server recomputes tax and shipping on every charge — the page only
// DISPLAYS them, via GET /api/authnet-charge?taxZip=...&taxState=...
// (see updateTax). If that lookup fails, the tax row shows "calculated
// at checkout" and checkout is never blocked on it.
//
// Depends on assets/app.js (getCart, money, esc) — checkout.html loads
// app.js first. If the config endpoint says checkout is not configured,
// the pay button stays disabled and the page says to call instead.

(function () {
  var PHONE = '(678) 691-6375';
  var config = null;          // { mode, apiLoginID, clientKey, acceptJsUrl, shippingFlatRateGA, shippingFlatRateOutOfState, pickupFee, configured }
  var acceptReady = false;    // Accept.js script loaded
  var fulfillment = 'pickup'; // 'pickup' | 'ship'
  var gaWeaponsCarryLicense = null; // pickup only: true=yes permit, false=no, null=not chosen
  var selectedFFL = null;     // { name, street, city, state, zip } from the dealer search
  var paying = false;

  // --- Points/rewards (v1, 2026-11-21): account holders only. ---
  // identityUser/identityJwt come from the Netlify Identity widget; the
  // server only trusts the user Netlify derives from the JWT, never the
  // request body. Guests have no identityUser and see no points.
  // pointsBalance is null until /api/points answers (or when signed out).
  // pointsToUse is the validated amount the customer wants to redeem.
  var identityUser = null;
  var identityJwt = null;
  var pointsBalance = null;
  var pointsToUse = 0;

  // Points discount for the current order (ship only, account holders
  // only): $5 per 100 points, in 100-point blocks.
  function pointsDiscountCents() {
    if (fulfillment !== 'ship' || !identityUser || pointsToUse <= 0) return 0;
    return Math.floor(pointsToUse / 100) * 500;
  }
  // Largest redeemable amount (points) given the balance and the order
  // total: the server requires the discount to be less than items +
  // shipping (so the taxable base stays positive).
  function maxRedeemablePoints() {
    if (fulfillment !== 'ship' || !identityUser || pointsBalance == null) return 0;
    var byCharge = Math.floor(Math.max(0, itemsCents() + shipCents() - 1) / 500) * 100;
    var byBalance = Math.floor(pointsBalance / 100) * 100;
    return Math.max(0, Math.min(byCharge, byBalance));
  }
  // Points this order would earn: 1 per $1 of items total.
  function earnEstimate() {
    return Math.floor(itemsCents() / 100);
  }

  // Netlify Identity (account holders only). Never blocks checkout: if
  // the widget is missing or sign-in fails, the customer is a guest and
  // checks out normally with no points.
  function initIdentity() {
    if (typeof netlifyIdentity === 'undefined') return;
    try {
      netlifyIdentity.on('init', function (u) { setIdentityUser(u); });
      netlifyIdentity.on('login', function (u) { setIdentityUser(u); });
      netlifyIdentity.on('logout', function () { setIdentityUser(null); });
      var u = netlifyIdentity.currentUser();
      if (u) setIdentityUser(u);
    } catch (e) { /* Identity unavailable — guest checkout */ }
  }
  function setIdentityUser(u) {
    identityUser = u || null;
    identityJwt = null;
    pointsBalance = null;
    pointsToUse = 0;
    if (u) {
      try {
        var p = u.jwt();
        if (p && typeof p.then === 'function') {
          p.then(function (t) { identityJwt = t; loadPointsBalance(); }).catch(function () { identityJwt = null; });
        } else if (typeof p === 'string') {
          identityJwt = p; loadPointsBalance();
        }
      } catch (e) { identityJwt = null; }
    }
    renderTotals();
    renderPointsSection();
  }
  function loadPointsBalance() {
    if (!identityJwt) return;
    fetch('/api/points', { headers: { 'Authorization': 'Bearer ' + identityJwt } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.ok) pointsBalance = Number(d.balance) || 0;
        renderTotals();
        renderPointsSection();
      })
      .catch(function () { pointsBalance = null; renderTotals(); renderPointsSection(); });
  }
  // "Use points" section (ship orders only, signed in, balance known).
  // The input is validated here; the server re-validates everything
  // before charging, so a tampered value can never change the charge.
  function renderPointsSection() {
    var box = $('pointsSection');
    if (!box) return;
    if (fulfillment !== 'ship' || !identityUser || pointsBalance == null) {
      box.style.display = 'none';
      box.innerHTML = '';
      return;
    }
    var worth = Math.floor(pointsBalance / 100) * 5;
    box.style.display = '';
    box.innerHTML = '<p><strong>Use your points</strong> — you have <strong>' + pointsBalance + ' points</strong> (worth $' + worth + ' off).</p>'
      + '<label class="co-field">Points to use (multiples of 100)'
      + '<input id="pointsInput" type="number" min="0" step="100" value="' + pointsToUse + '"></label>'
      + '<p class="meta">100 points = $5 off, in 100-point blocks. Points can only be used on ship-to-FFL orders.</p>'
      + '<p id="pointsMsg" class="meta"></p>';
    var input = $('pointsInput');
    if (input) input.addEventListener('change', onPointsInput);
  }
  function onPointsInput() {
    var input = $('pointsInput');
    var msg = $('pointsMsg');
    var raw = input ? Number(input.value) : 0;
    var max = maxRedeemablePoints();
    var v = Math.floor(raw || 0);
    if (v < 0) v = 0;
    if (v % 100 !== 0) v = Math.floor(v / 100) * 100;
    var clamped = false;
    if (v > max) { v = max; clamped = true; }
    pointsToUse = v;
    if (input) input.value = v;
    if (msg) {
      if (clamped) {
        msg.textContent = 'Most you can use on this order is ' + max + ' points ($' + (Math.floor(max / 100) * 5) + ' off).';
      } else if (v > 0) {
        msg.textContent = 'Using ' + v + ' points — $' + (Math.floor(v / 100) * 5) + ' off this order.';
      } else {
        msg.textContent = pointsBalance > 0 ? '' : 'You have no points to use yet — this order will earn ' + earnEstimate() + ' points.';
      }
    }
    renderTotals();
  }

  function $(id) { return document.getElementById(id); }
  function show(el, on) { if (el) el.style.display = on ? '' : 'none'; }
  function setText(id, t) { var el = $(id); if (el) el.textContent = t; }
  function val(id) { var el = $(id); return el ? el.value.trim() : ''; }

  function cart() {
    try { return (typeof getCart === 'function' ? getCart() : []) || []; } catch (e) { return []; }
  }
  function hasFirearm() { return cart().some(function (i) { return !!i.is_firearm; }); }
  function itemsCents() {
    return cart().reduce(function (a, i) { return a + Math.round(Number(i.price || 0) * 100) * (i.qty || 1); }, 0);
  }
  // Shipping (DISPLAY only — the server recomputes it on every charge).
  // $20 within Georgia, $45 out of Georgia (Jonathan, 2026-11-18), by
  // the same destination as the tax lookup. Returns 0 when no destination
  // is set yet — renderTotals shows a "select a destination" message
  // then, never a $0.00 shipping line.
  function shipCents() {
    if (!config || fulfillment === 'pickup') return 0;
    var dest = destForTax();
    if (!dest) return 0;
    var rate = dest.state === 'GA' ? config.shippingFlatRateGA : config.shippingFlatRateOutOfState;
    return (typeof rate === 'number') ? Math.round(rate * 100) : 0;
  }
  function pickupFeeCents() {
    return (config && typeof config.pickupFee === 'number') ? Math.round(config.pickupFee * 100) : 3500;
  }
  function pickupFeePermitCents() {
    return (config && typeof config.pickupFeePermit === 'number') ? Math.round(config.pickupFeePermit * 100) : 1500;
  }
  // Background Check / Service Fee (pickup only): $35 no permit,
  // $15 with Georgia Weapons Carry License (no background check).
  function backgroundFeeCents() {
    if (fulfillment !== 'pickup' || gaWeaponsCarryLicense === null) return 0;
    return gaWeaponsCarryLicense ? pickupFeePermitCents() : pickupFeeCents();
  }
  // Sales tax (DISPLAY only — the server recomputes it on every charge).
  // taxRate is the decimal rate for the current destination; taxKnown is
  // false until the lookup succeeds (or the destination is known to have
  // no tax, i.e. out of state). taxLookupSeq guards against out-of-order
  // lookup replies when the destination changes quickly.
  var taxRate = 0;
  var taxKnown = false;
  var taxLookupSeq = 0;
  function fmtPct(r) { return String(Math.round(Number(r || 0) * 10000) / 100); }
  function taxCents() {
    // Georgia taxes delivery charges on a taxable sale, so a Georgia ship
    // order is taxed on items + shipping — minus any points discount
    // (the discount lowers the taxable amount, as the server computes
    // it); pickup (items only) and out-of-state (0%) are unchanged.
    if (!taxKnown) return 0;
    var base = itemsCents();
    if (fulfillment === 'ship') {
      var dest = destForTax();
      if (dest && dest.state === 'GA') base += shipCents() - pointsDiscountCents();
    }
    if (base < 0) base = 0;
    return Math.round(base * taxRate);
  }
  // What the customer is charged today, in cents. Ship orders are
  // reduced by any points discount (display only — the server recomputes
  // it on every charge).
  function chargeCents() {
    var base = fulfillment === 'pickup' ? itemsCents() + taxCents() + backgroundFeeCents() : itemsCents() + shipCents() + taxCents();
    if (fulfillment === 'ship') base = Math.max(0, base - pointsDiscountCents());
    return base;
  }
  function balanceDueCents() {
    return 0; // pickup paid in full online; nothing due at pickup
  }
  // Current destination for sales tax: pickup is always Norcross; ship
  // uses the receiving FFL (firearm) or the shipping address (no firearm).
  // Returns { state, zip } or null when no destination is set yet.
  function destForTax() {
    if (fulfillment === 'pickup') return { state: 'GA', zip: '30093' };
    if (hasFirearm()) {
      var f = chosenFFL();
      return (f && f.state) ? { state: f.state, zip: f.zip || '' } : null;
    }
    var st = val('shipState');
    return st ? { state: st, zip: val('shipZip') } : null;
  }
  // Look up the Georgia sales-tax rate for the current destination and
  // re-render the totals. Never blocks checkout: on any failure the tax
  // row shows "calculated at checkout" and the server still computes the
  // real tax when the order is charged.
  function updateTax() {
    var seq = ++taxLookupSeq;
    var dest = destForTax();
    if (!dest) {
      // Ship order with no destination yet — nothing to look up.
      taxRate = 0; taxKnown = false;
      renderTotals();
      return;
    }
    var params = new URLSearchParams();
    params.set('taxState', dest.state);
    if (dest.zip) params.set('taxZip', dest.zip);
    fetch('/api/authnet-charge?' + params.toString())
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (seq !== taxLookupSeq) return; // superseded by a newer lookup
        if (!d || !d.ok) { taxRate = 0; taxKnown = false; }
        else if (!d.taxable) { taxRate = 0; taxKnown = true; } // out of state — no tax
        else { taxRate = Number(d.rate) || 0; taxKnown = !!d.known; }
        renderTotals();
      })
      .catch(function () {
        if (seq !== taxLookupSeq) return;
        taxRate = 0; taxKnown = false;
        renderTotals();
      });
  }

  function renderSummary() {
    var box = $('orderSummary');
    var empty = $('emptyCart');
    var items = cart();
    if (!items.length) {
      show(box, false); show(empty, true);
      setPayEnabled(false);
      return;
    }
    show(empty, false); show(box, true);
    var html = items.map(function (i) {
      var line = Math.round(Number(i.price || 0) * 100) * (i.qty || 1);
      return '<div class="cartitem"><img src="' + esc(i.image || 'images/placeholder.svg') + '" alt=""><div><strong>' + esc(i.title) + '</strong><div class="meta">' + esc(i.sku) + (i.is_firearm ? ' · Ships to your FFL' : '') + '</div><div>' + money(i.price) + ' × ' + (i.qty || 1) + '</div></div><div class="price">' + money(line / 100) + '</div></div>';
    }).join('');
    box.innerHTML = html + '<p class="price">Items total: ' + money(itemsCents() / 100) + '</p>';
    renderTotals();
  }

  function renderTotals() {
    var t = $('totalsBox');
    if (!t) return;
    if (fulfillment === 'pickup') {
      var taxRow;
      if (!taxKnown) {
        taxRow = '<p>Sales tax: <strong>calculated at checkout</strong> <span class="meta">(Georgia tax on the items total — 6% in Norcross.)</span></p>';
      } else {
        taxRow = '<p>Sales tax (GA ' + fmtPct(taxRate) + '%): <strong>' + money(taxCents() / 100) + '</strong> <span class="meta">— included in the amount charged today.</span></p>';
      }
      var pickupPts = identityUser
        ? '<p class="meta">You\'ll earn ~' + earnEstimate() + ' points when your pickup is complete. Points can\'t be applied to pickup orders.</p>'
        : '';
      var feeRow = gaWeaponsCarryLicense === null
        ? '<p>Background Check / Service Fee: <strong>choose Yes/No above</strong> <span class="meta">(Yes permit = $15.00; No permit = $35.00 added)</span></p>'
        : (gaWeaponsCarryLicense
          ? '<p>Service fee (Georgia Weapons Carry License): <strong>' + money(backgroundFeeCents() / 100) + '</strong></p>'
          : '<p>Background Check / Service Fee (no permit): <strong>' + money(backgroundFeeCents() / 100) + '</strong></p>');
      var permitNote = gaWeaponsCarryLicense
        ? 'Valid Georgia Weapons Carry License = no background check; $15 service fee added above. Permit will be verified — invalid/missing permit = $35 total (additional $20 due before pickup) + background check required, no transfer until valid permit or approved background check. If XL Arms cannot deliver, you get a full refund. Paid but can\'t come in? We hold your firearm — no restocking fee.'
        : 'No permit: $35 Background Check / Service Fee is added above and is kept; background-check approval is required before pickup. If you are denied, your refund is the total minus $35 and minus a restocking fee (the firearm must be returned); if XL Arms cannot deliver, you get a full refund. Paid and approved but can\'t come in? We hold your firearm — no restocking fee.';
      t.innerHTML = '<p>Items total: <strong>' + money(itemsCents() / 100) + '</strong></p>'
        + taxRow
        + feeRow
        + '<p>Due today (paid in full): <strong>' + money(chargeCents() / 100) + (taxKnown ? '' : ' + tax') + '</strong></p>'
        + '<p>Balance due at pickup: <strong>$0.00</strong></p>'
        + '<p class="meta">Pickup orders are paid in full online now — one payment. Bring your Georgia ID' + (gaWeaponsCarryLicense ? ' and Georgia Weapons Carry License' : '') + ' and sign the official Form 4473 in person. ' + permitNote + '</p>'
        + pickupPts;
    } else {
      var dest = destForTax();
      var ship = shipCents();
      var shipKnown = !!dest;
      var shipRow;
      if (!shipKnown) {
        shipRow = '<p>Shipping: <span class="meta">Select a receiving FFL (or enter your shipping address) to see shipping.</span></p>';
      } else {
        shipRow = '<p>Shipping: <strong>' + money(ship / 100) + '</strong></p>';
      }
      var shipTaxRow;
      if (!dest) {
        shipTaxRow = '<p>Sales tax: <span class="meta">Select a receiving FFL (or enter your shipping address) to see the Georgia sales tax for your delivery.</span></p>';
      } else if (!taxKnown) {
        shipTaxRow = '<p>Sales tax: <strong>calculated at checkout</strong> <span class="meta">(Georgia tax on items + shipping, less any points discount, at your delivery rate.)</span></p>';
      } else if (taxRate === 0) {
        shipTaxRow = '<p>Sales tax: <strong>$0.00</strong> <span class="meta">(No sales tax — your delivery is outside Georgia.)</span></p>';
      } else {
        var taxNote = pointsDiscountCents() > 0 ? ' <span class="meta">— after your points discount.</span>' : '';
        shipTaxRow = '<p>Sales tax (GA ' + fmtPct(taxRate) + '%): <strong>' + money(taxCents() / 100) + '</strong>' + taxNote + '</p>';
      }
      var ptsDisc = pointsDiscountCents();
      var ptsRow = ptsDisc > 0 ? '<p>Points discount: <strong>&minus;' + money(ptsDisc / 100) + '</strong></p>' : '';
      var earnRow = identityUser ? '<p class="meta">You\'ll earn ~' + earnEstimate() + ' points on this order.</p>' : '';
      t.innerHTML = '<p>Items total: <strong>' + money(itemsCents() / 100) + '</strong></p>'
        + shipRow
        + shipTaxRow
        + ptsRow
        + earnRow
        + '<p>Due today: <strong>' + money(chargeCents() / 100) + (shipKnown ? '' : ' + shipping') + (taxKnown ? '' : ' + tax') + '</strong></p>';
    }
    var btn = $('payButton');
    if (btn) {
      btn.textContent = fulfillment === 'pickup'
        ? 'Pay ' + money(chargeCents() / 100) + ' in full — Norcross pickup'
        : 'Pay ' + money(chargeCents() / 100) + ' — Ship to FFL';
    }
  }

  function setPayEnabled(on) {
    var btn = $('payButton');
    if (!btn) return;
    btn.disabled = !on || paying || !cart().length;
  }

  function setFulfillment(f) {
    fulfillment = f;
    var pick = $('fulfillPickup'), ship = $('fulfillShip');
    if (pick) pick.classList.toggle('selected', f === 'pickup');
    if (ship) ship.classList.toggle('selected', f === 'ship');
    show($('pickupFields'), f === 'pickup');
    show($('shipFields'), f === 'ship');
    show($('shipAddressFields'), f === 'ship' && !hasFirearm());
    show($('fflPicker'), f === 'ship' && hasFirearm());
    var note = $('noFirearmNote');
    if (note) note.textContent = (f === 'ship' && !hasFirearm())
      ? 'Your order has no firearms, so it ships to your address — no FFL needed.'
      : '';
    renderTotals();
    renderPointsSection();
    updateTax(); // refresh the sales-tax rate for the new destination
    setPayEnabled(!!config && !!config.configured && acceptReady);
  }

  // --- FFL picker: ZIP search over /api/ffl-dealers, or manual entry. ---
  async function searchFFL(e) {
    if (e) e.preventDefault();
    var out = $('fflResults');
    var zip = val('fflZip'), city = val('fflCitySearch'), state = val('fflStateSearch');
    if (!zip && !city && !state) { out.innerHTML = '<p class="meta">Enter a ZIP, city, or state to search.</p>'; return; }
    out.innerHTML = '<p>Searching dealers…</p>';
    try {
      var params = new URLSearchParams();
      if (zip) params.set('zip', zip);
      if (city) params.set('city', city);
      if (state) params.set('state', state);
      var res = await fetch('/api/ffl-dealers?' + params.toString());
      var d = await res.json();
      if (!d.dealers || !d.dealers.length) {
        out.innerHTML = '<p>No dealers found in our network for that search. Enter your FFL manually below, or call ' + PHONE + ' — we can still ship to a licensed dealer not on this list.</p>';
        return;
      }
      out.innerHTML = '<p class="meta">' + d.total + ' dealer' + (d.total === 1 ? '' : 's') + ' found — closest first. Confirm the dealer accepts transfers and their fee before ordering.</p>'
        + d.dealers.map(function (x, i) {
          var addr = [x.street, x.city, x.state, x.zip].filter(Boolean).join(', ');
          return '<div class="cartitem"><div><strong>' + esc(x.name) + '</strong><div class="meta">' + esc(addr) + '</div><button type="button" class="btn" data-ffl="' + i + '">Use this dealer →</button></div></div>';
        }).join('');
      window.__fflResults = d.dealers;
      out.querySelectorAll('[data-ffl]').forEach(function (b) {
        b.addEventListener('click', function () { selectFFL(window.__fflResults[Number(b.dataset.ffl)]); });
      });
    } catch (err) {
      out.innerHTML = '<p>Dealer search could not load right now — enter your FFL manually below, or call ' + PHONE + '.</p>';
    }
  }
  function selectFFL(d) {
    if (!d) return;
    selectedFFL = { name: d.name || '', street: d.street || '', city: d.city || '', state: d.state || '', zip: d.zip || '' };
    var sel = $('fflSelected');
    if (sel) sel.innerHTML = '<strong>Receiving FFL:</strong> ' + esc(d.name) + ' — ' + esc([d.street, d.city, d.state, d.zip].filter(Boolean).join(', ')) + ' <button type="button" class="btn btn-dark" id="fflClear">Change</button>';
    var clear = $('fflClear');
    if (clear) clear.addEventListener('click', function () { selectedFFL = null; if (sel) sel.innerHTML = ''; updateTax(); });
    // Keep the manual fields in sync so the server sees the same dealer.
    var set = function (id, v) { var el = $(id); if (el) el.value = v || ''; };
    set('fflName', d.name); set('fflCityManual', d.city); set('fflStateManual', d.state); set('fflZipManual', d.zip);
    updateTax(); // the destination (and its tax rate) just changed
  }
  function chosenFFL() {
    if (selectedFFL) return selectedFFL;
    return { name: val('fflName'), street: '', city: val('fflCityManual'), state: val('fflStateManual'), zip: val('fflZipManual') };
  }

  // --- Card field helpers (display formatting only — the raw digits go
  // straight to Accept.js, never to our server). ---
  function digits(s) { return String(s || '').replace(/\D/g, ''); }
  function formatCardNumber(el) {
    var d = digits(el.value).slice(0, 16);
    el.value = d.replace(/(.{4})/g, '$1 ').trim();
  }
  function formatExpiry(el) {
    var d = digits(el.value).slice(0, 4);
    el.value = d.length > 2 ? d.slice(0, 2) + '/' + d.slice(2) : d;
  }
  function parseExpiry(v) {
    var parts = String(v || '').split('/');
    if (parts.length !== 2) return null;
    var mm = parseInt(parts[0], 10);
    var yy = parseInt(parts[1], 10);
    if (isNaN(mm) || mm < 1 || mm > 12 || isNaN(yy)) return null;
    var year = yy < 100 ? 2000 + yy : yy;
    var now = new Date();
    if (year < now.getFullYear() || (year === now.getFullYear() && mm < now.getMonth() + 1)) return null;
    return { month: ('0' + mm).slice(-2), year: String(year) };
  }

  function showError(msg) {
    var el = $('payError');
    if (!el) return;
    el.textContent = msg || '';
    el.style.display = msg ? '' : 'none';
    if (msg) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // --- Pay: validate, tokenize with Accept.js, then charge. ---
  async function payNow(e) {
    if (e) e.preventDefault();
    showError('');
    if (paying) return;
    var items = cart();
    if (!items.length) { showError('Your cart is empty.'); return; }
    if (!config || !config.configured) { showError('Online checkout is not available right now — please call ' + PHONE + ' to order.'); return; }
    if (!acceptReady || typeof Accept === 'undefined') { showError('The secure payment form could not load. Please refresh the page, or call ' + PHONE + ' to order.'); return; }

    var firstName = val('coFirstName'), lastName = val('coLastName');
    var phone = val('coPhone'), email = val('coEmail');
    var billingZip = val('coBillingZip');
    if (!firstName || !lastName) { showError('Full name is required.'); return; }
    if (!phone) { showError('Phone number is required.'); return; }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showError('A valid email address is required.'); return; }
    if (!/^\d{5}(-\d{4})?$/.test(billingZip)) { showError('Billing ZIP code is required.'); return; }
    if (fulfillment === 'pickup' && gaWeaponsCarryLicense === null) { showError('Please choose Yes or No: Do you have a Georgia Weapons Carry License?'); var gy=$('gwclYes'); if(gy) gy.scrollIntoView({behavior:'smooth',block:'center'}); return; }

    var ffl = null, shippingAddress = null;
    if (fulfillment === 'ship') {
      if (hasFirearm()) {
        ffl = chosenFFL();
        if (!ffl.name || !ffl.city || !ffl.state) { showError('A receiving FFL is required for a firearm order — name, city and state at minimum. Pick one from the dealer search or enter it manually.'); return; }
      } else {
        shippingAddress = { street: val('shipStreet'), city: val('shipCity'), state: val('shipState'), zip: val('shipZip') };
        if (!shippingAddress.street || !shippingAddress.city || !shippingAddress.state || !/^\d{5}(-\d{4})?$/.test(shippingAddress.zip)) { showError('A shipping address is required — street, city, state and ZIP.'); return; }
      }
    }

    var cardNumber = digits(val('coCardNumber'));
    var exp = parseExpiry(val('coExpiry'));
    var cardCode = digits(val('coCardCode'));
    if (cardNumber.length < 13 || cardNumber.length > 16) { showError('Card number does not look right — check it and try again.'); return; }
    if (!exp) { showError('Expiry date does not look right — use MM/YY and a future date.'); return; }
    if (cardCode.length < 3 || cardCode.length > 4) { showError('Security code (CVV) is 3 or 4 digits.'); return; }

    paying = true;
    setPayEnabled(false);
    var btn = $('payButton');
    if (btn) btn.textContent = 'Processing…';

    var secureData = {
      authData: { clientKey: config.clientKey, apiLoginID: config.apiLoginID },
      cardData: { cardNumber: cardNumber, month: exp.month, year: exp.year, cardCode: cardCode },
    };
    // Clear the card fields from the page as soon as they are handed to
    // Accept.js — they are never sent to our server and never stored.
    var clearCard = function () {
      ['coCardNumber', 'coExpiry', 'coCardCode'].forEach(function (id) { var el = $(id); if (el) el.value = ''; });
    };
    try {
      Accept.dispatchData(secureData, function (resp) { onAcceptResponse(resp, clearCard, { firstName: firstName, lastName: lastName, phone: phone, email: email, billingZip: billingZip, ffl: ffl, shippingAddress: shippingAddress }); });
    } catch (err) {
      clearCard();
      paying = false;
      renderTotals();
      setPayEnabled(true);
      showError('The secure payment form could not start. Please refresh the page, or call ' + PHONE + ' to order.');
    }
  }

  async function onAcceptResponse(resp, clearCard, customer) {
    try {
      if (!resp || !resp.messages || resp.messages.resultCode === 'Error') {
        var msgs = [];
        try {
          (resp.messages.message || []).forEach(function (m) { if (m.text) msgs.push(m.text); });
        } catch (e) {}
        clearCard();
        paying = false;
        renderTotals();
        setPayEnabled(true);
        showError((msgs[0] || 'The card could not be read.') + ' Nothing was charged. Please check the card details and try again, or call ' + PHONE + '.');
        return;
      }
      var od = resp.opaqueData || {};
      if (!od.dataDescriptor || !od.dataValue) {
        clearCard();
        paying = false;
        renderTotals();
        setPayEnabled(true);
        showError('The card could not be read. Nothing was charged. Please try again, or call ' + PHONE + '.');
        return;
      }
      clearCard();
      var payload = {
        items: cart().map(function (i) { return { sku: i.sku, qty: i.qty || 1 }; }),
        fulfillment: fulfillment,
        firstName: customer.firstName,
        lastName: customer.lastName,
        phone: customer.phone,
        email: customer.email,
        billingZip: customer.billingZip,
        pickupDay: fulfillment === 'pickup' ? val('coPickupDay') : '',
        gaWeaponsCarryLicense: fulfillment === 'pickup' ? gaWeaponsCarryLicense : null,
        ffl: customer.ffl,
        shippingAddress: customer.shippingAddress,
        opaqueData: { dataDescriptor: od.dataDescriptor, dataValue: od.dataValue },
      };
      // Points redemption (ship only, signed in): the server re-validates
      // everything — balance, 100-point blocks, ship-only — before
      // charging, so a tampered value can never change the charge.
      if (fulfillment === 'ship' && identityUser && pointsToUse > 0) payload.pointsRedeem = pointsToUse;
      // Identity JWT (account holders only): the server derives the user
      // from this token and never trusts an ID from the body. Guests send
      // no header and check out normally with no points.
      var headers = { 'Content-Type': 'application/json' };
      if (identityJwt) headers['Authorization'] = 'Bearer ' + identityJwt;
      var res = await fetch('/api/authnet-charge', {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(payload),
      });
      var data = null;
      try { data = await res.json(); } catch (e) {}
      if (data && data.ok) {
        showConfirmation(data);
        return;
      }
      paying = false;
      renderTotals();
      setPayEnabled(true);
      showError((data && data.error) || 'Payment could not be processed. Nothing was charged. Please try again, or call ' + PHONE + '.');
    } catch (err) {
      paying = false;
      renderTotals();
      setPayEnabled(true);
      showError('The payment system did not answer. Nothing was charged. Please try again, or call ' + PHONE + '.');
    }
  }

  function showConfirmation(data) {
    try { if (typeof saveCart === 'function') saveCart([]); } catch (e) {}
    try { localStorage.removeItem('xl_cart'); } catch (e) {}
    show($('checkoutForm'), false);
    show($('orderSummaryWrap'), false);
    var box = $('confirmation');
    if (!box) return;
    var isPickup = data.fulfillment === 'pickup';
    box.innerHTML = '<h2>Order confirmed — thank you</h2>'
      + (data.testMode ? '<p><strong>TEST MODE — no money moved.</strong> This was a test transaction; nothing was charged.</p>' : '')
      + '<p><strong>Order number:</strong> ' + esc(data.orderId) + '<br>'
      + '<strong>Authorize.net transaction:</strong> ' + esc(data.transactionId) + '<br>'
      + '<strong>Charged today:</strong> ' + money(data.amount) + '</p>'
      + ((!isPickup && typeof data.shipping === 'number')
        ? '<p><strong>Shipping:</strong> ' + money(data.shipping) + '</p>'
        : '')
      + ((data.tax > 0)
        ? '<p><strong>Sales tax (Georgia' + (data.taxRate ? ' ' + fmtPct(data.taxRate) + '%' : '') + '):</strong> ' + money(data.tax) + ' — included in the amount charged today.</p>'
        : '')
      + ((data.pointsRedeemed > 0)
        ? '<p><strong>Points used:</strong> ' + data.pointsRedeemed + ' (saved $' + (Math.floor(data.pointsRedeemed / 100) * 5) + ').</p>'
        : '')
      + ((data.pointsEarned > 0)
        ? '<p><strong>You earned ' + data.pointsEarned + ' points</strong> on this order.</p>'
        : '')
      + ((typeof data.pointsBalance === 'number')
        ? '<p><strong>Your points balance:</strong> ' + data.pointsBalance + ' points.</p>'
        : '')
      + (isPickup
        ? '<p><strong>Paid in full. Balance due at pickup: $0.00.</strong></p>'
          + '<p><strong>Georgia Weapons Carry License:</strong> ' + (data.gaWeaponsCarryLicense ? 'Yes — $15 service fee charged, no background check. Upload your permit on the next page; permit will be verified. Invalid/missing permit = $35 total, additional $20 due before pickup + background check required.' : 'No — $35 Background Check / Service Fee charged; background-check approval required before pickup.') + '</p>'
          + '<p><strong>Next step — send your pickup information:</strong> use the pickup intake page now. Bring your original Georgia ID/license' + (data.gaWeaponsCarryLicense ? ' and Georgia Weapons Carry License' : '') + ' and sign the official Form 4473 in person at pickup.</p>'
          + (typeof data.pointsBalance === 'number' ? '<p class="meta">You\'ll earn points when your pickup is complete.</p>' : '')
          + '<p><a class="btn" href="pickup-intake.html?order=' + encodeURIComponent(data.orderId) + '&permit=' + (data.gaWeaponsCarryLicense ? 'yes' : 'no') + '">Send your pickup information →</a></p>'
        : '<p>Your order will ship to your receiving FFL. The FFL will run the background check and Form 4473 at their counter before you take possession. We will call you if anything is needed before shipping.</p>')
      + '<p class="meta">A confirmation email is on its way to the email address you gave. Questions? Call <a href="tel:+16786916375">(678) 691-6375</a>, 7 days 10am–6pm EST.</p>'
      + '<p><a class="btn btn-dark" href="shop.html">Continue shopping →</a></p>';
    show(box, true);
    box.scrollIntoView({ behavior: 'smooth' });
    // Pickup: take customer straight to background-check intake, no click
    // needed (Lorenzo 2026-12-18 — customers got lost at the button).
    if (isPickup) {
      var note = document.createElement('p');
      note.innerHTML = '<strong>Taking you to the pickup intake form now…</strong>';
      box.appendChild(note);
      setTimeout(function () {
        location.href = 'pickup-intake.html?order=' + encodeURIComponent(data.orderId) + '&permit=' + (data.gaWeaponsCarryLicense ? 'yes' : 'no');
      }, 2500);
    }
  }

  function loadAcceptJs(url) {
    return new Promise(function (resolve, reject) {
      if (typeof Accept !== 'undefined') return resolve();
      var s = document.createElement('script');
      s.src = url; s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('Accept.js failed to load')); };
      document.head.appendChild(s);
    });
  }

  async function initCheckout() {
    if (!$('checkoutForm')) return; // not the checkout page
    renderSummary();
    initIdentity(); // account holders only — never blocks guest checkout
    // Fulfillment radios.
    var rPick = $('fulfillPickupRadio'), rShip = $('fulfillShipRadio');
    if (rPick) rPick.addEventListener('change', function () { if (rPick.checked) setFulfillment('pickup'); });
    if (rShip) rShip.addEventListener('change', function () { if (rShip.checked) setFulfillment('ship'); });
    var gYes = $('gwclYes'), gNo = $('gwclNo');
    if (gYes) gYes.addEventListener('change', function () { if (gYes.checked) { gaWeaponsCarryLicense = true; renderTotals(); } });
    if (gNo) gNo.addEventListener('change', function () { if (gNo.checked) { gaWeaponsCarryLicense = false; renderTotals(); } });
    var fflBtn = $('fflSearchButton');
    if (fflBtn) fflBtn.addEventListener('click', searchFFL);
    // Re-look up sales tax when the ship destination changes by hand.
    ['shipState', 'shipZip', 'fflStateManual', 'fflZipManual'].forEach(function (id) {
      var el = $(id);
      if (el) el.addEventListener('change', function () { if (fulfillment === 'ship') updateTax(); });
    });
    var cardEl = $('coCardNumber');
    if (cardEl) cardEl.addEventListener('input', function () { formatCardNumber(cardEl); });
    var expEl = $('coExpiry');
    if (expEl) expEl.addEventListener('input', function () { formatExpiry(expEl); });
    var form = $('checkoutForm');
    if (form) form.addEventListener('submit', payNow);
    setFulfillment('pickup');

    // Load the public config, then the matching Accept.js script. If the
    // config is missing or checkout is not configured, the page stays in
    // call-to-order mode instead of taking a payment it cannot process.
    var banner = $('checkoutUnavailable');
    try {
      var res = await fetch('/api/authnet-charge');
      var data = await res.json();
      if (!data || !data.ok) throw new Error('config failed');
      config = data;
      if (!config.configured) {
        if (banner) { banner.textContent = 'Online checkout is not available right now — please call ' + PHONE + ' to order.'; banner.style.display = ''; }
        setPayEnabled(false);
        return;
      }
      await loadAcceptJs(config.acceptJsUrl);
      acceptReady = true;
      setPayEnabled(true);
    } catch (err) {
      if (banner) { banner.textContent = 'Online checkout is not available right now — please call ' + PHONE + ' to order.'; banner.style.display = ''; }
      setPayEnabled(false);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initCheckout);
  } else {
    initCheckout();
  }
})();
