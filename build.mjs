#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════════════════════════════
// Habtix production build.   npm run build   →   dist/   (what Vercel serves)
//
// WHY THIS EXISTS (plain English)
//  Until now the browser did the heavy lifting: it downloaded a 700 KB block of JSX plus a 3 MB translator
//  (Babel) from a third party, converted the code on every visit, and ran it with eval-style execution. That is
//  slow, needs a third-party server to be up, and forces the page to allow "unsafe-eval" — which is exactly what a
//  Content-Security-Policy is supposed to forbid, so no strict CSP was possible.
//  This script does that work ONCE, at deploy time:
//    1. compiles the JSX to plain JavaScript         (no Babel in the browser, no eval)
//    2. self-hosts React + ReactDOM                  (no unpkg.com dependency)
//    3. bundles the Firebase SDK into one file       (no gstatic.com dependency; also works offline from the first load)
//    4. moves every inline <script> into a file      (so the CSP can say "no inline scripts")
//    5. gives every file a content hash in its name  (long caching, never stale)
//    6. wires the service worker to all of the above
//  and then CHECKS ITS OWN OUTPUT — if anything looks wrong it exits with an error, so Vercel keeps the previous
//  working deployment instead of publishing a broken one.
//  `index.html` stays the file you edit and can still be opened directly (it uses the CDN + in-browser Babel when
//  not built), so local development does not change.
// ════════════════════════════════════════════════════════════════════════════════════════════
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import vm from 'vm';
import { createRequire } from 'module';
import { build as esbuild, transform as esTransform } from 'esbuild';
const require = createRequire(import.meta.url);

const ROOT = process.cwd();
const OUT = path.join(ROOT, 'dist');
const ASSETS = path.join(OUT, 'assets');
const fail = (m) => { console.error('\n✖ BUILD FAILED: ' + m + '\n'); process.exit(1); };
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const short = (buf) => sha(buf).slice(0, 8);
const log = (...a) => console.log('  ', ...a);

// ── 0. clean + copy the static files untouched ──────────────────────────────────────────────
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(ASSETS, { recursive: true });
const SKIP = new Set(['node_modules', '.git', '.github', '.vercel', 'dist', 'api', '_lib', 'rules_tests', 'build.mjs',
  'package.json', 'package-lock.json', 'vercel.json', 'firestore.rules', 'firestore.rules.previous',
  'firestore.rules.create-hardening.txt', 'index.html', 'sw.js']);
let copied = 0;
for (const name of fs.readdirSync(ROOT)) {
  if (SKIP.has(name)) continue;
  if (name.startsWith('.') && name !== '.well-known') continue;
  if (/\.md$/i.test(name)) continue;                       // documentation stays out of the public site
  fs.cpSync(path.join(ROOT, name), path.join(OUT, name), { recursive: true });
  copied++;
}
log(`copied ${copied} static files/folders untouched`);

// ── 1. read index.html and find every <script> ──────────────────────────────────────────────
let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
const blocks = [];
for (let m; (m = SCRIPT_RE.exec(html));) blocks.push({ whole: m[0], attrs: m[1], body: m[2], index: m.index });

const emitted = [];                                         // every file written to dist/assets
function emit(base, ext, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const file = `${base}.${short(buf)}.${ext}`;
  fs.writeFileSync(path.join(ASSETS, file), buf);
  emitted.push('/assets/' + file);
  return '/assets/' + file;
}

// ── 2. vendor: React + ReactDOM from node_modules (exact versions pinned in package.json) ─────
// (react's "exports" map does not expose umd/, so read the files from the package folder directly)
const pkgDir = (n) => path.dirname(require.resolve(n + '/package.json'));
const reactJs = fs.readFileSync(path.join(pkgDir('react'), 'umd', 'react.production.min.js'));
const reactDomJs = fs.readFileSync(path.join(pkgDir('react-dom'), 'umd', 'react-dom.production.min.js'));
const reactUrl = emit('react', 'js', reactJs);
const reactDomUrl = emit('react-dom', 'js', reactDomJs);
log(`React ${require('react/package.json').version} + ReactDOM self-hosted`);

