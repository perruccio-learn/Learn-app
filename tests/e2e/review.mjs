// Flashcard review tests against a mock GitHub API, with the real card files.
import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import { APP, ORIGIN, CONTENT_DIR, FIXTURES, SHOTS, devices, launch } from '../lib/env.mjs';

const LEARN = path.join(CONTENT_DIR, 'math');
const gitSha = (b) => crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest('hex');
const repo = new Map();
const put = (p, b) => repo.set(p, { buf: Buffer.from(b), sha: gitSha(Buffer.from(b)) });
// Start from a fresh path (every session to do), so the suite also runs on a course in progress.
const untick = (text) => text.replace(/^\| \[[xX]\] \|/gm, '| [ ] |');
put('math/PROGRESS.md', untick(fs.readFileSync(`${LEARN}/PROGRESS.md`, 'utf8')));
// Only session card files: the always-on files below are synthetic, so the counts are known.
for (const f of fs.readdirSync(`${LEARN}/flashcards`).filter((f) => /^[A-Z]\d+\.tsv$/.test(f))) put(`math/flashcards/${f}`, fs.readFileSync(`${LEARN}/flashcards/${f}`));
put('math/books/README.md', 'x');
const cardLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#')).length;
const S001_CARDS = cardLines(`${LEARN}/flashcards/S001.tsv`);
const CARD_FILES = fs.readdirSync(`${LEARN}/flashcards`).filter((f) => /^S\d+\.tsv$/.test(f)).map((f) => [f, fs.readFileSync(`${LEARN}/flashcards/${f}`, 'utf8')]);
// Always-on files: highlights (HL-, hostile content) and the legacy EVID- name.
put(
  'math/flashcards/HL-test.tsv',
  '#separator:tab\n#deck:Math::LinAlg\n<img src=x onerror="window.__pwned=1">\\(x\\)\t<script>window.__pwned=1</script> \\(\\href{javascript:window.__pwned=1}{click}\\) <b>ok</b>\thl:test\n',
);
put('math/flashcards/EVID-legacy.tsv', '#separator:tab\n#deck:Math::Prob\nLegacy highlight card?\tStill active\tevid:legacy\n');
const ALWAYS_ON = 2;
const puts = [];
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept', 'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS' };
async function handle(route) {
  const req = route.request();
  const p = decodeURIComponent(new URL(req.url()).pathname);
  const json = (s, b) => route.fulfill({ status: s, headers: { ...CORS, 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  if (p === '/repos/Perruccio/Learn') return json(200, {});
  if (p.endsWith('/git/trees/main')) return json(200, { tree: [...repo].map(([k, v]) => ({ path: k, type: 'blob', sha: v.sha, size: v.buf.length })) });
  const f = p.split('/contents/')[1];
  if (!f) return json(404, {});
  if (req.method() === 'GET') return repo.has(f) ? json(200, { sha: repo.get(f).sha, size: repo.get(f).buf.length, content: repo.get(f).buf.toString('base64') }) : json(404, {});
  const body = JSON.parse(req.postData());
  if (repo.has(f) && body.sha !== repo.get(f).sha) return json(409, { message: 'conflict' });
  put(f, Buffer.from(body.content, 'base64'));
  puts.push(`${f} :: ${body.message}`);
  return json(200, { content: { sha: repo.get(f).sha } });
}

const results = [];
const check = (n, c, x = '') => {
  results.push(!!c);
  console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? `  (${x})` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const counter = async (page) => {
  const t = await page.textContent('#review-count');
  const m = t.match(/^Round (\d+) · (\d+) left$/);
  return { text: t, round: m ? Number(m[1]) : NaN, left: m ? Number(m[2]) : NaN };
};
const browser = await launch();

async function device(opts) {
  const ctx = await browser.newContext(opts);
  await ctx.route('https://api.github.com/**', handle);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => (m.type() === 'error' || /Content Security Policy/.test(m.text())) && !m.text().startsWith('Failed to load resource') && errors.push(m.text()));
  page.on('dialog', (d) => d.dismiss());
  await page.goto(APP);
  await page.fill('#setup-form [name=token]', 't');
  await page.click('#setup-submit');
  await page.waitForSelector('#view-library:not([hidden])');
  return { ctx, page, errors };
}

const A = await device({ viewport: { width: 1200, height: 850 } });
await A.page.waitForSelector('#next-session:not([hidden])');
check('next session panel shows S001', (await A.page.textContent('#next-title')).startsWith('S001'), await A.page.textContent('#next-title'));
check('session cards locked before the session is done (only the always-on HL- and EVID- cards)', (await A.page.textContent('#rv-new')) === String(ALWAYS_ON), await A.page.textContent('#rv-new'));
await A.page.screenshot({ path: `${SHOTS}/r1-library.png` });

// Session pages need the markdown files in the mock repo
put('math/sessions/S001.md', fs.readFileSync(`${LEARN}/sessions/S001.md`));
await A.page.evaluate(() => (location.hash = '#doc=math/sessions/S001.md'));
await A.page.waitForSelector('.session-end .btn-primary', { timeout: 15000 });
await A.page.click('.session-end .btn-primary');
await A.page.waitForSelector('.session-end .btn >> text=✓ Done');
await A.page.evaluate(() => (location.hash = ''));
await A.page.waitForFunction(() => document.querySelector('#next-title').textContent.startsWith('S002'), null, { timeout: 15000 });
check('PROGRESS.md ticked on GitHub', /\| \[x\] \| \[S001\]/.test(repo.get('math/PROGRESS.md').buf.toString()));
const fresh = Number(await A.page.textContent('#rv-new'));
check(`S001 cards unlocked (${S001_CARDS}) + always-on HL-/EVID- files (${ALWAYS_ON})`, fresh === S001_CARDS + ALWAYS_ON, String(fresh));
await A.page.screenshot({ path: `${SHOTS}/r2-library-unlocked.png` });

// Review
await A.page.click('#rv-start');
await A.page.waitForSelector('#review-stage:not([hidden])');
const firstFront = await A.page.textContent('#review-front');
check('a card is shown', firstFront.length > 3, firstFront.slice(0, 60));
await A.page.keyboard.press('Space');
await A.page.waitForSelector('#review-ratings:not([hidden])');
check('four rating buttons', (await A.page.$$('#review-ratings .rate')).length === 4);
check('no "done today" counter, the rotation round instead', (await counter(A.page)).text === `Round 1 · ${fresh} left`, (await counter(A.page)).text);
await A.page.screenshot({ path: `${SHOTS}/r3-review.png` });
await A.page.keyboard.press('1');
check('an answer moves the card on in the round', (await counter(A.page)).left === fresh - 1, (await counter(A.page)).text);
await A.page.click('#review-undo');
await sleep(100);
check('undo brings back the same card', (await A.page.textContent('#review-front')) === firstFront);
check('undo restores the round count', (await counter(A.page)).text === `Round 1 · ${fresh} left`, (await counter(A.page)).text);
// Leaving and reopening the review continues the rotation: cards just rated are not shown again first
const rated = [];
for (let k = 0; k < 3; k++) {
  rated.push(await A.page.textContent('#review-front'));
  await A.page.click('#review-show'); // not Space: the focused undo button would also be clicked
  await A.page.waitForSelector('#review-ratings:not([hidden])');
  await A.page.keyboard.press('3');
  await sleep(50);
}
// Every answer is pushed at once (another device, or a reopened page, never sees it undone)
await A.page.waitForFunction(() => document.querySelector('[data-sync-pill]').dataset.state === 'synced', null, { timeout: 15000 });
const early = JSON.parse(repo.get('math/flashcards/progress.json')?.buf.toString() || '{"cards":[]}');
check('answers pushed right away, without leaving the review', early.cards.length >= 3, String(early.cards.length));
await A.page.keyboard.press('Escape');
await A.page.waitForSelector('#rv-start');
await A.page.click('#rv-start');
await A.page.waitForSelector('#review-stage:not([hidden])');
const resumedFront = await A.page.textContent('#review-front');
check('reopened review continues with cards not yet done', !rated.includes(resumedFront), resumedFront.slice(0, 60));
check('reopened review continues the round', (await counter(A.page)).text === `Round 1 · ${fresh - 3} left`, (await counter(A.page)).text);
// Trash: the card leaves the review at once, comes back with Undo, and stays out after reopening
const trashedFront = await A.page.textContent('#review-front');
const leftBefore = (await counter(A.page)).left;
await A.page.click('#review-trash');
await sleep(100);
check('trashed card leaves the review', (await A.page.textContent('#review-front')) !== trashedFront && (await counter(A.page)).left === leftBefore - 1, (await counter(A.page)).text);
await A.page.click('.toast-action');
await sleep(100);
check('undo from the toast brings the trashed card back', (await A.page.textContent('#review-front')) === trashedFront && (await counter(A.page)).left === leftBefore);
await A.page.keyboard.press('Delete');
await sleep(100);
await A.page.keyboard.press('Escape');
await A.page.waitForSelector('#rv-trash:not([hidden])');
check('library shows the trash with one card', (await A.page.textContent('#rv-trash')).includes('Trash (1)'), await A.page.textContent('#rv-trash'));
await A.page.click('#rv-start');
await A.page.waitForSelector('#review-stage:not([hidden])');
check('trashed card not in a reopened review', (await counter(A.page)).left === leftBefore - 1, (await counter(A.page)).text);
await A.page.keyboard.press('Escape');
await A.page.waitForSelector('#rv-trash:not([hidden])');
await A.page.waitForFunction(() => document.querySelector('[data-sync-pill]').dataset.state === 'synced', null, { timeout: 15000 });
const withTrash = JSON.parse(repo.get('math/flashcards/progress.json').buf.toString());
check('trash pushed to progress.json', withTrash.trash?.filter((t) => t.trashed).length === 1, JSON.stringify(withTrash.trash));
await A.page.click('#rv-trash');
await A.page.waitForSelector('#trash-dialog[open] .trash-item');
check('trash dialog lists the card', (await A.page.$$('.trash-item')).length === 1 && (await A.page.textContent('.trash-front')).length > 3);
await A.page.screenshot({ path: `${SHOTS}/r3b-trash.png` });
await A.page.click('.trash-item .btn');
await A.page.waitForSelector('#trash-empty:not([hidden])');
await A.page.click('#trash-close');
await A.page.waitForSelector('#rv-trash', { state: 'hidden' });
check('restored card leaves the trash', await A.page.$eval('#rv-trash', (e) => e.hidden));
await A.page.click('#rv-start');
await A.page.waitForSelector('#review-stage:not([hidden])');
check('restored card is back in the review', (await counter(A.page)).left === leftBefore, (await counter(A.page)).text);
// Hostile trash entries in progress.json are dropped
const hostile = await A.page.evaluate(async () => {
  const { progressCodec } = await import('./js/cards.js');
  const doc = progressCodec.revive({ cards: [], trash: [{ id: '<img src=x onerror=alert(1)>', trashed: true, updatedAt: 1 }, { id: 'cabc', trashed: 'yes', updatedAt: 1 }, { id: 'cabc', trashed: true, updatedAt: 1, extra: '<script>' }, null, 7] }, 'x/flashcards');
  return JSON.stringify(doc.trash);
});
check('untrusted trash entries sanitized', hostile === '{"cabc":{"id":"cabc","trashed":true,"updatedAt":1}}', hostile);

// Rotation: finish round 1 (mixed answers), then a full round 2 shows every card exactly once,
// never the same card twice in a row, and the review never ends.
const answer = async (key) => {
  const front = await A.page.textContent('#review-front');
  await A.page.click('#review-show');
  await A.page.waitForSelector('#review-ratings:not([hidden])');
  await A.page.keyboard.press(key);
  await sleep(30);
  return front;
};
let guard = 0;
while ((await counter(A.page)).round === 1 && guard++ < 200) await answer(String(1 + (guard % 4)));
check('round 1 ends after every card was seen once', (await counter(A.page)).text === `Round 2 · ${fresh} left`, `${(await counter(A.page)).text} after ${guard} more answers`);
const round2 = [];
for (let k = 0; k < fresh; k++) round2.push(await answer(k % 2 ? '1' : '4'));
check('round 2 shows each card once, whatever the rating', (await counter(A.page)).text === `Round 3 · ${fresh} left` && new Set(round2).size === fresh, (await counter(A.page)).text);
check('no card twice in a row', round2.every((f, i) => i === 0 || f !== round2[i - 1]));
check('review never ends', !(await A.page.$eval('#review-stage', (e) => e.hidden)));
await A.page.waitForFunction(() => document.querySelector('[data-sync-pill]').dataset.state === 'synced', null, { timeout: 15000 });
const reps = JSON.parse(repo.get('math/flashcards/progress.json').buf.toString()).cards.map((c) => c.reps);
check('every card seen exactly twice (synced)', reps.length === fresh && reps.every((r) => r === 2), reps.join(','));
// Least-seen first: a card seen fewer times comes next, after reopening too (no reset)
await A.page.keyboard.press('Escape');
await A.page.waitForSelector('#rv-start');
const lagger = await A.page.evaluate(() => {
  const k = Object.keys(localStorage).find((k) => k.startsWith('learnreader:cards:'));
  const v = JSON.parse(localStorage.getItem(k));
  v.doc.cards[0].reps = 1;
  v.doc.cards[0].updatedAt = Date.now();
  localStorage.setItem(k, JSON.stringify(v));
  return v.doc.cards[0].id;
});
await A.page.click('#rv-start');
await A.page.waitForSelector('#review-stage:not([hidden])');
check('reopened review resumes the rotation, least-seen card first', (await counter(A.page)).text === 'Round 2 · 1 left' && /seen 1×/.test(await A.page.textContent('#review-meta')), `${(await counter(A.page)).text} · ${await A.page.textContent('#review-meta')} (${lagger})`);
const pwned = await A.page.evaluate(() => window.__pwned);
check('malicious card content not executed', pwned === undefined);
await A.page.screenshot({ path: `${SHOTS}/r4-done.png` });

// KaTeX: every real card renders without errors
const katexReport = await A.page.evaluate(async (files) => {
  const { renderRich, parseCardFile, loadMath } = await import('./js/cards.js'); await loadMath();
  const out = { cards: 0, errors: [], math: 0 };
  for (const [n, text] of files) {
    for (const c of parseCardFile(text, `x/flashcards/${n}`)) {
      for (const side of [c.front, c.back]) {
        const div = document.createElement('div');
        renderRich(div, side);
        out.cards++;
        out.math += div.querySelectorAll('.katex').length;
        for (const e of div.querySelectorAll('.katex-error')) out.errors.push(`${n}: ${e.textContent}`);
      }
    }
  }
  return out;
}, CARD_FILES);
check('all card formulas render with KaTeX', katexReport.errors.length === 0 && katexReport.math > 3, `${katexReport.math} formulas, errors: ${katexReport.errors.slice(0, 3).join(' ; ')}`);

// Leaving the review pushes progress
await A.page.keyboard.press('Escape');
await A.page.waitForSelector('#view-library:not([hidden])');
await A.page.waitForFunction(() => document.querySelector('[data-sync-pill]').dataset.state === 'synced', null, { timeout: 15000 });
const prog = repo.get('math/flashcards/progress.json');
const progJson = prog && JSON.parse(prog.buf.toString());
check('progress pushed to progress.json', progJson?.cards?.length === fresh, String(progJson?.cards?.length));
check('progress pushed after the answers', puts.filter((p) => p.includes('progress.json')).length >= 3, String(puts.filter((p) => p.includes('progress.json')).length));

// Device B (phone) sees A's progress: nothing new left today
const B = await device({ ...devices['iPhone 13'] });
await B.page.waitForFunction(() => document.querySelector('#rv-new').textContent !== '', null, { timeout: 15000 });
await sleep(1500);
check('device B: new cards already studied on A', (await B.page.textContent('#rv-new')) === '0', `${await B.page.textContent('#rv-new')} never seen, ${await B.page.textContent('#rv-active')} cards`);
await B.page.screenshot({ path: `${SHOTS}/r5-phone-library.png` });
// Force a card due on B to see the phone layout
await B.page.evaluate(() => {
  const k = Object.keys(localStorage).find((k) => k.startsWith('learnreader:cards:'));
  const v = JSON.parse(localStorage.getItem(k));
  v.doc.cards.forEach((c) => (c.due = Date.now() - 1000));
  localStorage.setItem(k, JSON.stringify(v));
});
// The old #ripasso route still opens the review, under its new name
await B.page.evaluate(() => (location.hash = '#ripasso'));
await B.page.waitForSelector('#review-stage:not([hidden])');
check('#ripasso redirects to #review', (await B.page.evaluate(() => location.hash)) === '#review', await B.page.evaluate(() => location.hash));
await B.page.tap('#review-card');
await B.page.waitForSelector('#review-ratings:not([hidden])');
await B.page.screenshot({ path: `${SHOTS}/r6-phone-review.png` });

check('no JS/CSP errors on A', A.errors.length === 0, A.errors.slice(0, 3).join(' | '));
check('no JS/CSP errors on B', B.errors.length === 0, B.errors.slice(0, 3).join(' | '));
await browser.close();
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
