(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (n, cents = false) => (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 });
  const ym = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  const thisMonth = () => ym(new Date());
  const shift = (m, n) => { const [y, mo] = m.split("-").map(Number); return ym(new Date(y, mo - 1 + n, 1)); };
  const monthName = (m, short) => { const [y, mo] = m.split("-").map(Number); return new Date(y, mo - 1, 1).toLocaleDateString("en-US", short ? { month: "short" } : { month: "long", year: "numeric" }); };

  let token = null;
  try { token = localStorage.getItem("moneybook-token"); } catch {}
  let month = thisMonth(), screen = "month", editing = false, confirmRemove = null, txCache = [], showInternal = false;
  // Set when you tap a box or category on the Month tab: Activity then lists only what's behind it.
  let filter = null;

  function toast(msg) { const t = $("#toast"); t.textContent = msg; t.hidden = false; clearTimeout(toast.h); toast.h = setTimeout(() => (t.hidden = true), 2600); }
  function notice(msg) { $("#notice").textContent = msg ?? ""; $("#notice").hidden = !msg; }

  async function api(path, { method = "GET", body, timeout = 30000 } = {}) {
    let res;
    try {
      res = await fetch(path, {
        method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout?.(timeout),
      });
    } catch (err) {
      throw new Error(err.name === "TimeoutError" ? "The server took too long to answer. Try again in a minute." : "Couldn't reach the server. Check your internet connection.");
    }
    const json = await res.json().catch(() => ({}));
    if (res.status === 401) { lock("That password didn't match. Try again."); throw new Error("locked"); }
    // A crash before the app starts comes back as a plain error page; point to the host's logs.
    if (!res.ok) throw new Error(json.error ?? `The server had a problem (error ${res.status}). Check the Logs tab in Vercel for the reason.`);
    return json;
  }

  /* ---------- unlock ---------- */
  function lock(err) {
    token = null; try { localStorage.removeItem("moneybook-token"); } catch {}
    $("#app").hidden = true; $("#login").hidden = false;
    $("#loginError").textContent = err ?? ""; $("#loginError").hidden = !err;
  }
  $("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    token = $("#token").value.trim();
    const btn = e.submitter ?? $("#loginForm button");
    btn.disabled = true; btn.textContent = "Checking…"; $("#loginError").hidden = true;
    try { await api("/api/accounts"); }
    catch (err) {
      if (err.message !== "locked") { $("#loginError").textContent = err.message; $("#loginError").hidden = false; }
      return;
    } finally { btn.disabled = false; btn.textContent = "Unlock"; }
    try { localStorage.setItem("moneybook-token", token); } catch {}
    $("#token").value = ""; $("#login").hidden = true; $("#app").hidden = false; load(); autoSync();
  });

  /* ---------- screens ---------- */
  const TITLES = { month: "Month", accounts: "Accounts", activity: "Activity" };
  document.querySelectorAll(".tabbar button").forEach((b) => b.addEventListener("click", () => { filter = null; show(b.dataset.tab); }));
  function show(name) {
    screen = name;
    document.querySelectorAll(".tabbar button").forEach((b) => (b.dataset.tab === name ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current")));
    document.querySelectorAll("main section").forEach((s) => (s.hidden = s.dataset.screen !== name));
    $("#screenTitle").textContent = TITLES[name];
    $("#monthNav").hidden = name === "accounts";
    notice(null); load();
  }
  $("#prevM").onclick = () => { month = shift(month, -1); load(); };
  $("#nextM").onclick = () => { month = shift(month, 1); load(); };

  async function load() {
    $("#monthLabel").textContent = monthName(month);
    $("#nextM").disabled = month >= thisMonth();
    try {
      if (screen === "month") renderMonth(await api(`/api/summary?month=${month}`));
      if (screen === "accounts") renderAccounts(await api("/api/accounts"));
      if (screen === "activity") { txCache = (await api(`/api/transactions?month=${month}`)).transactions; renderTx(); }
    } catch (e) { if (e.message !== "locked") notice(e.message); }
  }

  /* ---------- month ---------- */
  function renderMonth(s) {
    $("#sIn").textContent = money(s.income);
    $("#sOut").textContent = money(s.spent);
    const prev = s.trend.at(-2)?.spent ?? 0;
    $("#sOutSub").textContent = prev ? (s.spent <= prev ? `${money(prev - s.spent)} less than last month` : `${money(s.spent - prev)} more than last month`) : "spending this month";
    $("#sSaved").textContent = money(s.saved);
    $("#sRate").textContent = s.income ? `${Math.round((s.saved / s.income) * 100)}% of income` : `${money(s.movedToSavings)} to savings`;
    $("#sNet").textContent = money(s.netWorth);
    $("#sCards").textContent = money(s.cardPayments);
    $("#sOwed").textContent = money(s.cardsOwed);
    $("#sSavings").textContent = money(s.totalSavings);
    $("#editLimits").textContent = editing ? "Done" : "Set limits";

    if (!s.categories.length) $("#cats").innerHTML = `<p class="muted">No spending in ${esc(monthName(month))} yet. Link a bank on the Accounts tab.</p>`;
    else {
      const max = Math.max(1, ...s.categories.map((c) => Math.max(c.spent, c.limit ?? 0)));
      $("#cats").innerHTML = s.categories.map((c) => {
        const pct = c.limit ? c.spent / c.limit : 0;
        const cls = c.limit ? (pct > 1 ? "" : pct > 0.85 ? "near" : "ok") : "";
        const w = c.limit ? Math.min(100, pct * 100) : (c.spent / max) * 100;
        const right = editing
          ? `<input inputmode="decimal" data-cat="${esc(c.category)}" value="${c.limit ?? ""}" placeholder="no limit" aria-label="Monthly limit for ${esc(c.label)}">`
          : `<span class="num">${money(c.spent)}${c.limit ? ` <small>/ ${money(c.limit)}</small>` : ""}</span>`;
        const note = c.limit && !editing ? `<small>${pct > 1 ? money(c.spent - c.limit) + " over" : money(c.limit - c.spent) + " left"}</small>` : "";
        const open = editing ? "" : ` data-cat-open="${esc(c.category)}" data-label="${esc(c.label)}" role="button" tabindex="0"`;
        return `<div class="cat"${open}><span>${esc(c.label)} ${note}</span>${right}<div class="bar"><i class="${cls}" style="width:${w}%"></i></div></div>`;
      }).join("");
    }
    renderTrend(s.trend);
    renderAlert(s.spent);
  }

  /* ---------- spending alert ---------- */
  // Phone alerts need the app opened from its home-screen icon (iPhone, iOS 16.4 or newer).
  let alertInfo = null;
  const b64 = (s) => Uint8Array.from(atob((s + "=".repeat((4 - (s.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const pushReady = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

  async function renderAlert(spent) {
    try { alertInfo ??= await api("/api/alerts"); } catch { return; }
    const input = $("#alertLimit");
    if (document.activeElement !== input) input.value = alertInfo.limit || "";
    const limit = alertInfo.limit;
    const subscribed = pushReady() && Notification.permission === "granted" && !!(await navigator.serviceWorker.ready.then((r) => r.pushManager.getSubscription()).catch(() => null));
    $("#alertState").textContent = !limit ? "Off" : subscribed ? "✓ On" : "Not on this phone yet";
    $("#alertState").classList.toggle("on", !!limit && subscribed);
    const thisMonthView = month === thisMonth();
    $("#alertOver").hidden = !(limit && spent > limit);
    $("#alertOver").textContent = `${thisMonthView ? "You're" : "You were"} ${money(spent - limit)} over your ${money(limit)} limit${thisMonthView ? " this month" : ""}.`;
    $("#alertOn").hidden = subscribed || !limit;
    const help = !pushReady() || (isIOS && !standalone)
      ? "To get alerts, open Money Book from its icon on your home screen, then tap the button here."
      : Notification.permission === "denied" ? "Notifications are blocked. Turn them on in Settings → Notifications → Money Book." : "";
    $("#alertHelp").textContent = help; $("#alertHelp").hidden = !help;
    if (help && (!pushReady() || (isIOS && !standalone))) $("#alertOn").hidden = true;
  }
  $("#alertLimit").addEventListener("change", async () => {
    const limit = Math.max(0, Number($("#alertLimit").value.replace(/[$,\s]/g, "")) || 0);
    try { await api("/api/alerts", { method: "PUT", body: { limit } }); alertInfo = null; toast(limit ? `Alert set at ${money(limit)}` : "Spending alert off"); }
    catch (err) { if (err.message !== "locked") notice(err.message); }
    load();
  });
  $("#alertOn").onclick = async () => {
    const btn = $("#alertOn"); btn.disabled = true;
    try {
      // Must be asked right from the tap, or iPhone won't show the permission prompt.
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { notice("Alerts need notification permission. You can turn it on in Settings → Notifications → Money Book."); return; }
      const reg = await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(alertInfo.publicKey) });
      await api("/api/alerts/subscribe", { method: "POST", body: { subscription: sub.toJSON() }, timeout: 60000 });
      toast("Alerts are on");
    } catch (err) { if (err.message !== "locked") notice(`Couldn't turn on alerts: ${err.message}`); }
    finally { btn.disabled = false; alertInfo = null; load(); }
  };
  /* ---------- tap a box or category to see what's behind it ---------- */
  const SPEND_KINDS = ["spending", "refund", "investing"];
  const TILE_FILTERS = {
    in: { title: "Money in", test: (t) => t.kind === "income" || t.kind === "received", sign: -1 },
    spent: { title: "Spent", test: (t) => SPEND_KINDS.includes(t.kind), sign: 1 },
    saved: { title: "Money in and spent", test: (t) => t.counted, sign: -1 },
    cards: { title: "Paid to cards", test: (t) => t.kind === "card_payment", sign: 1, internal: true },
  };
  function openFilter(f) { filter = f; showInternal = false; $("#search").value = ""; show("activity"); window.scrollTo(0, 0); }
  document.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", () => {
    const k = b.dataset.open;
    if (k === "accounts") { filter = null; show("accounts"); }
    else openFilter(TILE_FILTERS[k]);
  }));
  $("#cats").addEventListener("click", (e) => {
    if (editing) return;
    const c = e.target.closest("[data-cat-open]");
    if (c) openFilter({ title: c.dataset.label, test: (t) => t.bucket === c.dataset.catOpen, sign: 1 });
  });
  $("#cats").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.closest("[data-cat-open]")?.click(); });
  $("#clearFilter").onclick = () => { filter = null; renderTx(); };

  $("#editLimits").onclick = async () => {
    if (editing) {
      const inputs = [...document.querySelectorAll("#cats input")];
      for (const i of inputs) await api(`/api/budgets/${encodeURIComponent(i.dataset.cat)}`, { method: "PUT", body: { monthlyLimit: Number(i.value) || 0 } }).catch(() => {});
      toast("Limits saved");
    }
    editing = !editing; load();
  };
  function renderTrend(rows) {
    const max = Math.max(100, ...rows.flatMap((r) => [r.spent, r.saved]));
    const step = 10 ** Math.floor(Math.log10(max)), top = Math.ceil(max / step) * step;
    const W = 360, H = 190, L = 46, B = 24, T = 8, cw = (W - L - 4) / 6, bw = Math.min(16, cw / 2 - 5);
    const y = (v) => T + (H - T - B) * (1 - Math.max(0, v) / top);
    let g = "";
    for (const v of [0, top / 2, top]) g += `<line x1="${L}" x2="${W - 4}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" font-size="10" fill="var(--muted)" font-family="var(--mono)">${money(v)}</text>`;
    rows.forEach((r, i) => {
      const cx = L + cw * i + cw / 2, cur = r.month === month, op = cur ? 1 : 0.55;
      g += `<rect x="${cx - bw - 1}" y="${y(r.spent)}" width="${bw}" height="${y(0) - y(r.spent)}" rx="2" fill="var(--spend)" opacity="${op}"><title>Spent ${money(r.spent)}</title></rect>`;
      g += `<rect x="${cx + 1}" y="${y(r.saved)}" width="${bw}" height="${y(0) - y(r.saved)}" rx="2" fill="var(--save)" opacity="${op}"><title>Saved ${money(r.saved)}</title></rect>`;
      g += `<text x="${cx}" y="${H - 6}" text-anchor="middle" font-size="11" fill="${cur ? "var(--ink)" : "var(--muted)"}" font-weight="${cur ? 600 : 400}">${monthName(r.month, true)}</text>`;
    });
    $("#trend").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Spent and saved, last six months">${g}</svg>`;
  }

  /* ---------- accounts ---------- */
  function renderAccounts({ banks, accounts }) {
    $("#syncNow").hidden = !banks.length;
    if (!banks.length) {
      $("#banks").innerHTML = `<div class="card"><p class="muted" style="margin:0">No banks linked yet. Tap “Link a bank or card” and sign in through Plaid. In Plaid's test mode, use username <b>user_good</b> and password <b>pass_good</b>.</p></div>`;
      return;
    }
    $("#banks").innerHTML = banks.map((b) => `
      <div class="card">
        ${b.sync_error && !b.test ? `<p class="banknote">${b.sync_error === "ITEM_LOGIN_REQUIRED" || b.sync_error === "PENDING_EXPIRATION" ? "This bank wants you to sign in again before it shares new transactions." : `This bank stopped updating (${esc(b.sync_error)}). Signing in again usually fixes it.`}</p>
        <button class="primary" data-reconnect="${esc(b.id)}">Reconnect ${esc(b.institution ?? "bank")}</button>` : ""}
        ${b.test ? `<p class="why" style="margin:0 0 8px">Test bank with fake data from Plaid's test mode. It isn't counted in your numbers. Unlink it to clear it out.</p>` : ""}
        <div class="row"><h2>${esc(b.institution ?? "Bank")}${b.test ? " (test)" : ""}</h2><small class="muted">${b.synced_at ? "Synced " + new Date(b.synced_at.replace(" ", "T") + "Z").toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Not synced"}</small></div>
        ${accounts.filter((a) => a.item_id === b.id).map((a) => {
          const owed = a.type === "credit" || a.type === "loan";
          const bal = a.current == null ? "–" : owed ? `${money(a.current, true)} owed` : money(a.current, true);
          const tag = a.type === "depository" ? `<button class="savetag ${a.savings ? "on" : ""}" data-savings="${esc(a.id)}" data-on="${a.savings ? 1 : 0}">${a.savings ? "✓ In total savings" : "Add to total savings"}</button>` : "";
          return `<div class="acct-wrap"><div class="acct"><div>${esc(a.name)}${a.mask ? ` ••${esc(a.mask)}` : ""}<small>${esc(a.subtype ?? a.type)}</small></div><b class="${owed ? "c-spend" : ""}">${bal}</b></div>${tag}</div>`;
        }).join("")}
        <button class="danger" data-remove="${esc(b.id)}">${confirmRemove === b.id ? "Tap again to unlink and delete its data" : "Unlink"}</button>
      </div>`).join("");
  }
  $("#banks").addEventListener("click", async (e) => {
    const rc = e.target.closest("[data-reconnect]");
    if (rc) return openPlaid(rc, { itemId: rc.dataset.reconnect }, async () => {
      await api("/api/sync", { method: "POST", timeout: 120000 });
      toast("Reconnected and up to date");
    });
    const sv = e.target.closest("[data-savings]");
    if (sv) {
      try { await api(`/api/accounts/${encodeURIComponent(sv.dataset.savings)}`, { method: "PUT", body: { savings: sv.dataset.on !== "1" } }); }
      catch (err) { if (err.message !== "locked") notice(err.message); }
      return load();
    }
    const id = e.target.closest("[data-remove]")?.dataset.remove;
    if (!id) return;
    if (confirmRemove !== id) { confirmRemove = id; load(); return; }
    confirmRemove = null;
    try { await api(`/api/banks/${encodeURIComponent(id)}`, { method: "DELETE" }); toast("Unlinked"); } catch (err) { notice(err.message); }
    load();
  });

  // Plaid's own sign-in screen opens on top of the app. Your bank password goes to Plaid, never to this app.
  // With an itemId it signs you back in to a bank you already linked (no new link, no extra Plaid slot).
  async function openPlaid(btn, body, onDone) {
    const label = btn.textContent;
    const reset = () => { btn.disabled = false; btn.textContent = label; };
    if (!window.Plaid) { notice("Plaid didn't load. Check your connection and reload the page."); return; }
    btn.disabled = true; btn.textContent = "Opening Plaid…"; notice(null);
    try {
      const { linkToken } = await api("/api/link-token", { method: "POST", body });
      const handler = window.Plaid.create({
        token: linkToken,
        onSuccess: async (publicToken, meta) => {
          btn.textContent = "Pulling in your transactions…";
          try { await onDone(publicToken, meta); } catch (err) { if (err.message !== "locked") notice(err.message); }
          reset(); load();
        },
        onExit: (err) => {
          reset();
          if (err) notice(err.display_message || err.error_message || "Plaid closed with an error.");
        },
      });
      handler.open();
    } catch (err) {
      reset();
      if (err.message !== "locked") notice(err.message);
    }
  }
  $("#linkBank").onclick = () => openPlaid($("#linkBank"), {}, async (publicToken, meta) => {
    const r = await api("/api/exchange", { method: "POST", body: { publicToken, institution: meta.institution?.name }, timeout: 120000 });
    toast(`Linked ${meta.institution?.name ?? "your bank"}: ${r.added} transactions`);
  });

  // Fresh numbers without visiting Accounts: when the app opens (or comes back on screen) and the
  // last sync is over an hour old, check the banks in the background and redraw when done.
  let syncing = false, lastTry = 0;
  async function autoSync() {
    if (!token || syncing || Date.now() - lastTry < 10 * 60 * 1000) return;
    syncing = true; lastTry = Date.now();
    try {
      const { banks } = await api("/api/accounts");
      const real = banks.filter((b) => !b.test);
      const stale = real.some((b) => !b.synced_at || Date.now() - Date.parse(b.synced_at.replace(" ", "T") + "Z") > 60 * 60 * 1000);
      if (!stale) return;
      const { results } = await api("/api/sync", { method: "POST", timeout: 120000 });
      const failed = results.filter((r) => r.error && real.some((b) => b.id === r.item));
      const added = results.reduce((n, r) => n + (r.added ?? 0), 0);
      if (failed.length) notice(`${failed.map((f) => f.institution ?? "A bank").join(", ")} needs you to sign in again. Open Accounts and tap Reconnect.`);
      else if (added) toast(`${added} new transaction${added === 1 ? "" : "s"}`);
      load();
    } catch { /* quiet: the numbers already on screen still work */ }
    finally { syncing = false; }
  }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") autoSync(); });

  $("#syncNow").onclick = async () => {
    const btn = $("#syncNow"); btn.disabled = true; btn.textContent = "Checking your banks…";
    try {
      const { results } = await api("/api/sync", { method: "POST", timeout: 120000 });
      const failed = results.filter((r) => r.error);
      if (failed.length) notice(`${failed.map((f) => f.institution ?? "A bank").join(", ")} needs you to sign in again. Tap Reconnect below.`);
      else toast(`Up to date: ${results.reduce((n, r) => n + (r.added ?? 0), 0)} new`);
    } catch (err) { notice(err.message); }
    btn.disabled = false; btn.textContent = "Sync now"; load();
  };

  /* ---------- activity ---------- */
  $("#search").addEventListener("input", renderTx);
  function renderTx() {
    const q = $("#search").value.trim().toLowerCase();
    const inFilter = filter ? txCache.filter(filter.test) : txCache;
    $("#filterBar").hidden = !filter;
    if (filter) {
      const total = inFilter.reduce((n, t) => n + t.amount * filter.sign, 0);
      $("#filterTitle").textContent = filter.title;
      $("#filterSum").textContent = `${money(total, true)} · ${inFilter.length} transaction${inFilter.length === 1 ? "" : "s"} in ${monthName(month)}`;
    }
    const matches = inFilter.filter((t) => !q || `${t.merchant ?? ""} ${t.name} ${t.label}`.toLowerCase().includes(q));
    // Money moving between your own linked accounts is hidden unless you ask to see it.
    const hidden = filter ? 0 : matches.filter((t) => t.internal).length;
    const rows = showInternal || filter?.internal ? matches : matches.filter((t) => !t.internal);
    $("#showInternal").hidden = !hidden;
    $("#showInternal").textContent = showInternal ? "Hide moves between your accounts" : `Show ${hidden} move${hidden === 1 ? "" : "s"} between your accounts`;
    $("#txList").innerHTML = rows.length ? rows.map((t) => {
      const moneyIn = t.amount < 0; // Plaid: negative means money came in
      const why = t.counted && t.kind !== "refund" ? "" : `<em class="why">${esc(t.why)}</em>`;
      return `<li data-tx="${esc(t.id)}" class="${t.counted ? "" : "skip"}" role="button" tabindex="0"><span class="d">${t.date.slice(5).replace("-", "/")}</span>
        <span class="n">${esc(t.merchant ?? t.name)}<small>${esc(t.label)} · ${esc(t.account)}${t.pending ? " · pending" : ""}</small>${why}</span>
        <span class="a ${moneyIn ? "c-in" : ""}">${moneyIn ? "+" : "−"}${money(Math.abs(t.amount), true)}</span></li>`;
    }).join("") : `<li class="empty">Nothing in ${esc(monthName(month))}${q ? " matches" : ""}.</li>`;
  }
  $("#showInternal").onclick = () => { showInternal = !showInternal; renderTx(); };
  // Tap a transaction to stop counting it (or count it again). Tapping one you changed puts it back to automatic.
  $("#txList").addEventListener("click", async (e) => {
    const t = txCache.find((x) => x.id === e.target.closest("[data-tx]")?.dataset.tx);
    if (!t || t.kind === "test") return;
    const counted = t.override !== null ? null : !t.counted;
    try {
      await api(`/api/transactions/${encodeURIComponent(t.id)}`, { method: "PUT", body: { counted } });
      toast(counted === null ? "Back to automatic" : counted ? "Now counted" : "Won't count this one");
    } catch (err) { if (err.message !== "locked") notice(err.message); }
    load();
  });

  if (token) { $("#app").hidden = false; load(); autoSync(); } else lock();
})();
