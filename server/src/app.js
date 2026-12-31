import express from "express";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { CountryCode, Products } from "plaid";
import webpush from "web-push";
import { syncAll, syncItem } from "./sync.js";
import { alertLimit, checkSpendingAlert, sendToPhones, setSetting, vapidKeys, webhookKey } from "./alerts.js";
import { monthSummary, netWorth, cardsOwed, totalSavings, isSavingsAccount, shiftMonth, classifiedMonth, displayName, CATEGORY_LABELS, KIND_LABELS, COUNTED_KINDS } from "./summary.js";

const MONTH = /^\d{4}-\d{2}$/;

export function makeApp({ db, plaid, sealer, appToken, plaidEnv = "sandbox", push = webpush }) {
  const app = express();
  app.use(express.json({ limit: "100kb" }));

  app.get("/health", (_req, res) => res.json({ ok: true }));

  // The web app (add it to your iPhone home screen). Its data calls below need the app password.
  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url))));

  // Public, harmless check that requests reach the API with their path intact (no data, no password needed).
  app.get("/api/ping", (req, res) => res.json({ ok: true, path: req.originalUrl.split("?")[0] }));

  // Test banks linked before switching to real banks keep their fake data; leave them out of the numbers.
  const testItems = async () => {
    if (plaidEnv !== "production") return new Set();
    const items = await db.prepare("SELECT id, access_token FROM items").all();
    return new Set(items.filter((i) => { try { return sealer.open(i.access_token).startsWith("access-sandbox"); } catch { return false; } }).map((i) => i.id));
  };
  const checkAlert = async () => {
    try { return await checkSpendingAlert(db, push, { testItems: await testItems() }); }
    catch (err) { console.error("Spending alert check failed:", err.message); }
  };

  // Plaid calls this (no app password; the secret key in the address instead) when a bank has new
  // transactions, usually one to four times a day. We sync that bank, then check the spending alert.
  const hookKey = webhookKey(appToken);
  app.post("/api/hooks/plaid/:key", async (req, res) => {
    if (req.params.key !== hookKey) return res.status(404).json({ error: "Not found" });
    const { webhook_type: type, item_id: itemId } = req.body ?? {};
    if (type === "TRANSACTIONS" && typeof itemId === "string") {
      const item = await db.prepare("SELECT * FROM items WHERE id = ?").get(itemId).catch(() => null);
      if (item) {
        try { await syncItem({ db, plaid, sealer }, item); } catch (err) { console.error("Webhook sync failed:", err.response?.data?.error_code ?? err.message); }
        await checkAlert();
      }
    }
    res.json({ ok: true });
  });

  // Single-user app: the web app sends APP_TOKEN (the app password) as a bearer token on every request.
  const expected = Buffer.from(appToken);
  app.use("/api", (req, res, next) => {
    const got = Buffer.from((req.get("authorization") ?? "").replace(/^Bearer /, ""));
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) return res.status(401).json({ error: "Wrong or missing app token" });
    next();
  });

  const wrap = (fn) => (req, res) =>
    Promise.resolve(fn(req, res)).catch((err) => {
      const plaidError = err.response?.data;
      console.error(plaidError ?? err);
      res.status(plaidError ? 502 : 500).json({ error: plaidError?.error_message ?? "Something went wrong on the server" });
    });

  // Points every linked bank at the webhook address above, so new transactions arrive without opening the app.
  const webhookUrl = (req) => `https://${req.get("x-forwarded-host") ?? req.get("host")}/api/hooks/plaid/${hookKey}`;
  const ensureWebhooks = async (req) => {
    const url = webhookUrl(req);
    for (const item of await db.prepare("SELECT id, access_token, webhook FROM items").all()) {
      if (item.webhook === url) continue;
      try {
        await plaid.itemWebhookUpdate({ access_token: sealer.open(item.access_token), webhook: url });
        await db.prepare("UPDATE items SET webhook = ? WHERE id = ?").run(url, item.id);
      } catch (err) { console.error("Couldn't set the Plaid webhook:", err.response?.data?.error_code ?? err.message); }
    }
  };

  // With an itemId, opens Plaid's "update mode" so you can sign back in to a bank that needs it.
  // That fixes the existing link instead of making a new one (new links use up the Plaid plan's slots).
  app.post("/api/link-token", wrap(async (req, res) => {
    const itemId = req.body?.itemId;
    const base = { user: { client_user_id: "owner" }, client_name: "Money Book", country_codes: [CountryCode.Us], language: "en" };
    if (itemId != null) {
      const item = await db.prepare("SELECT access_token FROM items WHERE id = ?").get(String(itemId));
      if (!item) return res.status(404).json({ error: "No bank with that id" });
      const { data } = await plaid.linkTokenCreate({ ...base, access_token: sealer.open(item.access_token) });
      return res.json({ linkToken: data.link_token });
    }
    const { data } = await plaid.linkTokenCreate({ ...base, products: [Products.Transactions], transactions: { days_requested: 730 }, webhook: webhookUrl(req) });
    res.json({ linkToken: data.link_token });
  }));

  app.post("/api/exchange", wrap(async (req, res) => {
    const { publicToken, institution } = req.body ?? {};
    if (typeof publicToken !== "string") return res.status(400).json({ error: "publicToken is required" });
    const { data } = await plaid.itemPublicTokenExchange({ public_token: publicToken });
    await db.prepare("INSERT INTO items (id, access_token, institution) VALUES (?, ?, ?)")
      .run(data.item_id, sealer.seal(data.access_token), typeof institution === "string" ? institution.slice(0, 100) : null);
    const item = await db.prepare("SELECT * FROM items WHERE id = ?").get(data.item_id);
    res.json({ itemId: data.item_id, ...(await syncItem({ db, plaid, sealer }, item)) });
  }));

  app.post("/api/sync", wrap(async (req, res) => {
    const results = await syncAll({ db, plaid, sealer });
    await ensureWebhooks(req);
    await checkAlert();
    res.json({ results });
  }));

  // Spending alert: the limit (0 turns it off) and the phones that get it.
  app.get("/api/alerts", wrap(async (_req, res) => {
    const phones = (await db.prepare("SELECT COUNT(*) AS n FROM push_subs").get()).n;
    res.json({ limit: await alertLimit(db), publicKey: (await vapidKeys(db, push)).publicKey, phones: Number(phones) });
  }));
  app.put("/api/alerts", wrap(async (req, res) => {
    const limit = Number(req.body?.limit);
    if (!Number.isFinite(limit) || limit < 0) return res.status(400).json({ error: "limit must be 0 or more" });
    await setSetting(db, "alert_limit", Math.round(limit * 100) / 100);
    await checkAlert();
    res.json({ limit });
  }));
  app.post("/api/alerts/subscribe", wrap(async (req, res) => {
    const sub = req.body?.subscription;
    if (typeof sub?.endpoint !== "string" || !/^https:\/\//.test(sub.endpoint) || typeof sub.keys?.p256dh !== "string" || typeof sub.keys?.auth !== "string")
      return res.status(400).json({ error: "subscription is missing its endpoint or keys" });
    await db.prepare("INSERT INTO push_subs (endpoint, keys) VALUES (?, ?) ON CONFLICT(endpoint) DO UPDATE SET keys = excluded.keys")
      .run(sub.endpoint, JSON.stringify({ p256dh: sub.keys.p256dh, auth: sub.keys.auth }));
    await ensureWebhooks(req);
    const sent = await sendToPhones(db, push, { title: "Money Book", body: `Alerts are on. I'll tell you when you spend over $${await alertLimit(db)} in a month.` });
    await checkAlert();
    res.json({ ok: true, sent });
  }));

  app.get("/api/accounts", wrap(async (_req, res) => {
    const test = await testItems();
    const banks = (await db.prepare("SELECT id, institution, synced_at, sync_error FROM items ORDER BY created_at").all()).map((b) => ({ ...b, test: test.has(b.id) }));
    const accounts = (await db.prepare(`
      SELECT a.id, a.item_id, a.name, a.mask, a.type, a.subtype, a.current, a.available, a.currency, a.is_savings, i.institution
      FROM accounts a JOIN items i ON i.id = a.item_id ORDER BY a.type, a.name`).all())
      .map(({ is_savings, institution, ...a }) => ({ ...a, savings: isSavingsAccount({ ...a, is_savings, institution }) }));
    res.json({ banks, accounts, netWorth: await netWorth(db, { testItems: test }) });
  }));

  // Choose which accounts make up "Total savings". savings: true, false, or null for automatic.
  app.put("/api/accounts/:id", wrap(async (req, res) => {
    const v = req.body?.savings;
    if (![true, false, null].includes(v)) return res.status(400).json({ error: "savings must be true, false or null" });
    const r = await db.prepare("UPDATE accounts SET is_savings = ? WHERE id = ?").run(v === null ? null : v ? 1 : 0, req.params.id);
    if (!r.rowsAffected) return res.status(404).json({ error: "No account with that id" });
    res.json({ id: req.params.id, savings: v });
  }));

  app.delete("/api/banks/:id", wrap(async (req, res) => {
    const item = await db.prepare("SELECT * FROM items WHERE id = ?").get(req.params.id);
    if (!item) return res.status(404).json({ error: "No bank with that id" });
    // A link Plaid no longer recognizes (e.g. a test bank after switching to real banks) is still removed here.
    try { await plaid.itemRemove({ access_token: sealer.open(item.access_token) }); }
    catch (err) { console.error("Plaid itemRemove failed, removing locally anyway:", err.response?.data ?? err.message); }
    // Deleted explicitly: hosted databases don't always honor ON DELETE CASCADE across requests.
    await db.prepare("DELETE FROM transactions WHERE account_id IN (SELECT id FROM accounts WHERE item_id = ?)").run(item.id);
    await db.prepare("DELETE FROM accounts WHERE item_id = ?").run(item.id);
    await db.prepare("DELETE FROM items WHERE id = ?").run(item.id);
    res.json({ removed: item.id });
  }));

  app.get("/api/summary", wrap(async (req, res) => {
    const month = String(req.query.month ?? new Date().toISOString().slice(0, 7));
    if (!MONTH.test(month)) return res.status(400).json({ error: "month must look like 2026-10" });
    const opts = { testItems: await testItems() };
    const trend = await Promise.all([-5, -4, -3, -2, -1, 0].map(async (n) => {
      const s = await monthSummary(db, shiftMonth(month, n), opts);
      return { month: s.month, spent: s.spent, saved: s.saved };
    }));
    res.json({ ...(await monthSummary(db, month, opts)), trend, netWorth: await netWorth(db, opts), cardsOwed: await cardsOwed(db, opts), totalSavings: await totalSavings(db, opts) });
  }));

  app.get("/api/transactions", wrap(async (req, res) => {
    const month = String(req.query.month ?? new Date().toISOString().slice(0, 7));
    if (!MONTH.test(month)) return res.status(400).json({ error: "month must look like 2026-10" });
    const rows = await classifiedMonth(db, month, { testItems: await testItems() });
    res.json({ transactions: rows.map((r) => ({
      id: r.id, date: r.date, name: displayName(r), merchant: null, amount: r.amount, category: r.category, account: r.account,
      pending: !!r.pending, label: CATEGORY_LABELS[r.category] ?? r.category ?? "Other",
      kind: r.kind, counted: COUNTED_KINDS.has(r.kind), why: KIND_LABELS[r.kind], override: r.counted ?? null,
      // The "Spending by category" row this counts under, so tapping a category can list its purchases.
      bucket: ["spending", "refund", "investing"].includes(r.kind) ? (r.kind === "investing" ? "INVESTING" : r.category ?? "OTHER") : null,
      internal: r.internal,
    })) });
  }));

  // Tap a transaction to stop or start counting it. counted: true, false, or null to go back to automatic.
  app.put("/api/transactions/:id", wrap(async (req, res) => {
    const c = req.body?.counted;
    if (![true, false, null].includes(c)) return res.status(400).json({ error: "counted must be true, false or null" });
    const r = await db.prepare("UPDATE transactions SET counted = ? WHERE id = ?").run(c === null ? null : c ? 1 : 0, req.params.id);
    if (!r.rowsAffected) return res.status(404).json({ error: "No transaction with that id" });
    res.json({ id: req.params.id, counted: c });
  }));

  app.get("/api/budgets", wrap(async (_req, res) => {
    res.json({ budgets: await db.prepare("SELECT category, monthly_limit AS monthlyLimit FROM budgets").all(), labels: CATEGORY_LABELS });
  }));

  app.put("/api/budgets/:category", wrap(async (req, res) => {
    const { category } = req.params;
    if (!(category in CATEGORY_LABELS)) return res.status(400).json({ error: "Unknown category" });
    const limit = Number(req.body?.monthlyLimit);
    if (!limit || limit <= 0) await db.prepare("DELETE FROM budgets WHERE category = ?").run(category);
    else await db.prepare("INSERT INTO budgets (category, monthly_limit) VALUES (?, ?) ON CONFLICT(category) DO UPDATE SET monthly_limit = excluded.monthly_limit").run(category, limit);
    res.json({ category, monthlyLimit: limit > 0 ? limit : null });
  }));

  return app;
}
