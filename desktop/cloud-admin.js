"use strict";

const el = id => document.getElementById(id);
const client = window.shopPOSCloudAdmin;
const display = new Intl.NumberFormat("en-PK");
const messages = {
  PASSWORD: "Check your owner email and password.",
  OWNER: "Sign in with the owner account for this shop.",
  SETUP: "Your shop's cloud database needs the latest Shop POS update. Ask the person managing Supabase to apply it.",
  EXPIRED: "Your sign-in expired. Sign in again to continue.",
  UNAVAILABLE: "Shop POS could not connect. Check your internet and try again.",
  COUNTER: "This counter setup could not be confirmed. Check that shared sales are active and retry with the original counter name.",
  ALLOCATION: "Check the product codes and available stock. An existing allocation must be synced and closed at the counter before the stock can be released.",
  OPERATIONS: "Check the details and refresh the records before trying again.",
};
let busy = false, expiration, allocations = [];

function show(id, heading) {
  for (const panel of ["sign-in", "dashboard"]) el(panel).hidden = panel !== id;
  el("heading").textContent = heading;
}

function reset() {
  clearTimeout(expiration);
  el("password").value = "";
  for (const id of ["drawer-history", "inspection-list", "recovery-counters", "operations-result"]) el(id).replaceChildren();
  el("drawer-history-form").reset(); el("inspection-search").reset();
  allocations = []; el("reserve-stock").hidden = true; el("allocation-products").value = ""; el("allocation-counter").replaceChildren();
  for (const id of ["overview-status", "sales", "refunds", "net-sales", "invoices", "products", "counter-result", "backup-status"]) el(id).textContent = "";
  show("sign-in", "Sign in to Shop POS");
  el("email").focus();
}

function rupees(value) {
  const original = BigInt(value), paisa = original < 0n ? -original : original, fraction = paisa % 100n;
  return (original < 0n ? "−" : "") + "Rs. " + display.format(paisa / 100n) + (fraction ? "." + String(fraction).padStart(2, "0") : "");
}

function showDashboard(result) {
  const { overview, expiresAtMs } = result;
  show("dashboard", overview.shopName);
  el("overview-status").textContent = overview.ready ? "Shop activity for " + overview.businessDate : "Shop linked. Shared sales and stock will appear after the shop's records are migrated and shared checkout is enabled.";
  el("figures").hidden = !overview.ready;
  el("register-counter").hidden = !overview.ready || !result.counterSetupAllowed;
  el("offline-stock").hidden = !overview.ready;
  el("operations").hidden = !overview.ready;
  const backup = overview.ready ? overview.backup : undefined;
  el("cloud-backups").hidden = !backup;
  if (backup) {
    const time = backup.lastSnapshotAt ? new Intl.DateTimeFormat("en-PK", { dateStyle: "medium", timeStyle: "short",
      timeZone: "Asia/Karachi" }).format(new Date(backup.lastSnapshotAt)) : null;
    const pending = BigInt(backup.pending);
    const waiting = pending ? display.format(pending) + (pending === 1n ? " backup request waiting" : " backup requests waiting") : "";
    el("backup-status").textContent = [time ? "Last successful backup " + time : "Awaiting first cloud backup", waiting]
      .filter(Boolean).join(" · ");
  }
  if (overview.ready && !el("drawer-date").value) el("drawer-date").value = overview.businessDate;
  if (overview.ready) {
    el("sales").textContent = rupees(overview.salesPaisa);
    for (const [field, value] of [["refunds", overview.refundsPaisa], ["net-sales", overview.netSalesPaisa]]) {
      el(field + "-label").hidden = el(field).hidden = value === undefined;
      el(field).textContent = value === undefined ? "" : rupees(value);
    }
    el("invoices").textContent = display.format(BigInt(overview.invoiceCount));
    el("products").textContent = display.format(BigInt(overview.activeProducts));
  }
  clearTimeout(expiration);
  expiration = setTimeout(() => { reset(); el("error").textContent = messages.EXPIRED; }, Math.max(0, expiresAtMs - Date.now()));
}

