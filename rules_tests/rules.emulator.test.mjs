// Real check: runs cases.json against ../firestore.rules inside the Firebase emulator.
// Needs Java + `npm install` in this folder, then:  npm test
import fs from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { doc, getDoc, getDocs, collection, setDoc, deleteDoc, deleteField } from 'firebase/firestore';

const rules = fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
const { cases } = JSON.parse(fs.readFileSync(new URL('./cases.json', import.meta.url)));
const env = await initializeTestEnvironment({ projectId: 'demo-habtix', firestore: { rules, host: '127.0.0.1', port: 8080 } });

let bad = 0;
for (const c of cases) {
  await env.clearFirestore();
  const col = c.col || 'users';
  const id = c.id || c.uid;
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    if (c.existing != null) await setDoc(doc(db, col, id), c.existing);
    if (c.userDoc != null) await setDoc(doc(db, 'users', c.as), c.userDoc);
  });
  const db = (c.as ? env.authenticatedContext(c.as) : env.unauthenticatedContext()).firestore();
  const ref = doc(db, col, id);
  let run;
  if (c.op === 'get') run = () => getDoc(ref);
  else if (c.op === 'list') run = () => getDocs(collection(db, col));
  else if (c.op === 'delete') run = () => deleteDoc(ref);
  else if (c.op === 'create') run = () => setDoc(ref, c.data || {});
  else {
    const patch = { ...(c.data || {}) };
    for (const k of c.remove || []) patch[k] = deleteField();
    run = () => setDoc(ref, patch, { merge: true });
  }
  try { await (c.expect === 'allow' ? assertSucceeds(run()) : assertFails(run())); }
  catch (e) { bad++; console.log(`FAIL  [expected ${c.expect}]  ${c.name}`); }
}
await env.cleanup();
console.log(`${cases.length - bad}/${cases.length} cases passed`);
process.exit(bad ? 1 : 0);