// ── 3. classify and transform each script block ─────────────────────────────────────────────
let appUrl = null, fbUrl = null, bootN = 0, removedCdn = 0, replacedFirst = false;
for (const b of blocks) {
  const a = b.attrs;
  let replacement = null;
  if (/src=["']https:\/\/unpkg\.com\/react@/.test(a)) {
    replacement = replacedFirst ? '' : `<script defer src="${reactUrl}"></script>\n<script defer src="${reactDomUrl}"></script>`;
    replacedFirst = true; removedCdn++;
  } else if (/src=["']https:\/\/unpkg\.com\/react-dom@/.test(a)) {
    replacement = ''; removedCdn++;
  } else if (/src=["']https:\/\/unpkg\.com\/@babel\/standalone/.test(a)) {
    replacement = ''; removedCdn++;                                     // no translator in the browser any more
  } else if (/\bsrc=/.test(a)) {
    continue;                                                            // any other external script: leave as is
  } else if (/type=["']module["']/.test(a)) {
    // ── Firebase: bundle the SDK ────────────────────────────────────────────────────────────
    const code = b.body.replace(/https:\/\/www\.gstatic\.com\/firebasejs\/[\d.]+\/firebase-([a-z-]+)\.js/g, 'firebase/$1');
    if (/gstatic\.com\/firebasejs/.test(code)) fail('Firebase import rewrite left a CDN URL behind');
    const res = await esbuild({
      stdin: { contents: code, resolveDir: ROOT, loader: 'js', sourcefile: 'firebase-init.js' },
      bundle: true, format: 'esm', platform: 'browser', target: 'es2020', minify: true, write: false, legalComments: 'none', logLevel: 'silent',
    }).catch(e => fail('Firebase bundle failed: ' + e.message));
    fbUrl = emit('firebase', 'js', res.outputFiles[0].contents);
    replacement = `<script type="module" src="${fbUrl}"></script>`;
    log(`Firebase SDK bundled → ${fbUrl} (${(res.outputFiles[0].contents.length / 1024).toFixed(0)} KB)`);
  } else if (/id=["']app-src["']/.test(a)) {
    // ── the app: JSX → JavaScript, once ─────────────────────────────────────────────────────
    const babel = require('@babel/core');
    let compiled;
    try { compiled = babel.transformSync(b.body, { presets: [['@babel/preset-react', { runtime: 'classic' }]], compact: false, comments: false, configFile: false, babelrc: false }).code; }
    catch (e) { fail('JSX compile failed: ' + e.message); }
    const min = await esTransform(compiled, { minifyWhitespace: true, minifySyntax: true, minifyIdentifiers: false, target: 'es2019', legalComments: 'none' })
      .catch(e => fail('minify failed: ' + e.message));
    try { new vm.Script(min.code); } catch (e) { fail('compiled app is not valid JavaScript: ' + e.message); }
    appUrl = emit('app', 'js', min.code);
    replacement = `<script defer src="${appUrl}"></script>`;
    log(`app compiled → ${appUrl} (${(b.body.length / 1024).toFixed(0)} KB JSX → ${(min.code.length / 1024).toFixed(0)} KB JS)`);
  } else if (/Babel\.transform/.test(b.body)) {
    replacement = '';                                                    // the in-browser translator bootstrap
  } else {
    // ── any other inline classic script: same code, moved into a file, in the SAME place in the page ──
    bootN++;
    try { new vm.Script(b.body); } catch (e) { fail(`inline script #${bootN} is not valid JavaScript: ${e.message}`); }
    const url = emit(`boot-${bootN}`, 'js', b.body);
    replacement = `<script src="${url}"></script>`;
  }
  if (replacement !== null) html = html.replace(b.whole, () => replacement);
}
if (!appUrl) fail('did not find the <script id="app-src"> block');
if (!fbUrl) fail('did not find the Firebase <script type="module"> block');
if (removedCdn < 3) fail('expected to remove React, ReactDOM and Babel CDN tags, removed ' + removedCdn);
html = html.replace(/<link rel="preconnect" href="https:\/\/unpkg\.com"\s*\/?>\s*/g, '');
log(`${bootN} inline scripts moved into files; ${removedCdn} CDN script tags removed`);

// ── 4. service worker: hashed asset list + automatic cache version ─────────────────────────
let sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const buildHash = short(Buffer.concat(emitted.map(u => fs.readFileSync(path.join(OUT, u)))) );
const assetList = emitted.map(u => `'${u}'`).join(', ');
if (!sw.includes('/*__BUILD_ASSETS__*/')) fail('sw.js is missing the /*__BUILD_ASSETS__*/ placeholder');
sw = sw.replace('/*__BUILD_ASSETS__*/', assetList);
sw = sw.replace(/const CACHE_NAME = '([^']+)';/, (m, v) => `const CACHE_NAME = '${v}-${buildHash}';`);
sw = sw.replace(/const FIREBASE_MODULES = \[[\s\S]*?\];/, 'const FIREBASE_MODULES = [];');   // bundled now — nothing to fetch from gstatic
sw = sw.replace(/const CDN_URLS = \[[\s\S]*?\];/, 'const CDN_URLS = [];');                    // React/Babel are self-hosted now
try { new vm.Script(sw); } catch (e) { fail('rewritten sw.js is not valid JavaScript: ' + e.message); }
fs.writeFileSync(path.join(OUT, 'sw.js'), sw);

// ── 5. write index.html ──────────────────────────────────────────────────────────────────
fs.writeFileSync(path.join(OUT, 'index.html'), html);

// ── 6. CHECK THE OUTPUT (a failure here stops the deploy) ────────────────────────────────
const outHtml = fs.readFileSync(path.join(OUT, 'index.html'), 'utf8');
const problems = [];
if (/<script\b(?![^>]*\bsrc=)[^>]*>/i.test(outHtml)) problems.push('an inline <script> is still in dist/index.html');
if (/unpkg\.com|babel|gstatic\.com\/firebasejs|cdn\.jsdelivr/i.test(outHtml)) problems.push('a CDN/Babel reference is still in dist/index.html');
if (/id=["']app-src["']/.test(outHtml)) problems.push('the JSX source block is still in dist/index.html');
for (const u of emitted) if (!outHtml.includes(u) && !u.includes('react')) problems.push('asset not referenced by index.html: ' + u);
const order = [reactUrl, reactDomUrl, fbUrl, appUrl].map(u => outHtml.indexOf(u));
if (order.some(i => i < 0) || !(order[0] < order[1] && order[1] < order[2] && order[2] < order[3])) problems.push('script order must be React → ReactDOM → Firebase → app (the app needs the others to exist first)');
if (!/<script defer src="\/assets\/app\./.test(outHtml)) problems.push('the app script must be deferred');
const appSrc = fs.readFileSync(path.join(OUT, appUrl), 'utf8');
if (/\beval\s*\(|new Function\s*\(/.test(appSrc)) problems.push('the compiled app contains eval/new Function — a strict CSP would block it');
if (!/ReactDOM\.createRoot/.test(appSrc)) problems.push('compiled app does not start React');
const swOut = fs.readFileSync(path.join(OUT, 'sw.js'), 'utf8');
for (const u of emitted) if (!swOut.includes(u)) problems.push('service worker does not precache ' + u);
if (problems.length) fail(problems.join('\n   • '));

// ── 7. LEAK GUARD: the admin address must never be in the public site ────────────────────────
// The addresses in the ADMIN_EMAILS environment variable (Vercel exposes project variables to the build) are
// searched for, case-insensitively, in EVERY file that would be published. Finding one fails the build, so a copy-paste
// slip can never put the admin's address back on the internet. If the variable is not set (e.g. a local build) the
// check is skipped and says so.
const adminList = (process.env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
if (adminList.length) {
  const leaks = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      const f = path.join(dir, name);
      if (fs.statSync(f).isDirectory()) { walk(f); continue; }
      if (/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|mp3|mp4|pdf)$/i.test(name)) continue;
      const text = fs.readFileSync(f, 'utf8').toLowerCase();
      for (const a of adminList) if (text.includes(a)) leaks.push(`${path.relative(OUT, f)} contains an admin address`);
    }
  })(OUT);
  if (leaks.length) fail('an ADMIN_EMAILS address would be PUBLIC:\n   • ' + leaks.join('\n   • '));
  log(`leak guard: ${adminList.length} admin address(es) checked — none appear in the published site`);
} else {
  log('leak guard skipped (ADMIN_EMAILS is not set in this environment)');
}

fs.writeFileSync(path.join(OUT, 'build-info.json'), JSON.stringify({ build: buildHash, files: emitted }, null, 1));
console.log(`\n✔ build ${buildHash} OK — ${emitted.length} hashed files in dist/assets, strict-CSP ready (no inline scripts, no eval, no CDN code)\n`);
