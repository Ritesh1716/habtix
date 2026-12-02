// Shared protections for the /api functions. Lives in api/_lib/ — the underscore keeps Vercel from exposing it as an endpoint.
//
// WHY THIS FILE EXISTS (plain English)
//  1. App Check      — proves a request comes from the real Habtix app, not a copy/script that only borrowed our public key.
//  2. Recent sign-in — deleting an account needs a login from the last few minutes, so an old/stolen session can't do it.
//  3. Rate limits    — "no more than N tries per hour" that survives server restarts (the old per-instance counter reset to
//                      zero whenever Vercel started a new copy of the function, so it protected almost nothing).
//  4. Entitlement    — ONE trustworthy answer to "is this person Pro?", decided on the server, for any feature that costs real money.
import { createHash } from 'crypto';

// ── Admin list: lives ONLY in the ADMIN_EMAILS environment variable (Vercel → Settings → Environment Variables,
// comma separated, mark it Sensitive). No address is written anywhere in the code, so nothing in the repo or the
// public site can reveal it. If the variable is empty there is simply no admin shortcut: the owner's account is
// then treated like any other, i.e. by the `plan` field in its Firestore document (set to "pro" in the Console).
export const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

// ── 1. App Check ─────────────────────────────────────────────────────────────────────────
// APPCHECK_MODE = off (default: nothing changes) | monitor (check + log, never block) | enforce (block bad requests).
// Roll out in that order — see app_check_setup.md.
export function appCheckMode() {
  const m = String(process.env.APPCHECK_MODE || 'off').toLowerCase();
  return ['off', 'monitor', 'enforce'].includes(m) ? m : 'off';
}
export async function checkAppCheck(admin, req, label) {
  const mode = appCheckMode();
  if (mode === 'off') return { ok: true, mode };
  const token = (req.headers && (req.headers['x-firebase-appcheck'] || req.headers['X-Firebase-AppCheck'])) || '';
  let verified = false;
  if (token) { try { await admin.appCheck().verifyToken(token); verified = true; } catch (e) { /* invalid/expired */ } }
  if (verified) return { ok: true, mode, verified: true };
  if (mode === 'monitor') {
    console.warn(`[app-check] ${label}: missing or invalid token — allowed because APPCHECK_MODE=monitor`);
    return { ok: true, mode, verified: false };
  }
  return { ok: false, mode, status: 401, error: 'App Check verification failed' };
}

// ── 2. Recent sign-in ────────────────────────────────────────────────────────────────────
// A Firebase ID token's `auth_time` is when the person ACTUALLY signed in (it does not move when the token refreshes),
// so a session that has been open for days has an old auth_time.
export function requireRecentAuth(decoded, maxAgeSec = 300, nowSec = Math.floor(Date.now() / 1000)) {
  const t = decoded && decoded.auth_time;
  if (typeof t !== 'number') return { ok: false, age: null };
  const age = nowSec - t;
  return { ok: age <= maxAgeSec && age >= -60, age };      // -60: tolerate small clock differences
}

// ── 3. Persistent rate limit (fixed window, stored in Firestore: rateLimits/{hash}) ───────
// One tiny document per (action, person). Costs 1 read + 1 write per call — so use it on RARE, SENSITIVE actions
// (delete account, redeem code, admin tools), never on something called on every app open.
// failOpen=true: if Firestore itself is unavailable the request is allowed (a broken limiter must not lock real people out).
export async function rateLimit(db, { key, limit, windowSec, failOpen = true, nowMs = Date.now() }) {
  const id = createHash('sha256').update(String(key)).digest('hex').slice(0, 40);   // the raw key (uid / IP) is never stored
  const ref = db.collection('rateLimits').doc(id);
  try {
    return await db.runTransaction(async t => {
      const snap = await t.get(ref);
      let d = snap.exists ? snap.data() : null;
      if (!d || nowMs >= d.resetAt) d = { count: 0, resetAt: nowMs + windowSec * 1000 };
      if (d.count >= limit) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((d.resetAt - nowMs) / 1000)) };
      d.count += 1;
      // expiresAt lets you add a Firestore TTL policy on this field so finished windows clean themselves up (optional).
      t.set(ref, { count: d.count, resetAt: d.resetAt, expiresAt: new Date(d.resetAt + 3600 * 1000) });
      return { ok: true, remaining: limit - d.count };
    });
  } catch (e) {
    console.warn('[rate-limit] store unavailable:', e && e.message);
    return failOpen ? { ok: true, degraded: true } : { ok: false, degraded: true, retryAfterSec: 60 };
  }
}

// ── 4. Entitlement: who is Pro, decided on the server ────────────────────────────────────
// Use this for ANY feature that costs money to run (AI, server storage, bulk exports of server data). Client-side
// locks (hiding a button) are only a nudge: the page can be edited. A server function that calls requirePro() cannot.
export function entitlementFromDoc(email, verified, docData, nowMs = Date.now()) {
  const isAdmin = !!email && verified === true && ADMIN_EMAILS.includes(String(email).toLowerCase());
  if (isAdmin) return { tier: 'pro', isAdmin: true, reason: 'admin' };
  const plan = docData && docData.plan;
  const exp = docData && docData.planExpiry;
  if (plan === 'pro') {
    if (!exp) return { tier: 'pro', isAdmin: false, reason: 'pro' };
    const t = Date.parse(exp);
    if (isNaN(t) || t > nowMs) return { tier: 'pro', isAdmin: false, reason: 'pro' };
    return { tier: 'free', isAdmin: false, reason: 'expired' };
  }
  return { tier: 'free', isAdmin: false, reason: 'free' };
}
export async function requirePro(db, decoded) {
  const snap = await db.collection('users').doc(decoded.uid).get();
  const ent = entitlementFromDoc(decoded.email, decoded.email_verified, snap.exists ? snap.data() : null);
  return ent.tier === 'pro' ? { ok: true, ...ent } : { ok: false, status: 402, error: 'This feature needs Habtix Pro.', ...ent };
}
