"use strict";
const el = id => document.getElementById(id);
const counter = window.shopPOSCounter;
const cart = new Map();
const panels = ["sign-in", "cart", "payment", "receipt", "recovery", "cancelled", "refunds", "refund-cash", "refund-receipt", "drawer"];
const amounts = new Intl.NumberFormat("en-PK");
const errors = {
  PASSWORD: "Sign in with your shared Salesperson account.",
  COUNTER: "This counter or account is not authorized for shared sales. Ask the Admin to check it.",
  SETUP: "Connect to the internet to set up this counter. Ask the Owner to check that shared checkout is active if setup still fails.",
  INPUT: "Check the quantities or cash amount and try again.",
  CONFLICT: "The requested stock is unavailable or the original sale needs review.",
  REVIEW: "Ask the Admin to verify the original sale before taking another payment.",
  UNAVAILABLE: "The shop connection is unavailable. Shop POS will check the original sale when it reconnects.",
  OFFLINE: "Offline selling is unavailable. Reconnect to sync saved sales or ask the Admin to check the offline allocation.",
  REFUNDS: "Reconnect to load paid invoices for this counter. Ask the Admin to check the offline allocation if refunds are still unavailable.",
  DRAWER: "Connect this counter and load an active offline allocation before recording drawer activity.",
  CLOSED: "This drawer is closed for today's business date.",
};
let panel = "sign-in", busy = false, signedIn = false, autoCheck = false, chosen, originalTotal, refundSelection, deferredSync;

function amount(value) {
  const paisa = BigInt(value), fraction = paisa % 100n;
  return "Rs. " + amounts.format(paisa / 100n) + (fraction ? "." + String(fraction).padStart(2, "0") : "");
}
function show(value) {
  panel = value;
  for (const id of panels) el(id).hidden = id !== value;
  el("sign-out").hidden = !signedIn;
  if (!signedIn) {
    el("sync-status").hidden = true;
    el("sync-now").hidden = true;
    el("close-allocation").hidden = true;
  }
}
function lineList(target, rows) {
  target.replaceChildren(...rows.map(row => {
    const entry = document.createElement("li");
    entry.textContent = row.name + " × " + row.quantity + " · " + amount(row.totalPaisa);
    return entry;
  }));
}
function showCart() {
  const rows = [...cart.values()];
  el("items").replaceChildren(...rows.map(row => {
    const entry = document.createElement("li"), remove = document.createElement("button");
    entry.textContent = row.name + " × " + row.quantity + " ";
    remove.type = "button"; remove.textContent = "Remove";
    remove.setAttribute("aria-label", "Remove " + row.name);
    remove.addEventListener("click", () => { cart.delete(row.productId); showCart(); });
    entry.append(remove);
    return entry;
  }));
  el("prepare").disabled = !rows.length;
}
function apply(outcome) {
  if (outcome.state === "PREPARED") {
    originalTotal = outcome.preview.totalPaisa;
    lineList(el("payment-lines"), outcome.preview.lines);
    el("cash-total").textContent = "Invoice total " + amount(originalTotal);
    el("tender").value = (BigInt(originalTotal) / 100n).toString();
    el("cancel-offline").hidden = !outcome.offline;
    show("payment"); el("tender").focus(); el("tender").select();
  } else if (outcome.state === "COMMITTED") {
    const receipt = outcome.receipt;
    el("receipt-local").hidden = !outcome.offline;
    el("receipt-shop").textContent = receipt.shopName;
    el("receipt-number").textContent = "Invoice " + receipt.number + " · " + receipt.businessDate;
    lineList(el("receipt-lines"), receipt.lines);
    el("receipt-total").textContent = "Total " + amount(receipt.totalPaisa);
    el("change").textContent = "Change " + amount(receipt.payment.changePaisa);
    show("receipt");
  } else if (outcome.state === "CANCELLED") show("cancelled");
  else {
    if (outcome.offline) updateSync({ disconnected: true, queued: 0 });
    show("cart"); showCart(); el("query").focus();
  }
}