async function run(operation, completed) {
  if (busy) return;
  busy = true;
  el("error").textContent = "";
  for (const button of document.querySelectorAll("button")) button.disabled = true;
  try {
    const reply = await operation();
    if (reply?.ok) await completed(reply.result);
    else {
      if (reply?.code === "EXPIRED" || reply?.code === "OWNER") reset();
      el("error").textContent = messages[reply?.code] || messages.UNAVAILABLE;
    }
  } catch { el("error").textContent = messages.UNAVAILABLE; }
  finally { busy = false; for (const button of document.querySelectorAll("button")) button.disabled = false; }
}

el("sign-in").addEventListener("submit", event => {
  event.preventDefault();
  void run(() => {
    const password = el("password").value;
    el("password").value = "";
    return client.signIn(el("email").value.trim(), password);
  }, showDashboard);
});
el("sign-out").addEventListener("click", () => void run(() => client.signOut(), reset));
el("refresh").addEventListener("click", () => void run(() => client.refresh(), showDashboard));
el("register-counter").addEventListener("submit", event => {
  event.preventDefault();
  void run(() => client.register(el("counter-name").value.trim()), result => {
    el("counter-result").textContent = result.counterName + " is registered. Open Shared counter from the Shop POS menu.";
  });
});

function selectedAllocation() { return allocations.find(row => row.counterId === el("allocation-counter").value); }
function showAllocation() {
  const row = selectedAllocation();
  el("allocation-lines").hidden = !row || !!row.grantId;
  el("release-stock").hidden = !row?.sealed;
  el("allocation-status").textContent = !row ? "Register a counter to reserve offline stock."
    : row.sealed ? "Synced and closed at the counter. Unused stock can now be released."
      : row.expired ? "Expired. Sync and close the allocation at the counter before releasing stock."
        : row.grantId ? "Stock reserved. The counter will download it while signed in and online." : "";
}

async function loadAllocations() {
  const previous = el("allocation-counter").value;
  const reply = await client.offlineAllocations();
  if (!reply.ok) return reply;
  allocations = reply.result;
  el("allocation-counter").replaceChildren(...allocations.map(row => new Option(row.label, row.counterId)));
  if (allocations.some(row => row.counterId === previous)) el("allocation-counter").value = previous;
  el("reserve-stock").hidden = false;
  showAllocation();
  return reply;
}

el("load-allocations").addEventListener("click", () => void run(loadAllocations, () => {}));
el("allocation-counter").addEventListener("change", showAllocation);
el("reserve-stock").addEventListener("submit", event => {
  event.preventDefault();
  const row = selectedAllocation();
  if (!row || row.grantId) return;
  void run(async () => {
    const reply = await client.issueOfflineStock(row.counterId, el("allocation-products").value);
    if (!reply.ok) return reply;
    el("allocation-products").value = "";
    return loadAllocations();
  }, () => {});
});
el("release-stock").addEventListener("click", () => {
  const row = selectedAllocation();
  if (!row?.sealed) return;
  void run(async () => {
    const reply = await client.releaseOfflineStock(row.counterId, row.grantId);
    return reply.ok ? loadAllocations() : reply;
  }, () => {});
});

function node(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}
function field(parent, label, options = {}) {
  const element = node("label", label), input = document.createElement("input");
  Object.assign(input, { required: true }, options);
  element.append(input); parent.append(element);
  return input;
}
function submit(parent, label, operation) {
  const button = node("button", label);
  parent.append(button);
  parent.addEventListener("submit", event => { event.preventDefault(); operation(); });
}
function paisaFromRupees(value) {
  const negative = value.startsWith("-");
  const [whole, fraction = ""] = (negative ? value.slice(1) : value).split(".");
  const magnitude = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  return String(negative ? -magnitude : magnitude);
}
function operationResult(message) { el("operations-result").textContent = message; }
function mutate(operation, message, reload) {
  void run(async () => {
    const reply = await operation();
    if (!reply.ok) return reply;
    operationResult(message);
    return reload();
  }, () => {});
}

