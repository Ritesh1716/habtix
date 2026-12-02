// Mirror test: re-implements firestore.rules in plain JavaScript and runs cases.json against it.
// It needs no Java and no Firebase tools, so it runs anywhere:   node mirror.test.mjs
// IMPORTANT: this checks the LOGIC only. It is a hand-written copy of the rules, so if you change
// firestore.rules you must change this file to match. The real check is the emulator test
// (rules.emulator.test.mjs) or the 7-row Rules Playground table in the runbook.
import fs from 'node:fs';

const PROTECTED = ['plan','planExpiry','planPurchaseDate','aiCredits','aiCreditsBonus','aiCreditsResetMonth',
  'upgradeLog','referralBonusDaysGranted','referredBy','referralRedeemedAt','userNumber','lastPushDate',
  'betaCohort','betaGrantedAt'];
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const get = (o, k, d) => (o && has(o, k) ? o[k] : d);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isInt = v => typeof v === 'number' && Number.isInteger(v);

function withinCap(n, old, cap) { return n <= cap || n <= old; }
function withinFreeLimits(nd, od) {
  return (od != null && get(od, 'plan', 'free') === 'pro') ||
    (withinCap(get(nd, 'habits', []).length, od == null ? 0 : get(od, 'habits', []).length, 5) &&
     withinCap(get(nd, 'goals', []).length, od == null ? 0 : get(od, 'goals', []).length, 3));
}
function affectedKeys(nd, od) {
  const ks = new Set([...Object.keys(nd), ...Object.keys(od)]);
  return [...ks].filter(k => !(has(nd, k) && has(od, k) && eq(nd[k], od[k])));
}
const touchesProtected = (nd, od) => affectedKeys(nd, od).some(k => PROTECTED.includes(k));
const momentumIdKept = (nd, od) => !has(od, 'momentumId') || get(nd, 'momentumId', null) === od.momentumId;
const onlyKeys = (o, ks) => Object.keys(o).every(k => ks.includes(k));

function evaluate(c) {
  const signed = c.as != null;
  const existing = c.existing === undefined ? null : c.existing;
  let result = null;
  if (c.op === 'create') result = { ...(c.data || {}) };
  if (c.op === 'update') {
    result = { ...(existing || {}), ...(c.data || {}) };
    for (const k of c.remove || []) delete result[k];
  }
  const col = c.col || 'users';
  const id = c.id || c.uid;

  if (col === 'users') {
    if (c.op === 'get' || c.op === 'list') return c.op === 'get' && signed && c.as === c.uid;
    if (c.op === 'delete') return false;
    const own = signed && c.as === c.uid;
    if (c.op === 'create') {
      const r = result;
      return own && get(r, 'plan', 'free') === 'free' && get(r, 'planExpiry', null) === null &&
        get(r, 'referralBonusDaysGranted', 0) === 0 && get(r, 'referredBy', null) === null &&
        (has(r, 'userNumber') ? isInt(r.userNumber) : true) &&
        !['planPurchaseDate','upgradeLog','aiCredits','aiCreditsBonus','aiCreditsResetMonth','lastPushDate',
          'referralRedeemedAt','betaCohort','betaGrantedAt'].some(k => has(r, k)) &&
        withinFreeLimits(r, null);
    }
    if (c.op === 'update') {
      return own && !touchesProtected(result, existing) && momentumIdKept(result, existing) &&
        withinFreeLimits(result, existing);
    }
  }
  if (/^users\/[^/]+\/goalHistory$/.test(col)) {
    const owner = col.split('/')[1];
    return signed && c.as === owner;
  }
  if (col === 'meta' && id === 'userCount') {
    if (c.op === 'get') return signed;
    if (c.op === 'create') return signed && onlyKeys(result, ['count']) && result.count === 1;
    if (c.op === 'update') return signed && onlyKeys(result, ['count']) && result.count === get(existing, 'count', 0) + 1;
    return false;
  }
  if (col === 'momentumIdIndex') {
    if (c.op === 'create') {
      const ud = c.userDoc; // undefined / null = user document does not exist (get() errors → deny)
      return signed && onlyKeys(result, ['uid']) && result.uid === c.as &&
        ud != null && get(ud, 'momentumId', null) === id;
    }
    return false;
  }
  return false; // everything else: deny by default
}

const { cases } = JSON.parse(fs.readFileSync(new URL('./cases.json', import.meta.url)));
let bad = 0;
for (const c of cases) {
  const got = evaluate(c) ? 'allow' : 'deny';
  if (got !== c.expect) { bad++; console.log(`FAIL  [expected ${c.expect}, got ${got}]  ${c.name}`); }
}
console.log(`${cases.length - bad}/${cases.length} cases passed` + (bad ? `  — ${bad} FAILED` : ''));
process.exit(bad ? 1 : 0);