async function run(operation, completed, recoverOnFailure = false) {
  if (busy) return;
  busy = true; el("error").textContent = "";
  for (const button of document.querySelectorAll("button")) button.disabled = true;
  try {
    const reply = await operation();
    if (reply.ok) await completed(reply.result);
    else {
      if (reply.code === "PASSWORD") { signedIn = false; show("sign-in"); }
      else if (recoverOnFailure && !["INPUT", "OFFLINE", "CLOSED"].includes(reply.code)) { autoCheck = reply.code === "UNAVAILABLE"; show("recovery"); }
      el("error").textContent = errors[reply.code] || errors.UNAVAILABLE;
    }
  } catch { if (recoverOnFailure) { autoCheck = true; show("recovery"); } el("error").textContent = errors.UNAVAILABLE; }
  finally {
    busy = false;
    for (const button of document.querySelectorAll("button")) button.disabled = false;
    el("prepare").disabled = !cart.size;
    if (deferredSync) {
      const reply = deferredSync;
      deferredSync = undefined;
      void showSync(reply).catch(() => {});
    }
  }
}
function recover() { void run(() => counter.recover(), apply, true); }
function updateSync(result) {
  const status = el("sync-status");
  status.textContent = result.needsReview ? "An offline sale needs Admin review."
    : result.sealPending ? "The allocation will close after its sales sync."
      : [result.disconnected ? "Offline mode" : "", result.queued ? result.queued + " transaction(s) awaiting sync" : "",
        result.lastUploadedAtMs ? "Last uploaded " + new Intl.DateTimeFormat("en-PK", { dateStyle: "short", timeStyle: "short",
          timeZone: "Asia/Karachi" }).format(result.lastUploadedAtMs) : ""].filter(Boolean).join(" · ");
  status.hidden = !status.textContent;
  el("close-allocation").hidden = !result.canSeal || result.sealPending;
  el("sync-now").hidden = !result.disconnected && !result.queued && !result.sealPending && !result.needsReview;
}
async function showSync(result) {
  if (!signedIn) return;
  if (busy) { deferredSync = result; return; }
  if (result.ok) {
    updateSync(result.result);
    if (panel === "drawer") {
      const drawer = await counter.drawerStatus();
      if (drawer.ok && panel === "drawer" && !busy) showDrawer(drawer.result);
    }
    if (panel === "refund-receipt" && !result.result.queued) el("refund-receipt-status").hidden = true;
    if (panel === "receipt" && !result.result.queued) el("receipt-local").hidden = true;
  } else if (["PASSWORD", "COUNTER", "REVIEW", "CONFLICT", "INPUT"].includes(result.code)) {
    if (result.code === "PASSWORD" || result.code === "COUNTER") { signedIn = false; show("sign-in"); }
    else updateSync({ needsReview: true });
    el("error").textContent = errors[result.code];
  }
}
counter.onSyncStatus(reply => { void showSync(reply).catch(() => {}); });

el("sign-in").addEventListener("submit", event => {
  event.preventDefault();
  const password = el("password").value;
  el("password").value = "";
  void run(() => counter.signIn(el("email").value.trim(), password), async result => {
    signedIn = true; el("title").textContent = result.counterName; show("recovery");
    const refund = await counter.refundStatus();
    if (refund.ok && refund.result) { showRefund(refund.result, true); return; }
    const original = await counter.recover();
    if (original.ok) apply(original.result);
    else { autoCheck = original.code === "UNAVAILABLE"; el("error").textContent = errors[original.code] || errors.UNAVAILABLE; }
  });
});
el("search").addEventListener("submit", event => {
  event.preventDefault();
  void run(() => counter.catalog(el("query").value.trim()), rows => {
    el("results").replaceChildren(...rows.map(row => {
      const entry = document.createElement("li"), button = document.createElement("button");
      button.type = "button";
      button.textContent = [row.name, row.sizeLabel, row.code, amount(row.sellingPricePaisa)].filter(Boolean).join(" · ");
      button.addEventListener("click", () => {
        chosen = row; el("chosen").textContent = row.name; el("add").hidden = false;
        el("quantity").value = "1"; el("quantity").focus(); el("quantity").select();
      });
      entry.append(button); return entry;
    }));
    if (rows.length) el("results").querySelector("button").focus();
    else el("error").textContent = "No matching products.";
  });
});
el("add").addEventListener("submit", event => {
  event.preventDefault();
  if (!chosen || busy) return;
  const quantity = BigInt(cart.get(chosen.id)?.quantity || "0") + BigInt(el("quantity").value);
  if (quantity > 999999999999n || !cart.has(chosen.id) && cart.size >= 50) { el("error").textContent = errors.INPUT; return; }
  cart.set(chosen.id, { name: chosen.name, productId: chosen.id, quantity: String(quantity), unitPricePaisa: chosen.sellingPricePaisa, discountPercent: "0" });
  chosen = undefined; el("add").hidden = true; el("results").replaceChildren();
  showCart(); el("query").value = ""; el("query").focus();
});
el("prepare").addEventListener("click", () => void run(() => counter.prepare([...cart.values()].map(({ name: _name, ...line }) => line)), apply, true));
el("payment").addEventListener("submit", event => {
  event.preventDefault();
  const tender = BigInt(el("tender").value) * 100n;
  if (tender < BigInt(originalTotal) || tender > 9223372036854775807n) { el("error").textContent = errors.INPUT; return; }
  void run(() => counter.collect(String(tender)), apply, true);
});
function done() { void run(() => counter.done(), () => { cart.clear(); show("cart"); showCart(); el("query").focus(); }, true); }
el("receipt-done").addEventListener("click", done);
el("cancelled-done").addEventListener("click", done);
el("check-sale").addEventListener("click", recover);
el("cancel-offline").addEventListener("click", () => void run(() => counter.cancelOffline(), () => {
  show("cart"); el("query").focus();
}));
el("sync-now").addEventListener("click", () => void run(() => counter.sync(), updateSync));
el("close-allocation").addEventListener("click", () => {
  if (!window.confirm("Close this offline allocation? The Owner can release its unused stock after the saved sales sync.")) return;
  void run(() => counter.sealOffline(), result => {
    updateSync({ sealPending: !result.sealed });
    if (result.sealed) { el("sync-status").textContent = "Offline allocation closed. The Owner can release the remaining stock."; el("sync-status").hidden = false; }
  });
});
el("print").addEventListener("click", () => window.print());