async function loadDrawerHistory() {
  const reply = await client.drawerReport(el("drawer-date").value);
  if (!reply.ok) return reply;
  const { expensesPaisa, expenses, closings } = reply.result;
  const history = el("drawer-history");
  history.replaceChildren(node("p", "Cash expenses " + rupees(expensesPaisa)));
  if (expenses.length) {
    const list = document.createElement("ul");
    list.append(...expenses.map(row => node("li", [row.counter, row.description, rupees(row.amount)].join(" · "))));
    history.append(list);
  }
  if (!closings.length) history.append(node("p", "No drawer closings for this date."));
  for (const row of closings) {
    const section = document.createElement("section");
    section.append(node("h3", row.counter), node("p", "Expected " + rupees(row.expectedPaisa) + " · Counted " + rupees(row.countedPaisa)
      + " · Difference " + rupees(row.variancePaisa)));
    if (row.note) section.append(node("p", row.note));
    if (row.approved) section.append(node("p", ["Approved", row.approvalNote].filter(Boolean).join(" · ")));
    else {
      const form = document.createElement("form");
      const note = field(form, row.variancePaisa === "0" ? "Approval note (optional)" : "Reason for the cash difference",
        { maxLength: 160, required: row.variancePaisa !== "0" });
      submit(form, "Approve drawer closing", () => mutate(() => client.approveDrawer(row.id, note.value.trim()), "Drawer closing approved.", loadDrawerHistory));
      section.append(form);
    }
    history.append(section);
  }
  return reply;
}
el("drawer-history-form").addEventListener("submit", event => { event.preventDefault(); void run(loadDrawerHistory, () => {}); });

async function loadInspections() {
  const reply = await client.pendingInspections(el("inspection-query").value.trim());
  if (!reply.ok) return reply;
  const target = el("inspection-list");
  target.replaceChildren();
  if (!reply.result.length) target.append(node("p", "No returned items match this search."));
  for (const pending of reply.result) {
    const item = document.createElement("details"), form = document.createElement("form");
    item.append(node("summary", pending.businessDate + " · Invoice " + pending.invoiceNumber), node("p", "Refund " + pending.id));
    const controls = pending.lines.map(line => {
      const row = document.createElement("fieldset");
      row.append(node("legend", line.name + " · " + line.remaining + " pending"));
      const options = { inputMode: "numeric", pattern: "[0-9]{1,12}", value: "0" };
      const restock = field(row, "Units to restock", options), writeOff = field(row, "Units to write off", options);
      form.append(row);
      return { line, restock, writeOff };
    });
    const note = field(form, "Inspection note", { maxLength: 160 });
    submit(form, "Save inspection", () => {
      const lines = controls.map(({ line, restock, writeOff }) => ({
        productId: line.productId, restock: String(BigInt(restock.value)), writeOff: String(BigInt(writeOff.value)),
      })).filter(line => line.restock !== "0" || line.writeOff !== "0");
      if (!lines.length) { operationResult("Enter the units inspected."); return; }
      mutate(() => client.saveInspection(pending.id, { lines, note: note.value.trim(), revision: pending.revision }), "Inspection saved.", loadInspections);
    });
    item.append(form); target.append(item);
  }
  return reply;
}
el("inspection-search").addEventListener("submit", event => { event.preventDefault(); void run(loadInspections, () => {}); });

