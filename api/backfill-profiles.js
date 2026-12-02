import { timingSafeEqual } from 'crypto';
import { rateLimit } from './_lib/guard.js';
import admin from 'firebase-admin';

// ── One-time backfill: patches every EXISTING user doc that predates the
// displayName / dpdpConsented fixes in index.html's signup flow. Safe to
// re-run — anything already correct is skipped, so accidentally calling this
// twice does no harm.
//
// displayName is recovered from Firebase Auth directly (admin.auth().getUser),
// which stores it independently of Firestore and survives regardless of what
// Firestore ever had — so this is a genuine recovery, not a guess.
//
// dpdpConsented/dpdpConsentDate get an honest false/null default for accounts
// that never reached the consent step, rather than leaving the field absent —
// makes every account consistently queryable for DPDP auditing (B2/B3).
//
// PARKED TOOL — not part of the live site. Put this file in api/ only while you are using it, then remove it
// again (a tool that isn't deployed can't be attacked).
//
// How it is protected (no email address anywhere): it needs the same CRON_SECRET you already use for the
// hourly check-in job. Without it the function answers 401 and does nothing. Run it from a terminal:
//   curl -X POST -H "Authorization: Bearer $CRON_SECRET" https://YOUR-DOMAIN/api/backfill-profiles
// (Vercel's CRON_SECRET is write-only in the dashboard — use the same value you gave cron-job.org.)
// It can run at most 6 times an hour (a persistent limit).

let initError = null;
if (!admin.apps.length) {
  try {
    admin.initializeApp({
      credential: admin.credential.cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
      }),
    });
  } catch (e) {
    initError = e;
    console.error('Firebase Admin init failed:', e.message);
  }
}
const db = admin.apps.length ? admin.firestore() : null;

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (initError || !db) return res.status(500).json({ error: 'Server misconfigured (Firebase Admin init failed).' });

  // Secret-protected (constant-time comparison — a plain === leaks how much of a guess was right).
  const secret = process.env.CRON_SECRET || '';
  const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const A = Buffer.from(given), B = Buffer.from(secret);
  const authorised = !!secret && A.length === B.length && timingSafeEqual(A, B);
  if (!authorised) return res.status(401).json({ error: 'Unauthorized' });

  // It scans EVERY user document (a read each) — so cap it: 6 runs an hour.
  const rl = await rateLimit(db, { key: 'backfill:global', limit: 6, windowSec: 3600 });
  if (!rl.ok) return res.status(429).json({ error: 'Too many runs. Try again later.', retryAfterSec: rl.retryAfterSec });

  const results = { scanned: 0, patched: 0, displayNameRecovered: 0, dpdpDefaulted: 0, errors: [] };

  try {
    const usersSnap = await db.collection('users').get();
    results.scanned = usersSnap.size;

    for (const docSnap of usersSnap.docs) {
      const uid = docSnap.id;
      const d = docSnap.data();
      const patch = {};

      if (!d.displayName) {
        try {
          const authUser = await admin.auth().getUser(uid);
          if (authUser.displayName) {
            patch.displayName = authUser.displayName;
            results.displayNameRecovered++;
          }
        } catch (e) {
          // Auth record gone (deleted separately from Firestore doc) — skip, not an error worth failing the batch over.
        }
      }

      if (d.dpdpConsented === undefined) {
        patch.dpdpConsented = false;
        patch.dpdpConsentDate = null;
        results.dpdpDefaulted++;
      }

      if (Object.keys(patch).length > 0) {
        patch.backfilledAt = new Date().toISOString();
        try {
          await docSnap.ref.set(patch, { merge: true });
          results.patched++;
        } catch (e) {
          results.errors.push(`${uid}: ${e.message}`);
        }
      }
    }

    return res.status(200).json({ success: true, ...results });
  } catch (e) {
    console.error('backfill-profiles fatal error:', e);
    return res.status(500).json({ error: 'Internal error', results });
  }
}