function clearRefundResults() {
  refundSelection = undefined;
  el("refund-items").hidden = true;
  el("refund-results").replaceChildren();
  el("refund-lines").replaceChildren();
  el("refund-results-status").textContent = "";
}

function selectRefundInvoice(invoice) {
  refundSelection = invoice;
  el("refund-invoice").textContent = "Invoice " + invoice.number;
  el("refund-lines").replaceChildren(...invoice.lines.map(row => {
    const label = document.createElement("label"), input = document.createElement("input");
    label.append(row.name + " · " + amount(row.unitPaisa) + " each · " + row.remaining + " refundable");
    input.type = "number"; input.min = "0"; input.max = row.remaining; input.step = "1"; input.value = "0";
    input.dataset.product = row.productId; label.append(input);
    return label;
  }));
  el("refund-items").hidden = false;
  el("refund-lines").querySelector("input").select();
}

function searchRefunds() {
  clearRefundResults();
  void run(() => counter.findRefunds(el("refund-query").value), result => {
    el("refund-results").replaceChildren(...result.items.map(invoice => {
      const entry = document.createElement("li"), button = document.createElement("button");
      button.type = "button";
      button.textContent = [invoice.businessDate, invoice.number, ...invoice.lines.slice(0, 3).map(row => row.name)].join(" · ");
      button.addEventListener("click", () => selectRefundInvoice(invoice));
      entry.append(button);
      return entry;
    }));
    el("refund-results-status").textContent = result.loading ? (result.disconnected ? "Reconnect to load older invoices." : "Older invoices are still syncing.")
      : result.limited ? "Search covers the invoices available on this counter."
        : result.moreMatches ? "Enter more of the invoice number or product name to narrow the results."
          : result.items.length ? "" : "No refundable invoices found at this counter.";
  });
}

function showRefund(draft, restored = false) {
  if (draft.receipt) {
    const receipt = draft.receipt;
    el("refund-receipt-id").textContent = "Refund " + receipt.id + " · " + receipt.businessDate;
    el("refund-receipt-invoice").textContent = "Original invoice " + receipt.invoiceId;
    el("refund-receipt-status").hidden = draft.syncPending === false;
    lineList(el("refund-receipt-lines"), receipt.lines.map(row => ({ ...row, totalPaisa: row.refundPaisa })));
    el("refund-receipt-total").textContent = "Cash refunded " + amount(receipt.totalPaisa);
    show("refund-receipt");
    return;
  }
  el("refund-recovery-note").hidden = !restored;
  lineList(el("refund-quote-lines"), draft.quote.lines.map(row => ({ ...row, totalPaisa: row.refundPaisa })));
  el("refund-total").textContent = restored ? "Original refund amount " + amount(draft.quote.totalPaisa)
    : "Hand over " + amount(draft.quote.totalPaisa) + " from this counter.";
  show("refund-cash");
}