function checkoutRecovery(parent, id) {
  const button = node("button", "Review pending checkout"), details = document.createElement("div");
  button.type = "button"; parent.append(button, details);
  button.addEventListener("click", () => void run(() => client.inspectCheckout(id), response => {
    details.replaceChildren(node("p", "Original invoice " + id));
    if (response.state !== "PREPARED") { details.append(node("p", "This checkout was already resolved. Refresh the counters.")); return; }
    details.append(node("p", "Invoice total " + rupees(response.preview.totalPaisa)));
    const form = document.createElement("form");
    const selector = document.createElement("select"), label = node("label", "Verified cash outcome");
    selector.append(new Option("No cash received", "CANCEL_NO_CASH"), new Option("Cash received", "RECORD_CASH_RECEIVED"));
    label.append(selector); form.append(label);
    const cash = document.createElement("div");
    cash.hidden = true; form.append(cash);
    const tender = field(cash, "Original cash received in rupees", { required: false, pattern: "[0-9]{1,15}", inputMode: "numeric" });
    const paidOn = field(cash, "Original payment date", { type: "date", required: false, value: el("drawer-date").value });
    selector.addEventListener("change", () => { cash.hidden = selector.value === "CANCEL_NO_CASH"; tender.required = paidOn.required = !cash.hidden; });
    const reason = field(form, "Evidence for the verified outcome", { maxLength: 200 });
    submit(form, "Resolve original checkout", () => {
      if (!window.confirm("Record this verified outcome for the original checkout?")) return;
      mutate(() => client.reconcileCheckout(id, { action: selector.value, reason: reason.value.trim(),
        tender: cash.hidden ? null : paisaFromRupees(tender.value), paidOn: paidOn.value }), "Original checkout resolved.", loadRecovery);
    });
    details.append(form);
  }));
}

async function loadRecovery() {
  const reply = await client.recoveryCounters();
  if (!reply.ok) return reply;
  const target = el("recovery-counters");
  target.replaceChildren();
  if (!reply.result.length) target.append(node("p", "No shared counters found."));
  for (const counter of reply.result) {
    const area = document.createElement("details");
    area.append(node("summary", counter.counter));
    target.append(area);
    if (counter.reconciledAt) {
      area.append(node("p", "Reconciled · Missing units " + counter.result.missingUnits + " · Cash difference "
        + rupees(counter.result.cashDifferencePaisa)), node("p", counter.reconciliationNote));
      continue;
    }
    if (counter.pendingCheckout) checkoutRecovery(area, counter.pendingCheckout);
    if (!counter.grantId) {
      if (!counter.pendingCheckout) {
        const retire = node("button", "Disable lost counter");
        retire.addEventListener("click", () => {
          if (window.confirm("Disable " + counter.counter + "? This counter has no offline allocation.")) {
            mutate(() => client.retireCounter(counter.counterId), "Counter disabled.", loadRecovery);
          }
        });
        area.append(retire);
      }
      continue;
    }
    if (!counter.missing) {
      const form = document.createElement("form"), note = field(form, "Reason the counter is missing", { maxLength: 160 });
      submit(form, "Report missing", () => mutate(() => client.reportMissing(counter.grantId, note.value.trim()), "Counter reported missing.", loadRecovery));
      area.append(form);
      continue;
    }
    if (!counter.canReconcile) {
      area.append(node("p", counter.pendingCheckout ? "Resolve the original checkout before final reconciliation."
        : "Stock stays reserved until the original allowance expires on " + new Date(counter.expiresAt).toLocaleString("en-PK", { timeZone: "Asia/Karachi" }) + "."));
      continue;
    }
    const form = document.createElement("form");
    const recovered = counter.lines.map(line => [line.productId, field(form, line.name + " (" + line.code + ") · Recovered out of " + line.unaccounted,
      { inputMode: "numeric", pattern: "[0-9]{1,12}" })]);
    const cash = field(form, "Verified cash difference in rupees (negative for shortfall)", { inputMode: "decimal", pattern: "-?[0-9]{1,12}([.][0-9]{1,2})?" });
    const note = field(form, "Evidence for stock and cash counts", { maxLength: 160 });
    submit(form, "Reconcile and disable counter", () => {
      if (!window.confirm("Reconcile from these physical counts and disable " + counter.counter + "?")) return;
      const lines = Object.fromEntries(recovered.map(([id, input]) => [id, String(BigInt(input.value))]));
      mutate(() => client.reconcileMissing(counter.grantId, { sequence: counter.sequence, lines, cash: paisaFromRupees(cash.value),
        note: note.value.trim() }), "Lost counter reconciled.", loadRecovery);
    });
    area.append(form);
  }
  return reply;
}
el("recovery-list").addEventListener("click", () => void run(loadRecovery, () => {}));
