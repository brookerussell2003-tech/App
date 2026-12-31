// Phone alert when the month's spending passes a limit (Brooke's default: $300 in total).
// Uses standard web push: free, and works for the home-screen app on iPhone (iOS 16.4+).
// The push keys are made once and kept in the database, so there's nothing to set up in Vercel.
import { createHmac } from "node:crypto";
import webpush from "web-push";
import { monthSummary } from "./summary.js";

export const DEFAULT_LIMIT = 300;

export async function getSetting(db, key) {
  return (await db.prepare("SELECT value FROM settings WHERE key = ?").get(key))?.value ?? null;
}
export async function setSetting(db, key, value) {
  await db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
}

export async function alertLimit(db) {
  const v = await getSetting(db, "alert_limit");
  return v == null ? DEFAULT_LIMIT : Number(v);
}

export async function vapidKeys(db, push = webpush) {
  // INSERT OR IGNORE then read back, so two first requests at once still agree on one key pair.
  await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('vapid', ?)").run(JSON.stringify(push.generateVAPIDKeys()));
  return JSON.parse(await getSetting(db, "vapid"));
}

// The secret part of the address Plaid calls when a bank has new transactions. Derived from the app password.
export const webhookKey = (appToken) => createHmac("sha256", appToken).update("plaid-webhook").digest("hex").slice(0, 32);

export async function sendToPhones(db, push, payload) {
  const keys = await vapidKeys(db, push);
  const subs = await db.prepare("SELECT endpoint, keys FROM push_subs").all();
  let sent = 0;
  for (const s of subs) {
    try {
      await push.sendNotification({ endpoint: s.endpoint, keys: JSON.parse(s.keys) }, JSON.stringify(payload), {
        vapidDetails: { subject: "https://app-lazm.vercel.app", publicKey: keys.publicKey, privateKey: keys.privateKey },
        TTL: 24 * 60 * 60, urgency: "high",
      });
      sent++;
    } catch (err) {
      // The phone turned alerts off or the app was removed: forget that subscription.
      if ([404, 410].includes(err.statusCode)) await db.prepare("DELETE FROM push_subs WHERE endpoint = ?").run(s.endpoint);
      else console.error("Push failed:", err.statusCode ?? err.message);
    }
  }
  return sent;
}

const dollars = (n) => "$" + Math.round(n).toLocaleString("en-US");

// Sends one alert per month (per limit) once spending goes over. Safe to call after every sync.
export async function checkSpendingAlert(db, push, opts = {}) {
  const limit = await alertLimit(db);
  if (!(limit > 0)) return { alerted: false };
  const month = opts.month ?? new Date().toISOString().slice(0, 7);
  const { spent } = await monthSummary(db, month, opts);
  const tag = `${month}:${limit}`;
  if (spent <= limit || (await getSetting(db, "alerted")) === tag) return { alerted: false, spent };
  const sent = await sendToPhones(db, push, {
    title: "Money Book",
    body: `You've spent ${dollars(spent)} this month, over your ${dollars(limit)} limit.`,
  });
  // Only mark it done once a phone got it, so turning alerts on later still sends this month's alert.
  if (sent) await setSetting(db, "alerted", tag);
  return { alerted: sent > 0, spent };
}