el("open-refunds").addEventListener("click", () => { show("refunds"); searchRefunds(); el("refund-query").focus(); });
el("refund-search").addEventListener("submit", event => { event.preventDefault(); searchRefunds(); });
el("refund-items").addEventListener("submit", event => {
  event.preventDefault();
  if (!refundSelection) return;
  const quantities = [...el("refund-lines").querySelectorAll("input")];
  if (quantities.some(input => input.value && !/^[0-9]{1,12}$/.test(input.value))) { el("error").textContent = "Enter whole item quantities."; return; }
  const lines = quantities.filter(input => BigInt(input.value || "0") > 0n)
    .map(input => ({ productId: input.dataset.product, quantity: String(BigInt(input.value)) }));
  if (!lines.length) { el("error").textContent = "Enter the number of items to refund."; return; }
  void run(() => counter.prepareRefund(refundSelection.id, lines), draft => showRefund(draft));
});
el("record-refund").addEventListener("click", () => {
  void run(() => counter.collectRefund(), receipt => showRefund({ receipt }));
});
function exitRefund() { clearRefundResults(); show("refunds"); el("refund-query").focus(); }
el("refund-done").addEventListener("click", () => void run(() => counter.finishRefund(), exitRefund));
el("cancel-refund").addEventListener("click", () => void run(() => counter.cancelRefund(), exitRefund));
el("print-refund").addEventListener("click", () => window.print());
el("refund-back").addEventListener("click", () => { clearRefundResults(); show("cart"); showCart(); el("query").focus(); });

function showDrawer(state) {
  el("expense-form").hidden = el("drawer-close-form").hidden = state.closed || !state.enabled;
  const item = state.last;
  const message = state.closed ? "Drawer closed for this business date." : state.enabled ? "" : errors.DRAWER;
  const activity = item?.kind === "expense" ? "Expense saved " + amount(item.details.amountPaisa)
    : item?.kind === "close" ? "Cash count saved for " + item.businessDate : "";
  const stage = state.pending ? "Awaiting sync" : state.closed ? state.approved ? "Approved by the Owner" : "Awaiting Owner review" : "";
  el("drawer-status").textContent = [message, activity, stage].filter(Boolean).join(" · ");
}
function drawerAmount(value) {
  const [rupees, fraction = ""] = value.split(".");
  return String(BigInt(rupees) * 100n + BigInt(fraction.padEnd(2, "0")));
}
async function drawerSaved(receipt) {
  el(receipt.kind === "expense" ? "expense-form" : "drawer-close-form").reset();
  const reply = await counter.drawerStatus();
  if (reply.ok) showDrawer(reply.result);
}
el("open-drawer").addEventListener("click", () => {
  void run(() => counter.drawerStatus(), status => { show("drawer"); showDrawer(status); });
});
el("expense-form").addEventListener("submit", event => {
  event.preventDefault();
  void run(() => counter.recordExpense({ description: el("expense-description").value,
    amountPaisa: drawerAmount(el("expense-amount").value) }), drawerSaved);
});
el("drawer-close-form").addEventListener("submit", event => {
  event.preventDefault();
  void run(() => counter.closeDrawer({ description: el("drawer-note").value, openingPaisa: drawerAmount(el("drawer-opening").value),
    countedPaisa: drawerAmount(el("drawer-counted").value) }), drawerSaved);
});
el("drawer-back").addEventListener("click", () => { show("cart"); showCart(); el("query").focus(); });

el("sign-out").addEventListener("click", () => void run(() => counter.signOut(), () => {
  signedIn = false; cart.clear(); chosen = undefined; originalTotal = undefined;
  el("items").replaceChildren(); el("results").replaceChildren(); el("payment-lines").replaceChildren(); el("receipt-lines").replaceChildren();
  for (const field of ["receipt-shop", "receipt-number", "receipt-total", "change", "cash-total"]) el(field).textContent = "";
  clearRefundResults();
  for (const field of ["refund-invoice", "refund-quote-lines", "refund-total", "refund-receipt-id", "refund-receipt-invoice", "refund-receipt-lines", "refund-receipt-total"]) el(field).replaceChildren();
  el("refund-query").value = "";
  el("expense-form").reset(); el("drawer-close-form").reset(); el("drawer-status").textContent = "";
  el("add").hidden = true; el("tender").value = ""; el("query").value = "";
  el("title").textContent = "Shared counter sign-in"; show("sign-in"); el("email").focus();
}));
setInterval(() => {
  if (signedIn && autoCheck && panel === "recovery" && !busy) recover();
}, 10000);
