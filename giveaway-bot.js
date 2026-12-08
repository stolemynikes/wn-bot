// Whatnot giveaway bot.
// Keeps watching Bark's Message History for new giveaway messages and, for each one in order:
//   open the Whatnot link -> wait for the Giveaway tile -> tap it -> press "Enter Giveaway".
//
// Usage:   node giveaway-bot.js            (Ctrl+C to stop)
// Options (env vars):
//   MATCH=Giveaway        only enter "🎁 ..." messages whose first line contains this text
//   DRY_RUN=1             just show how the current Bark messages are classified, then exit
//   TILE_TIMEOUT=90       seconds to wait for the Giveaway tile before skipping (first attempt)
//   SPIN_TEXT=...         words that mark a spinning block hiding the tile (see SPIN_WORDS)
//   POLL=3                seconds between Bark checks when idle
//   BACKLOG=1             at start, also handle messages already in Bark (default: skip them,
//                         only giveaways that arrive after Start are entered)
//   DELAY_OPEN=1-3.5      random wait (seconds) before tapping the Giveaway tile
//   DELAY_ENTER=0.5-2     random wait (seconds) before pressing "Enter Giveaway"
//                         (together at most ~5.5s, usually ~3.5s)
//   HUMAN=0               no random waits / tap jitter (fastest)

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const wda = require('./wda');

const BARK = 'me.fin.bark';
const MATCH = (process.env.MATCH || 'Giveaway').toLowerCase();
const TILE_TIMEOUT = Number(process.env.TILE_TIMEOUT || 40) * 1000;
const POLL = Number(process.env.POLL || 3) * 1000;
const SEEN_FILE = path.join(__dirname, 'giveaway-seen.json');
const LOG_FILE = path.join(__dirname, 'giveaway-log.txt');

// Whatnot elements (found with dump.js)
const TILE = "type == 'XCUIElementTypeStaticText' AND name == 'Giveaway'";      // the "Giveaway / N Entries" tile
const GIFT_ICON = "type == 'XCUIElementTypeImage' AND name == 'giveaway'";      // gift icon = not entered yet
const CHECK_ICON = "type == 'XCUIElementTypeImage' AND name == 'check-circle'"; // checkmark = entered
// Whatnot renamed its buttons (seen 2026-10-07): the name is now a design-system id like
// "wds.button.content=text-only.size=medium" and the visible text is only in the label.
// Match on either, so both old and new app versions work.
const ONLY_COUNTRY = "(type == 'XCUIElementTypeButton' OR type == 'XCUIElementTypeStaticText') AND (name ENDSWITH[c] 'Only Giveaway' OR label ENDSWITH[c] 'Only Giveaway')";
const ENTER_BUTTON = "type == 'XCUIElementTypeButton' AND (name == 'Enter Giveaway' OR label == 'Enter Giveaway')";
// For a host you don't follow yet the button is "Follow Host & Enter Giveaway": pressing it also
// follows them. Only done when the prize is a pack (and not a card), a gift card or cash; see followAllowed().
const FOLLOW_ENTER = "type == 'XCUIElementTypeButton' AND (name BEGINSWITH 'Follow Host' OR label BEGINSWITH 'Follow Host') AND (name CONTAINS 'Enter Giveaway' OR label CONTAINS 'Enter Giveaway')";
const ANY_ENTER = `(${ENTER_BUTTON}) OR (${FOLLOW_ENTER})`;
const prizeOf = (msg) => (msg.key.split('\n').map((l) => l.trim()).filter(Boolean)[1] || '');
// Whatnot Gift Card giveaways (e.g. "€5 Whatnot Gift Card #39"). Entered like any other. The UK
// account was not eligible for them (reason unknown); the NL account is, once it follows the host.
const isGiftCard = (msg) => /gift\s*card/i.test(prizeOf(msg)) || /gift\s*card/i.test(msg.title || '');
// "Gift cards only" mode, switched in the panel (bot-mode.json); read every round, so it applies
// without a restart. Other giveaways are passed over and logged as "filtered".
const MODE_FILE = path.join(__dirname, 'bot-mode.json');
const giftOnly = () => { try { return !!JSON.parse(fs.readFileSync(MODE_FILE, 'utf8')).giftOnly; } catch { return false; } };
// Cash prizes ("£10 cash", "€5 PayPal", "$20", "10 euro"): worth following a host for, like gift cards.
const CASH = /\b(cash|pay\s*pal|tikkie|money|geld|store\s*credit|whatnot\s*credit)\b|^\s*[€£$]\s?\d+([.,]\d+)?\s*(cash|credit|voucher|euro|eur|gbp|usd)?\s*(#\d+)?\s*$|^\s*\d+([.,]\d+)?\s*(euro|eur|pounds?|gbp|dollars?|usd)\b/i;
const isCash = (msg) => CASH.test(prizeOf(msg)) || CASH.test(msg.title || '');
const followAllowed = (msg) => isGiftCard(msg) || isCash(msg) || (/pack/i.test(prizeOf(msg)) && !/card/i.test(prizeOf(msg)));
// White "spinning" blocks in the middle of the stream (e.g. "Assigning Break Spot for: <buyer>",
// randomisers, wheels) hide the tile for a while and can't be closed: recognised by these words.
// SPIN_TEXT overrides them (comma-separated).
const SPIN_WORDS = (process.env.SPIN_TEXT || 'assigning,spinning,randomiz,picking,selecting,break spot,wheel')
  .split(',').map((w) => w.trim()).filter(Boolean);
const BREAK_SPIN = "type == 'XCUIElementTypeStaticText' AND ("
  + SPIN_WORDS.map((w) => `name CONTAINS[c] '${w.replace(/'/g, "\\'")}'`).join(' OR ') + ')';

// Only counts in the middle band of the screen (the block sits there; the chat is lower down).
async function isSpinning() {
  const h = (await wda.windowSize().catch(() => ({ height: 932 }))).height;
  for (const id of await wda.findAll('predicate string', BREAK_SPIN)) {
    const r = await wda.rect(id).catch(() => null);
    if (r && r.width > 0 && r.y > h * 0.15 && r.y < h * 0.58) return true;
  }
  return false;
}

// Random pause between min and max seconds, so timings aren't identical every time.
// The average of two random numbers is used, so values near the middle are more common than
// the extremes (closer to how a person reacts). HUMAN=0 turns the pauses off.
const HUMAN = process.env.HUMAN !== '0';
const humanRandom = () => (Math.random() + Math.random()) / 2;
const pause = (min, max) => HUMAN ? wda.sleep((min + humanRandom() * (max - min)) * 1000) : Promise.resolve();
const range = (env, def) => {
  const [a, b] = String(process.env[env] || def).split('-').map(Number);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? [a, b] : def.split('-').map(Number);
};
// A person taps the tile and Enter within a second (user, 2026-11-20); these used to be 1-3.5s
// and 0.5-2s, which cost ~4s per entry.
const DELAY_OPEN = range('DELAY_OPEN', '0.3-0.8');  // before tapping the Giveaway tile
const DELAY_ENTER = range('DELAY_ENTER', '0.2-0.6'); // before pressing "Enter Giveaway"

// Tap somewhere inside a rectangle like a finger would: near the middle more often than at the
// edges, never right on the edge, with a varying press time. No movement while pressed: the
// Enter Giveaway panel is a draggable sheet, and a moving press can be taken as a drag, which
// cancels the button tap.
// Hard guard: in Whatnot, never tap below TAP_LIMIT of the screen height. Bid, Custom bid and
// swipe-to-buy live at the bottom (~90%); the tile, the Enter button (~44% even on the bigger
// gift card panel) and a poll's ✕ are all higher up. A refused tap is logged and skipped.
const TAP_LIMIT = Number(process.env.TAP_LIMIT) || 0.6;
let screenH = null;
async function tapAllowed(y, what) {
  if (!screenH) screenH = (await wda.windowSize().catch(() => null))?.height || null;
  if (!screenH || y <= screenH * TAP_LIMIT) return true;
  log(`   REFUSED a tap at y=${Math.round(y)} (${Math.round((y / screenH) * 100)}% down the screen) on ${what}: below the safe area`);
  return false;
}
async function humanTapRect(r, what = 'an element') {
  if (!(await tapAllowed(r.y + r.height / 2, what))) return false;
  if (!HUMAN) return wda.tap(r.x + r.width / 2, r.y + r.height / 2);
  const gauss = () => Math.max(-1, Math.min(1, (Math.random() + Math.random() + Math.random() - 1.5) / 1.5));
  const x = r.x + r.width / 2 + gauss() * r.width * 0.32;
  const y = r.y + r.height / 2 + gauss() * r.height * 0.3;
  const hold = 55 + Math.round(Math.random() * 110);
  await wda.tapAt(x, y, { holdMs: hold });
  return true;
}
// Returns false instead of throwing when the element is gone/stale (the stream redrew it between
// finding and tapping, e.g. because of a spinner); callers then look it up again.
const humanTap = async (elementId, what) => {
  const r = await wda.rect(elementId).catch(() => null);
  if (!r || !r.width) return false;
  return humanTapRect(r, what).catch(() => false);
};
// Click that tolerates a stale element (returns false instead of throwing). Also kept out of the
// bottom of the screen (see tapAllowed).
const safeClick = async (elementId, what = 'an element') => {
  const r = await wda.rect(elementId).catch(() => null);
  if (!r || !r.width) return false;
  if (!(await tapAllowed(r.y + r.height / 2, what))) return false;
  return wda.click(elementId).then(() => true, () => false);
};

// Lines only carry a time, so a date marker goes in whenever the day changes (and at the first
// line after a start). The panel counts wins per day from these markers.
let loggedDay = null;
function log(msg) {
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (day !== loggedDay) { loggedDay = day; fs.appendFileSync(LOG_FILE, `=== ${day} ===\n`); }
  const line = `[${now.toLocaleTimeString()}] ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + '\n');
  // Everything said during an attempt (poll closed, spinning block, retries...) also goes into
  // that attempt's row in attempts.jsonl, with the second it happened.
  if (currentSw && msg.startsWith('   ')) currentSw.events.push([Math.round((Date.now() - currentSw.t0) / 100) / 10, msg.trim()]);
}
let currentSw = null;

// ---- remembered messages -------------------------------------------------
let seen = new Set();
const firstRun = !fs.existsSync(SEEN_FILE);
if (!firstRun) seen = new Set(JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8')));
// Keys Bark showed on the last read. The list is capped, and a key dropped while its message
// is still in Bark's history comes back as "new": on 2026-11-03 that replayed 20 old wins.
// So the cap only ever drops messages Bark no longer shows.
let visible = new Set();
const SEEN_MAX = 2000;
function markSeen(key) {
  seen.add(key);
  if (seen.size > SEEN_MAX) {
    let over = seen.size - SEEN_MAX;
    for (const k of seen) {
      if (over <= 0) break;
      if (!visible.has(k)) { seen.delete(k); over--; }
    }
  }
  fs.writeFileSync(SEEN_FILE, JSON.stringify([...seen]));
}

// ---- Bark ----------------------------------------------------------------
const decode = (s) => s
  .replace(/&#10;/g, '\n').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// Message kinds, decided by the first line:
//   "🎁 Giveaway — host 🎁"  + /live/ link  -> 'giveaway' (enter it)
//   "🏆 You won — host! 🏆"                 -> 'win' (log only, never enter)
//   anything else ("⚠️ Watcher can't reach Chrome", "⚠️ Watcher may be blind",
//   "🔄 Watcher auto-restarted", ...)       -> 'ignore'
function classify(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const first = lines[0] || '';
  const url = (text.match(/https:\/\/www\.whatnot\.com\/\S+/) || [])[0] || '';
  let kind = 'ignore';
  if (first.includes('🏆') || /you won/i.test(first)) kind = 'win';
  else if (first.startsWith('🎁') && first.toLowerCase().includes(MATCH) && url.includes('/live/')) kind = 'giveaway';
  return { kind, title: `${first} ${(lines[1] || '').match(/#\d+/) || ''}`.trim(), url };
}
if (process.env.TEST_CLASSIFY) { module.exports = { classify }; return; }

// Returns Bark messages from the history, oldest first: { key, kind, title, url }
async function readBark() {
  await wda.activateApp(BARK);
  let src = await wda.source();
  // Only tap the "Message History" tab if Bark is on another tab (tapping it every round
  // makes the screen flicker for nothing).
  if (!/name="Message History"[^>]*XCUIElementTypeStaticText|XCUIElementTypeStaticText[^>]*name="Message History"/.test(src)
      && !src.includes('whatnot.com')) {
    const historyTab = await wda.tryFind('predicate string', "type == 'XCUIElementTypeButton' AND name == 'Message History'");
    if (historyTab) { await wda.click(historyTab); src = await wda.source(); }
  }
  const app = (src.match(/XCUIElementTypeApplication[^>]*? name="([^"]*)"/) || [])[1];
  if (app !== 'Bark') throw new Error(`expected to read Bark but got "${app}"`);
  const messages = [];
  for (const m of src.matchAll(/<XCUIElementTypeOther[^>]*? name="([^"]*whatnot\.com[^"]*)"/g)) {
    const text = decode(m[1]);
    messages.push({ key: text, ...classify(text) });
  }
  // Bark lists newest first; also drop duplicates of the same message.
  const unique = [...new Map(messages.map((m) => [m.key, m])).values()];
  visible = new Set(unique.map((m) => m.key));
  return unique.reverse();
}

// Save a screenshot + the elements around the Giveaway tile, to see why a giveaway was skipped.
// Several per failed attempt (tag says when: panel-gone, reopened, covered, gave-up), listed in
// that attempt's row in attempts.jsonl. Also the full screen layout (.xml.gz). Only the newest
// DEBUG_KEEP screenshots are kept.
const DEBUG_KEEP = 300;
function pruneDebug(dir) {
  try {
    // Gift card test captures are kept until looked at.
    const shots = fs.readdirSync(dir).filter((f) => /\.(png|jpg)$/.test(f) && !f.includes('-giftcard-')).sort();
    for (const f of shots.slice(0, Math.max(0, shots.length - DEBUG_KEEP))) {
      const b = f.slice(0, -4);
      for (const ext of ['.png', '.jpg', '.txt', '.xml.gz']) fs.rmSync(path.join(dir, b + ext), { force: true });
    }
  } catch {}
}
async function saveDebug(msg, tag = 'gave-up') {
  const t = Date.now();
  let ext = '.png';
  const finish = () => {
    pruneDebug(dir);
    const file = path.relative(__dirname, base) + ext;
    // How long the capture took (it holds the attempt up), so its cost is known.
    if (currentSw) currentSw.shots.push({ at: Math.round((t - currentSw.t0) / 100) / 10, tag, file, took: (Date.now() - t) / 1000 });
    return file;
  };
  const dir = path.join(__dirname, 'debug');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, new Date().toISOString().replace(/[:.]/g, '-') + '-' + tag);
  try {
    // A full-size PNG is ~2.5 MB: save a small JPEG instead (macOS sips; PNG elsewhere).
    const png = await wda.screenshot();
    ext = '.png';
    fs.writeFileSync(base + '.png', png);
    if (process.platform === 'darwin') {
      try {
        execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '60', '-Z', '1100', base + '.png', '--out', base + '.jpg'], { stdio: 'ignore' });
        fs.rmSync(base + '.png'); ext = '.jpg';
      } catch {}
    }
    // The full screen layout is slow to fetch on a busy stream: only when giving up.
    if (!tag.startsWith('gave-up') && !tag.startsWith('giftcard')) return finish();
    const src = await wda.source();
    fs.writeFileSync(base + '.xml.gz', zlib.gzipSync(src));
    if (tag.startsWith('giftcard')) {
      // Everything a person would see: every button and text with its position.
      const seen = src.split('\n').filter((l) => /XCUIElementType(Button|StaticText)/.test(l) && /visible="true"/.test(l));
      fs.writeFileSync(base + '.txt', `${msg.title}\n${msg.url}\n\n-- visible buttons and texts:\n${seen.map((l) => l.trim()).join('\n')}\n`);
      return finish();
    }
    const tileLines = src.split('\n').filter((l) => /x="3[3-9]\d"|x="4[01]\d"/.test(l) && /y="(1[5-9]\d|2[0-5]\d)"/.test(l));
    // Buttons in the top part of the screen: shows what might be covering the tile (e.g. a poll's ⓧ).
    const topButtons = src.split('\n').filter((l) => /XCUIElementTypeButton/.test(l) && /y="([0-9]|[1-9]\d|[1-4]\d\d)"/.test(l));
    // Texts in the middle of the screen: shows what a spinning block / overlay says.
    const midTexts = src.split('\n').filter((l) => /XCUIElementTypeStaticText/.test(l) && /y="(2[5-9]\d|[3-5]\d\d)"/.test(l));
    fs.writeFileSync(base + '.txt', `${msg.title}\n${msg.url}\n\n-- tile area:\n${tileLines.map((l) => l.trim()).join('\n')}\n\n`
      + `-- buttons in the top of the screen:\n${topButtons.map((l) => l.trim()).join('\n')}\n\n`
      + `-- texts in the middle of the screen:\n${midTexts.map((l) => l.trim()).join('\n')}\n`);
  } catch (e) {
    fs.writeFileSync(base + '.txt', `${msg.title}\n${msg.url}\nerror saving debug: ${e.message}\n`);
  }
  return finish();
}

// Close a pop-up/overlay that covers the stream (e.g. a "NEXT BREAK" poll with an ⓧ).
// Only when a poll is actually on screen. Only taps by element NAME, only close/dismiss-style
// buttons, only in the top 40% of the screen (above the chat), and never anything that sounds
// like bidding, buying, paying or voting.
const CLOSE_BUTTON = "type == 'XCUIElementTypeButton' AND ("
  + "name CONTAINS[c] 'close' OR label CONTAINS[c] 'close' OR name CONTAINS[c] 'dismiss' OR label CONTAINS[c] 'dismiss' "
  + "OR name CONTAINS[c] 'xmark' OR name CONTAINS[c] 'x-circle' OR name CONTAINS[c] 'x_circle' OR name ==[c] 'x'"
  + ") AND NOT (name CONTAINS[c] 'bid' OR name CONTAINS[c] 'buy' OR name CONTAINS[c] 'pay' OR name CONTAINS[c] 'purchase' "
  + "OR name CONTAINS[c] 'vote' OR name CONTAINS[c] 'giveaway' OR name CONTAINS[c] 'minimize' OR name CONTAINS[c] 'arrow-down')";
let screenHeight = null;
const TOP = 0.4; // polls sit high up; the chat starts at about 55% of the screen

// A poll is recognised by its text (e.g. "NEXT BREAK" above the 500/250 options).
// POLL_TEXT can override the words (comma-separated).
const POLL_WORDS = (process.env.POLL_TEXT || 'next break,poll,vote').split(',').map((w) => w.trim()).filter(Boolean);
const POLL_TEXT = "type == 'XCUIElementTypeStaticText' AND ("
  + POLL_WORDS.map((w) => `name CONTAINS[c] '${w.replace(/'/g, "\\'")}'`).join(' OR ') + ')';

async function findPoll() {
  if (!screenHeight) screenHeight = (await wda.windowSize().catch(() => ({ height: 932 }))).height;
  for (const id of await wda.findAll('predicate string', POLL_TEXT)) {
    const r = await wda.rect(id).catch(() => null);
    if (r && r.width > 0 && r.y < screenHeight * TOP) return (await wda.attr(id, 'name').catch(() => '')) || 'poll';
  }
  return null;
}

// A poll's own close button (seen 2026-10-08, poll "30th bb" with options "buyers" /
// "completely for free..."): name "xmark.circle", label "Close", at the top right of the poll.
// This works whatever the poll says, so polls are closed by this button first; the poll options
// themselves are never tapped.
const POLL_CLOSE = "type == 'XCUIElementTypeButton' AND (name == 'xmark.circle' OR label == 'Close')";

async function dismissOverlay() {
  if (!screenHeight) screenHeight = (await wda.windowSize().catch(() => ({ height: 932 }))).height;
  for (const id of await wda.findAll('predicate string', POLL_CLOSE)) {
    const r = await wda.rect(id).catch(() => null);
    if (!r || r.width === 0 || r.y > screenHeight * TOP) continue;
    log('   a poll is covering the stream - closing it with its ✕');
    await safeClick(id);
    await wda.sleep(600);
    return 'xmark.circle';
  }
  // Older/other polls: recognised by their text, then any close-style button.
  const poll = await findPoll();
  if (!poll) return null; // nothing to close: just keep waiting for the tile
  log(`   poll detected ("${poll}") - closing it`);
  for (const id of await wda.findAll('predicate string', CLOSE_BUTTON)) {
    const r = await wda.rect(id).catch(() => null);
    if (!r || r.width === 0 || r.y > screenHeight * TOP) continue;
    const name = await wda.attr(id, 'name').catch(() => '?');
    await wda.click(id).catch(() => {});
    return name;
  }
  log('   poll detected but no close button found (see debug/ after a skip)');
  return null;
}

// The Enter Giveaway panel is open when its Enter button or its "Terms & Conditions" link is there.
const TERMS_BUTTON = "type == 'XCUIElementTypeButton' AND (name == 'Terms & Conditions' OR label == 'Terms & Conditions')";
// The Enter button found by the last check is remembered (with the time), so the bot can tap it
// right away instead of looking it up again.
let lastEnter = null;
async function panelIsOpen() {
  const enter = await wda.tryFind('predicate string', ANY_ENTER);
  if (enter) { lastEnter = { id: enter, at: Date.now() }; return true; }
  return !!(await wda.tryFind('predicate string', TERMS_BUTTON));
}
// iOS notification banner (seen as "ShortLook.Platter..." elements). While one is on screen the
// bot can only see the banner, not Whatnot, and a tap could open the notification.
const BANNER = "name BEGINSWITH 'ShortLook'";
const bannerVisible = () => wda.tryFind('predicate string', BANNER);
async function waitForBannerGone(maxMs = 15000) {
  const end = Date.now() + maxMs;
  while (Date.now() < end && await bannerVisible()) await wda.sleep(800);
}

async function waitForPanel(ms) {
  const end = Date.now() + ms;
  do {
    if (await panelIsOpen()) return true;
    await wda.sleep(300);
  } while (Date.now() < end);
  return false;
}

// The giveaway's detail page (opened by a tap on the panel next to its Enter button): it has
// "Report Listing" / "Buyer Protections" and an ✕ at the top right. Close it to get back to the
// stream. The ✕ is tapped by name if possible; only when the detail page is confirmed on screen,
// it falls back to the ✕'s position (top right corner, nothing else is there on that page).
// Names checked against the real detail page (2026-10-07): "Report Listing" and "Seller Info" are
// buttons, "Buyer Protections" is text, the ✕ is a button labelled "close-big" (top right).
const DETAIL_PAGE = "(name == 'Report Listing' OR label == 'Report Listing' OR name == 'Buyer Protections')";
const DETAIL_CLOSE = "type == 'XCUIElementTypeButton' AND (label == 'close-big' OR name CONTAINS[c] 'close' OR label CONTAINS[c] 'close')";
async function closeDetailPage() {
  if (!(await wda.tryFind('predicate string', DETAIL_PAGE))) return false;
  const h = (await wda.windowSize().catch(() => ({ height: 932, width: 430 })));
  for (const id of await wda.findAll('predicate string', DETAIL_CLOSE)) {
    const r = await wda.rect(id).catch(() => null);
    if (r && r.width > 0 && r.y < h.height * 0.2) {
      await safeClick(id);
      log('   closed the giveaway detail page (opened by accident)');
      await wda.sleep(1200);
      return true;
    }
  }
  // No named close button found: tap the ✕ position (top right, ~76pt from the top).
  await wda.tap(h.width - 36, 76);
  log('   closed the giveaway detail page via its ✕ position (opened by accident)');
  await wda.sleep(1200);
  return true;
}

// ---- timings -------------------------------------------------------------
// Where each attempt's seconds go, so slow steps can be found from data instead of guessed.
// Steps: open (link to stream), tile (waiting for the tile), pause (the human-like pauses),
// panel (opening the Enter panel), button (its Enter button showing), tap, check (checkmark).
// spin / banner: time spent waiting out a spinning block or a notification banner, inside
// those steps. spinEndToTap: from the last spinning block disappearing to the tap on Enter.
const ATTEMPTS_FILE = path.join(__dirname, 'attempts.jsonl');
function stopwatch() {
  const t0 = Date.now();
  let prev = t0;
  const steps = {};
  return {
    t0,
    wait: { spin: 0, banner: 0, poll: 0 },
    polls: 0,
    pollClosedAt: null,
    events: [],
    shots: [],
    spinSince: null,
    spinEnd: null,
    tapAt: null,
    mark(name) {
      const now = Date.now();
      steps[name] = Math.round(((steps[name] || 0) + (now - prev) / 1000) * 10) / 10;
      prev = now;
      publishCurrent(this, { step: name });
    },
    steps: () => steps,
  };
}
const fmtSteps = (sw) => [
  ...Object.entries(sw.steps()).map(([k, v]) => `${k} ${v.toFixed(1)}`),
  ...Object.entries(sw.wait).filter(([, v]) => v).map(([k, v]) => `${k}-wait ${(v / 1000).toFixed(1)}`),
].join(' · ');

// ---- Whatnot -------------------------------------------------------------
// Whatnot stays open between giveaways. Its floating mini-player over Bark doesn't matter:
// the session is tied to Bark (so Bark's screen is read) and links are opened directly.
let lastTiming = null; // the stopwatch of the last attempt, for attempts.jsonl
// The attempt in progress, for the control panel's "now entering" card: rewritten at every step,
// and once more with the result. Small and local, so cheap to write.
const CURRENT_FILE = path.join(__dirname, 'current-attempt.json');
function publishCurrent(sw, extra = {}) {
  if (!sw || !sw.msg) return;
  const msg = sw.msg;
  try {
    fs.writeFileSync(CURRENT_FILE, JSON.stringify({
      seller: (/Giveaway — (\S+) 🎁/.exec(msg.title) || [])[1] || null,
      prize: prizeOf(msg),
      giveaway: (msg.title.match(/#\d+/) || [null])[0],
      stream: (/\/live\/([0-9a-f-]+)/.exec(msg.url) || [])[1] || null,
      sent: (/Sent (\d\d:\d\d:\d\d)/.exec(msg.key) || [])[1] || null,
      attempt: sw.attempt, startedAt: new Date(sw.t0).toISOString(), at: new Date().toISOString(),
      steps: sw.steps(), spinning: !!sw.spinSince, ...extra,
    }));
  } catch {}
}
async function enterGiveaway(msg, attempt = 1) {
  const sw = stopwatch();
  sw.msg = msg; sw.attempt = attempt;
  lastTiming = sw;
  currentSw = sw;
  publishCurrent(sw, { step: 'start' });
  let result;
  try { result = await enterSteps(msg, attempt, sw); } finally {
    currentSw = null;
    publishCurrent(sw, { done: true, result: (result || 'error').replace(/ \(saved [^)]*\)/, '').slice(0, 160) });
  }
  const steps = fmtSteps(sw);
  return steps ? `${result} [${steps}]` : result;
}

async function enterSteps(msg, attempt, sw) {
  const t0 = sw.t0;
  const secs = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
  // Time a sleep spent waiting out a spinning block / banner.
  // Close a poll if one covers the stream, timing it: how long closing took, and (logged when the
  // tile shows up) how long after the poll was closed the tile appeared.
  const closePoll = async (where) => {
    const start = Date.now();
    const closed = await dismissOverlay();
    if (!closed) return null;
    const took = Date.now() - start;
    sw.wait.poll += took; sw.polls++; sw.pollClosedAt = Date.now();
    log(`   closed the poll ("${closed}") in ${(took / 1000).toFixed(1)}s${where}`);
    return closed;
  };
  const waitOut = async (kind, ms) => { await wda.sleep(ms); sw.wait[kind] += ms; };
  // Spinning block check that logs when one appears and when it is gone again (with how long it
  // stayed), wherever in the attempt that happens.
  const spinCheck = async () => {
    const on = await isSpinning();
    if (on && !sw.spinSince) { sw.spinSince = Date.now(); log('   a spinning block is on screen - waiting for it to finish...'); publishCurrent(sw); }
    if (!on && sw.spinSince) {
      log(`   spinning block gone after ${((Date.now() - sw.spinSince) / 1000).toFixed(1)}s`);
      sw.spinSince = null; sw.spinEnd = Date.now(); publishCurrent(sw);
    }
    return on;
  };
  await wda.openUrl(msg.url);
  sw.mark('open');

  // Wait for the tile; things can be in the way for a while (e.g. a "NEXT BREAK" poll covering
  // it). On a retry the giveaway may already be over (the tile disappears then), so don't wait as long.
  const timeout = attempt > 1 ? Math.min(TILE_TIMEOUT, 30000) : TILE_TIMEOUT;
  let deadline = t0 + timeout;
  let tile = null;
  let lastDismiss = 0;
  let saidBanner = false;
  let panelAlready = false;
  while (Date.now() < deadline) {
    // A notification banner (Bark, Whatnot, ...) blinds the bot: while it's up, only the banner
    // can be seen. Wait for it to go away; that time doesn't count against the deadline.
    if (await bannerVisible()) {
      if (!saidBanner) { log('   a notification banner is on screen - waiting for it to go away...'); saidBanner = true; }
      await waitOut('banner', 1000);
      deadline = Math.min(deadline + 1200, t0 + 60000);
      continue;
    }
    // The Enter Giveaway panel can already be open (opened by Whatnot itself or by an earlier
    // attempt). It covers the tile, so don't wait for the tile: go straight to pressing Enter.
    if (await panelIsOpen()) { panelAlready = true; break; }
    tile = await wda.tryFind('predicate string', TILE);
    if (tile) break;
    // "Assigning Break Spot for: <buyer>" (a spinning list of spots) hides the tile and has no
    // close button: wait it out, extending the deadline while it's on screen (max 2 min in total).
    if (await spinCheck()) {
      deadline = Math.min(Math.max(deadline, Date.now() + 10000), t0 + 45000);
      await waitOut('spin', 500);
      continue;
    }
    // After 5s without a tile, check for a poll covering it and close only that (every 4s at most).
    if (Date.now() - t0 > 5000 && Date.now() - lastDismiss > 4000) {
      lastDismiss = Date.now();
      await closePoll('');
    }
    await wda.sleep(700);
  }
  if (sw.spinSince) await spinCheck();
  if (sw.pollClosedAt && (tile || panelAlready)) log(`   tile showed ${((Date.now() - sw.pollClosedAt) / 1000).toFixed(1)}s after the poll was closed`);
  sw.mark('tile');
  if (!tile && !panelAlready) {
    const file = await saveDebug(msg, 'gave-up-no-tile');
    return `skipped: no Giveaway tile after ${secs()}${attempt > 1 ? ' (giveaway probably ended)' : ''} (saved ${file})`;
  }
  if (panelAlready) log('   the Enter panel is already open - entering directly');

  // The tile's icon can load a moment after the tile itself: gift = enter, checkmark = done.
  let gift = null;
  for (let i = 0; i < 3 && !gift && !panelAlready; i++) {
    gift = await wda.tryFind('predicate string', GIFT_ICON);
    if (gift) break;
    if (await wda.tryFind('predicate string', CHECK_ICON)) return `already entered (checkmark) ${secs()}`;
    await wda.sleep(500);
  }

  // Wait like a person would, then tap somewhere on the tile (not always the same pixel).
  // Right after a spinning block the next one can come any moment (every spot sold in a break
  // brings one), so skip the human-like pauses then.
  const afterSpin = () => sw.spinEnd && Date.now() - sw.spinEnd < 30000;
  if (!panelAlready) { await (afterSpin() ? wda.sleep(300) : pause(...DELAY_OPEN)); sw.mark('pause'); }
  // Open the Enter Giveaway panel: first a human-like tap somewhere on the gift icon; if the panel
  // doesn't appear within 6s, fall back to a plain element click on the icon, then on the tile text.
  //
  // IMPORTANT: the open Enter panel has its OWN 🎁 icon (next to "N Entries") with the same name as
  // the tile's icon. Tapping it, or anywhere on the panel outside the Enter button, opens the
  // giveaway's detail page. So never tap the icon/tile while the panel is open (seen on 2026-10-07:
  // on a slow stream the panel appeared just after the old 3s wait, and the fallback tapped the
  // panel's icon).
  const openTile = async (fastIcon) => {
    // Fast path for the first tap: the tile loop just saw the gift icon and no open panel, so
    // only the checks that prevent harm are done: a notification banner (the tap could open it)
    // and a poll over the tile (the tap would vote).
    if (fastIcon) {
      await waitForBannerGone();
      await closePoll(' before tapping the tile');
      if (await humanTap(fastIcon, 'the gift icon')) {
        if (!sw.tileTapAt) sw.tileTapAt = Date.now();
        if (await waitForPanel(6000)) { if (!sw.panelSeenAt) sw.panelSeenAt = Date.now(); return true; }
      }
    }
    if (await panelIsOpen()) return true;
    // Never tap while a notification banner is on screen (the tap could land on the banner).
    await waitForBannerGone();
    if (await panelIsOpen()) return true;
    await closeDetailPage();
    // A poll can sit on top of the tile while the tile is still found underneath: close it first,
    // otherwise the tap would land on a poll option (= a vote).
    await closePoll(' before tapping the tile');
    // Gift icon visible = not entered yet: tap it right away (fewest lookups = fastest).
    const icon = await wda.tryFind('predicate string', GIFT_ICON);
    if (icon) {
      await humanTap(icon, 'the gift icon');
      if (!sw.tileTapAt) sw.tileTapAt = Date.now();
    } else {
      const text = await wda.tryFind('predicate string', TILE);
      if (!text) return false;
      if (await wda.tryFind('predicate string', CHECK_ICON)) return 'entered';
      await humanTap(text, 'the tile');
      if (!sw.tileTapAt) sw.tileTapAt = Date.now();
    }
    if (await waitForPanel(6000)) { if (!sw.panelSeenAt) sw.panelSeenAt = Date.now(); return true; }
    // Fallback taps, only if the panel really isn't there (checked right before each tap).
    if (await panelIsOpen()) return true;
    const icon2 = await wda.tryFind('predicate string', GIFT_ICON);
    if (icon2 && !(await panelIsOpen()) && await safeClick(icon2, 'the gift icon')) {
      if (await waitForPanel(4000)) {
        log('   (human tap did not open the panel; plain tap on the icon did)');
        return true;
      }
    }
    if (await panelIsOpen()) return true;
    const text2 = await wda.tryFind('predicate string', TILE);
    if (text2 && !(await panelIsOpen()) && await safeClick(text2, 'the tile')) {
      if (await waitForPanel(4000)) {
        log('   (opened the panel via the tile text)');
        return true;
      }
    }
    return 'no-panel';
  };
  // Fast path: just tap. Most of the time this opens the Enter panel straight away.
  // (If the panel was already open, there's nothing to tap.)
  lastEnter = null;
  let opened = panelAlready ? true : await openTile(gift);

  // Slow path, only if that didn't work: something may be covering or hiding the tile (a spinning
  // block, a poll, a slow stream), or a lookup simply failed for a moment on a busy stream.
  // Keep trying until COVER_TIMEOUT, and only call the tile "gone" after it has been missing for
  // several seconds in a row (a single failed lookup is not enough).
  if (opened !== true && opened !== 'entered') {
    const COVER_TIMEOUT = 30000;
    const GONE_AFTER = 8000;
    const coverDeadline = Date.now() + COVER_TIMEOUT;
    let missingSince = opened === false ? Date.now() : null;
    let said = { covered: false };
    let lastTry = Date.now();
    while (Date.now() < coverDeadline) {
      if (await wda.tryFind('predicate string', CHECK_ICON)) return `already entered (checkmark) ${secs()}`;
      if (await bannerVisible()) { missingSince = null; await waitOut('banner', 1000); continue; }
      if (await panelIsOpen()) { opened = true; break; }
      if (await spinCheck()) {
        missingSince = null;
        await waitOut('spin', 500);
        continue;
      }
      const present = (await wda.tryFind('predicate string', GIFT_ICON)) || (await wda.tryFind('predicate string', TILE));
      if (!present) {
        missingSince = missingSince || Date.now();
        if (Date.now() - missingSince > GONE_AFTER) {
          const file = await saveDebug(msg, 'gave-up-tile-gone');
          return `skipped: Giveaway tile disappeared (gone for ${GONE_AFTER / 1000}s) ${secs()} (saved ${file})`;
        }
        await wda.sleep(1000);
        continue;
      }
      missingSince = null;
      if (Date.now() - lastTry > 3500) {
        if (!said.covered) {
          log('   the Enter panel did not open (tile covered?) - trying again...'); said.covered = true;
          await saveDebug(msg, 'covered');
        }
        lastTry = Date.now();
        opened = await openTile();
        if (opened === true || opened === 'entered') break;
      }
      await wda.sleep(1000);
    }
  }
  sw.mark('panel');
  if (opened === 'entered') return `already entered (checkmark) ${secs()}`;
  if (opened !== true) {
    const file = await saveDebug(msg, 'gave-up-no-panel');
    return `skipped: could not open the Enter panel within ${secs()} (saved ${file})`;
  }

  // The panel can be recognised (Terms & Conditions) a moment before its Enter button is: wait for it.
  let enter = lastEnter && Date.now() - lastEnter.at < 1500 ? lastEnter.id
    : await wda.waitFor('predicate string', ANY_ENTER, { timeout: 4000, interval: 300 });
  sw.mark('button');
  if (isGiftCard(msg) && enter) {
    // The gift card panel is bigger and slides up slower; its Enter button sits lower (~44%).
    await wda.sleep(500);
    enter = await wda.tryFind('predicate string', ANY_ENTER) || enter;
  }
  if (enter && !sw.buttonAt) sw.buttonAt = Date.now();
  if (enter && await wda.tryFind('predicate string', FOLLOW_ENTER)) {
    if (!followAllowed(msg)) return `skipped: not following this host, and the prize is not a pack, gift card or cash ("${prizeOf(msg).slice(0, 60)}") ${secs()}`;
    log(`   host not followed yet - "Follow Host & Enter" (prize is ${isGiftCard(msg) ? 'a gift card' : isCash(msg) ? 'cash' : 'a pack'})`);
  }
  if (!enter) {
    if (await wda.tryFind('predicate string', CHECK_ICON)) return `already entered (checkmark) ${secs()}`;
    // "DE Only Giveaway" (greyed) in place of Enter: domestic-only from a seller in another country.
    const only = await wda.tryFind('predicate string', ONLY_COUNTRY);
    if (only) {
      const what = await wda.attr(only, 'label').catch(() => null) || 'country only';
      await closeDetailPage();
      return `skipped: ${what} - not your country ${secs()}`;
    }
    if (await wda.tryFind('predicate string', "type == 'XCUIElementTypeStaticText' AND name CONTAINS[c] 'Buyer Appreciation'")) {
      await closeDetailPage();
      return `skipped: buyers only (needs a purchase in this stream) ${secs()}`;
    }
    if (isGiftCard(msg)) {
      // The app refuses this account too (the UK account did): no point retrying.
      const file = await saveDebug(msg, 'giftcard-no-button');
      await closeDetailPage();
      return `skipped: gift card - not eligible on this account ${secs()} (saved ${file})`;
    }
    await spinCheck();
    const file = await saveDebug(msg, 'gave-up-no-button');
    return `skipped: "Enter Giveaway" button did not appear ${secs()} (saved ${file})`;
  }
  await (afterSpin() ? wda.sleep(200) : pause(...DELAY_ENTER));
  sw.mark('pause');
  await waitForBannerGone();
  // Tap the button found a moment ago: one call (its position) instead of a new lookup + position.
  // If the panel closed meanwhile, the element is gone and this fails: reopen below.
  let enterRect = await wda.rect(enter).catch(() => null);
  if (!enterRect || !enterRect.width) enter = null;
  if (!enter) {
    log('   the Enter panel closed while waiting - opening it again...');
    await saveDebug(msg, 'panel-gone');
    // A spinning block closed it, most likely: the tile is hidden until it's gone (max 30s).
    if (await spinCheck()) {
      const until = Date.now() + 30000;
      while (Date.now() < until && await spinCheck()) await waitOut('spin', 500);
    }
    const again = await openTile();
    if (again === 'entered') return `already entered (checkmark) ${secs()}`;
    enter = again === true ? await wda.tryFind('predicate string', ANY_ENTER) : null;
    await saveDebug(msg, enter ? 'reopened' : 'gave-up-panel-gone');
    sw.mark('panel');
    if (!enter) return `skipped: "Enter Giveaway" panel closed while waiting ${secs()}`;
    await (afterSpin() ? wda.sleep(200) : pause(...DELAY_ENTER));
    sw.mark('pause');
    enterRect = await wda.rect(enter).catch(() => null);
  }
  if (!enterRect || !(await humanTapRect(enterRect, 'the Enter button').catch(() => false))) {
    // The button was redrawn between finding and tapping: find it again and tap.
    const fresh = await wda.tryFind('predicate string', ANY_ENTER);
    if (fresh) await humanTap(fresh, 'the Enter button');
  }
  sw.tapAt = Date.now();
  sw.mark('tap');

  // Confirm: the gift icon turns into a checkmark once entered. If the human-like tap didn't
  // register (Enter button still there, no checkmark), press it the plain way once.
  let check = await wda.waitFor('predicate string', CHECK_ICON, { timeout: 4000, interval: 400 });
  if (!check) {
    const stillThere = await wda.tryFind('predicate string', ANY_ENTER);
    if (stillThere) {
      await safeClick(stillThere, 'the Enter button');
      check = await wda.waitFor('predicate string', CHECK_ICON, { timeout: 5000, interval: 400 });
      if (check) log('   (human tap on Enter did not register; plain tap did)');
    }
  }
  if (!check && await spinCheck()) {
    // A spinning block ("Assigning spot") often pops up right as Enter is pressed and hides the
    // checkmark: wait it out (max 30s), then look again instead of calling it unconfirmed.
    const until = Date.now() + 30000;
    while (Date.now() < until && await spinCheck()) await waitOut('spin', 500);
    check = await wda.waitFor('predicate string', CHECK_ICON, { timeout: 4000, interval: 400 });
    if (check) log('   checkmark seen after the spinning block');
  }
  sw.mark('check');
  if (check) return `ENTERED ${secs()}`;
  await spinCheck();
  const file = await saveDebug(msg, 'gave-up-no-check');
  // "unconfirmed" counts as failed, so it's retried: the retry sees the checkmark if it did work.
  return `unconfirmed: pressed Enter Giveaway, but no checkmark ${secs()} (saved ${file})`;
}

// One JSON line per attempt in attempts.jsonl. stream + giveaway match the watcher's log
// ("confirmed in the draw ... #18 ... /live/<stream>"), so it can tell whether an entry really
// counted. queued: seconds between the bot first seeing the message and starting on it.
const firstSeenAt = new Map();
let lastBarkRead = null;    // ms the Bark read that found this message took
let lastPauseAfter = null;  // ms of the pause after the previous attempt
let lastAttemptEnd = null;  // when the previous attempt finished
const barkReads = [];       // Bark read times since the last summary row
function writeRow(row) {
  try { fs.appendFileSync(ATTEMPTS_FILE, JSON.stringify(row) + '\n'); } catch {}
}
// Once an hour: how long reading Bark takes (it runs every few seconds, so one row per read
// would be far too many).
setInterval(() => {
  if (!barkReads.length) return;
  const v = barkReads.splice(0).sort((a, b) => a - b);
  writeRow({ type: 'bark', at: new Date().toISOString(), reads: v.length,
    median: v[v.length >> 1] / 1000, p90: v[Math.floor(v.length * 0.9)] / 1000, max: v[v.length - 1] / 1000 });
}, 3600000).unref();
// "Sent HH:MM:SS" in the push (added by the watcher) -> seconds from push to the bot seeing it.
function pushDelay(msg, seenAt) {
  const m = /Sent (\d\d):(\d\d):(\d\d)/.exec(msg.key);
  if (!m || !seenAt) return null;
  const sent = new Date(seenAt);
  sent.setHours(+m[1], +m[2], +m[3], 0);
  if (sent - seenAt > 3600000) sent.setDate(sent.getDate() - 1); // sent just before midnight
  return Math.round((seenAt - sent) / 100) / 10;
}
function recordAttempt(msg, attempt, result) {
  const sw = lastTiming;
  const m = /Giveaway — (\S+) 🎁/.exec(msg.title) || [];
  const plain = result.replace(/ \[[^\]]*\]$/, '');
  const outcome = /^ENTERED/.test(plain) ? 'entered' : /^already entered/.test(plain) ? 'already'
    : (/^(\w+):/.exec(plain) || [, 'other'])[1];
  const seenAt = firstSeenAt.get(msg.key);
  const row = {
    type: 'attempt',
    at: new Date().toISOString(),
    pushDelay: pushDelay(msg, seenAt),
    barkRead: lastBarkRead != null ? lastBarkRead / 1000 : null,
    gapBefore: lastAttemptEnd && sw ? Math.round((sw.t0 - lastAttemptEnd) / 100) / 10 : null,
    pauseBefore: lastPauseAfter != null ? Math.round(lastPauseAfter / 100) / 10 : null,
    seller: m[1] || null,
    prize: prizeOf(msg) || null,
    sent: (/Sent (\d\d:\d\d:\d\d)/.exec(msg.key) || [])[1] || null,
    giveaway: (msg.title.match(/#\d+/) || [null])[0],
    stream: (/\/live\/([0-9a-f-]+)/.exec(msg.url) || [])[1] || null,
    attempt,
    outcome,
    reason: outcome === 'entered' || outcome === 'already' ? null : plain.replace(/ \(saved [^)]*\)/, '').slice(0, 160),
    total: sw ? Math.round((Date.now() - sw.t0) / 100) / 10 : null,
    queued: firstSeenAt.has(msg.key) && sw ? Math.round((sw.t0 - firstSeenAt.get(msg.key)) / 100) / 10 : null,
    steps: sw ? sw.steps() : null,
    spinWait: sw ? sw.wait.spin / 1000 : null,
    polls: sw ? sw.polls : null,
    pollWait: sw ? Math.round(sw.wait.poll / 100) / 10 : null,
    bannerWait: sw ? sw.wait.banner / 1000 : null,
    spinEndToTap: sw && sw.spinEnd && sw.tapAt ? Math.round((sw.tapAt - sw.spinEnd) / 100) / 10 : null,
    // Inside "panel" and "tap": tile tapped -> panel noticed -> Enter button found -> Enter tapped.
    panelDetail: sw && sw.tileTapAt ? {
      tapToPanel: sw.panelSeenAt ? Math.round((sw.panelSeenAt - sw.tileTapAt) / 100) / 10 : null,
      panelToButton: sw.panelSeenAt && sw.buttonAt ? Math.round((sw.buttonAt - sw.panelSeenAt) / 100) / 10 : null,
      buttonToTap: sw.buttonAt && sw.tapAt ? Math.round((sw.tapAt - sw.buttonAt) / 100) / 10 : null,
    } : null,
    events: sw ? sw.events : [],
    shots: sw ? sw.shots : [],
  };
  writeRow(row);
  lastAttemptEnd = Date.now();
  lastPauseAfter = null;
}

// ---- main loop -----------------------------------------------------------
// A giveaway runs 5 minutes. A failed one goes to the back of the queue and is tried again
// RETRY_DELAY later, as long as its push is under RETRY_UNTIL old (and at most MAX_ATTEMPTS).
const MAX_ATTEMPTS = 4;
const RETRY_DELAY = 15000;
const RETRY_UNTIL = 270;
const retryAt = new Map(); // message key -> not before this time
// Results that a retry can't change.
const FINAL = /^skipped: (not following this host|buyers only|.*Only Giveaway|gift card - not eligible)/;
const attempts = new Map(); // message key -> tries so far
let errorStreak = 0;        // consecutive failed rounds
let outageSince = null;     // when the phone stopped being reachable
const OUTAGE_SKIP_MS = 60000; // after an outage longer than this, skip what came in meanwhile
let stopping = false;
function requestStop(how) {
  if (stopping) process.exit(0);
  stopping = true;
  log(`Stopping after the current step... (${how})`);
}
process.on('SIGINT', () => requestStop('Ctrl+C again to quit now'));
// The control panel (panel.js) starts the bot as a child process. Stop there = stop right now,
// even in the middle of a giveaway.
const stopNow = (why) => { log(`Stopped (${why}).`); process.exit(0); };
// Pause (panel): finish the giveaway in progress, then leave the phone alone until Resume.
// WebDriverAgent stays up, so resuming is instant. Giveaways that came in meanwhile are only
// tried if their push is under RESUME_MAX_AGE old; older ones are most likely over.
const RESUME_MAX_AGE = 120;
let paused = false;
let pausedAt = null;
let resumeSkip = false;
let pauseIdle = false;   // paused and really done with the phone (logged once)
process.on('message', (m) => {
  if (m === 'stop') stopNow('Stop pressed in the panel');
  if (m === 'pause' && !paused) {
    paused = true; pausedAt = Date.now(); pauseIdle = false;
    log('Stopping after the current giveaway (Pause pressed in the panel)...');
    if (process.send) process.send({ paused: pausedAt });
  }
  if (m === 'resume' && paused) {
    const secs = Math.round((Date.now() - pausedAt) / 1000);
    log(`Resumed after ${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, '0')}s.`);
    writeRow({ type: 'pause', at: new Date(pausedAt).toISOString(), seconds: secs });
    paused = false; pausedAt = null; resumeSkip = true;
    if (process.send) process.send({ paused: null });
  }
});
process.on('SIGTERM', () => stopNow('terminated'));

// Only one bot at a time: two would fight over the phone.
const LOCK_FILE = path.join(__dirname, 'giveaway-bot.pid');
function takeLock() {
  try {
    const pid = Number(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (pid && pid !== process.pid) { process.kill(pid, 0); return false; } // throws if not running
  } catch {}
  fs.writeFileSync(LOCK_FILE, String(process.pid));
  process.on('exit', () => { try { if (fs.readFileSync(LOCK_FILE, 'utf8') == process.pid) fs.unlinkSync(LOCK_FILE); } catch {} });
  return true;
}

// Connect to the phone; keeps retrying (e.g. WebDriverAgent not running yet) until it works or we stop.
async function connect() {
  for (let i = 0; !stopping; i++) {
    try {
      const via = await wda.pickUrl();
      // Session tied to Bark: reads Bark while it's in front, and whatever app is in front otherwise.
      // (Opening Bark needs the phone unlocked.)
      await wda.unlockWithPasscode();
      await wda.useApp(BARK);
      // Live video never goes idle; don't let WDA wait for that before each command.
      // Also throttle the screen stream (only used by the control page) so it doesn't slow the phone.
      await wda.settings({ waitForIdleTimeout: 0, animationCoolOffTimeout: 0, mjpegServerFramerate: 2, mjpegScalingFactor: 25 });
      log(`Connected via ${via}`);
      return true;
    } catch (e) {
      if (i % 6 === 0) {
        log(i === 0 && /not reachable/.test(e.message)
          ? 'Waiting for WebDriverAgent to start on the iPhone (can take up to a minute)...'
          : `Can't reach the phone yet: ${e.message.slice(0, 120)} (retrying every 10s)`);
        if (/Code=41|Not authorized for performing UI testing/.test(e.message))
          log('   -> WebDriverAgent is running but iOS no longer lets it control the screen. Restart WDA on the Mac '
            + '(wda-keepalive.sh or Xcode Cmd+U); check iPhone Settings > Developer > Enable UI Automation.');
      }
      await wda.sleep(10000);
    }
  }
  return false;
}

(async () => {
  if (!process.env.DRY_RUN && !takeLock()) {
    log('Another giveaway bot is already running - not starting a second one.');
    process.exit(1);
  }
  log(`Giveaway bot started. WDA addresses: ${wda.WDA_URLS.join(', ')}  match: "${MATCH}"`);
  if (!(await connect())) { log('Stopped.'); process.exit(0); }

  if (process.env.DRY_RUN) {
    for (const m of await readBark()) log(`[${m.kind}] ${m.title}  ${m.url.slice(0, 60)}`);
    return;
  }

  // Every start: everything already in Bark counts as done, so only giveaways that arrive after
  // Start are entered (not the ones that came in while the bot was off).
  if (!process.env.BACKLOG) {
    await wda.unlockWithPasscode();
    const existing = await readBark();
    const fresh = existing.filter((m) => !seen.has(m.key)).length;
    existing.forEach((m) => markSeen(m.key));
    log(`Ready: ${existing.length} messages already in Bark are skipped${fresh ? ` (${fresh} arrived while the bot was off)` : ''}. `
      + `Waiting for new giveaways... (delays: open ${DELAY_OPEN.join('-')}s, enter ${DELAY_ENTER.join('-')}s)`);
  }

  while (!stopping) {
    if (paused) {
      if (!pauseIdle) {
        pauseIdle = true;
        log('Paused - the phone is yours.');
      }
      await wda.sleep(500);
      continue;
    }
    try {
      const unlocked = await wda.unlockWithPasscode();
      if (unlocked !== 'already unlocked') log(`Phone was locked -> ${unlocked}`);
      await wda.ensureApp();
      await wda.settings({ waitForIdleTimeout: 0, animationCoolOffTimeout: 0 });
      if (errorStreak) {
        const outage = outageSince ? Date.now() - outageSince : 0;
        log(`Phone reachable again (via ${wda.WDA_URL}) after ${Math.round(outage / 1000)}s.`);
        writeRow({ type: 'outage', at: new Date(outageSince).toISOString(), seconds: Math.round(outage / 100) / 10 });
        errorStreak = 0;
        outageSince = null;
        // After a longer outage, the giveaways that came in meanwhile are mostly over: skip them,
        // like a fresh Start, so new live giveaways don't have to wait behind them.
        if (outage > OUTAGE_SKIP_MS && !process.env.BACKLOG) {
          const existing = await readBark();
          const missed = existing.filter((m) => !seen.has(m.key));
          existing.forEach((m) => markSeen(m.key));
          attempts.clear();
          if (missed.length) log(`   skipped ${missed.length} message(s) that came in during the outage (probably over by now)`);
        }
      }

      const readStart = Date.now();
      const todo = (await readBark()).filter((m) => !seen.has(m.key));
      lastBarkRead = Date.now() - readStart;
      barkReads.push(lastBarkRead);
      if (resumeSkip) {
        // First read after a pause: skip giveaways whose push is too old (or has no send time).
        resumeSkip = false;
        const old = todo.filter((m) => m.kind === 'giveaway' && !((pushDelay(m, Date.now()) ?? Infinity) <= RESUME_MAX_AGE));
        old.forEach((m) => markSeen(m.key));
        if (old.length) log(`   skipped ${old.length} giveaway(s) from during the pause (older than ${RESUME_MAX_AGE}s)`);
        todo.splice(0, todo.length, ...todo.filter((m) => !old.includes(m)));
      }
      for (const m of todo) if (m.kind === 'giveaway' && !firstSeenAt.has(m.key)) firstSeenAt.set(m.key, Date.now());
      // Failed ones wait their turn: anything new goes first.
      const due = todo.filter((m) => !(retryAt.get(m.key) > Date.now()));
      if (due.length) log(`${due.length} new message(s)`);
      for (const msg of due) {
        if (stopping || paused) break;
        if (msg.kind === 'win') {
          // The prize is the push's second line (not for wins seen live, which have none).
          const prize = (msg.key.split('\n').map((l) => l.trim()).filter(Boolean)[1] || '');
          const prizeText = /^Seen live|^https?:/.test(prize) ? '' : prize.replace(/\s*#\d+\s*$/, '');
          log(`🏆 WIN: ${msg.title}${prizeText ? ' · ' + prizeText : ''}  ${msg.url}`);
          markSeen(msg.key);
          continue;
        }
        if (msg.kind === 'ignore') {
          log(`   (ignored: ${msg.title})`);
          markSeen(msg.key);
          continue;
        }
        if (giftOnly() && !isGiftCard(msg)) {
          log(`   (gift cards only: passed over ${msg.title})`);
          writeRow({ type: 'attempt', at: new Date().toISOString(), seller: (/Giveaway — (\S+) 🎁/.exec(msg.title) || [])[1] || null,
            prize: prizeOf(msg) || null, sent: (/Sent (\d\d:\d\d:\d\d)/.exec(msg.key) || [])[1] || null,
            giveaway: (msg.title.match(/#\d+/) || [null])[0], stream: (/\/live\/([0-9a-f-]+)/.exec(msg.url) || [])[1] || null,
            attempt: 1, outcome: 'filtered', reason: 'gift cards only mode is on' });
          markSeen(msg.key);
          continue;
        }
        const attempt = (attempts.get(msg.key) || 0) + 1;
        attempts.set(msg.key, attempt);
        log(`-> ${msg.title}${attempt > 1 ? ` (retry ${attempt - 1})` : ''}`);
        let result;
        try {
          result = await enterGiveaway(msg, attempt);
        } catch (e) {
          // Phone unreachable: not this giveaway's fault. Don't count the attempt; stop the batch
          // and let the outer loop wait for the connection to come back.
          if (/not reachable|fetch failed|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|aborted|timeout/i.test(e.message)) {
            attempts.set(msg.key, attempt - 1);
            throw e;
          }
          result = 'error: ' + e.message.slice(0, 150);
        }
        log(`   ${result}`);
        recordAttempt(msg, attempt, result);
        // Skips/errors are often timing (streams arriving close together): leave them unseen so the
        // next round tries again, up to MAX_ATTEMPTS.
        const failed = /^(skipped|error|unconfirmed)/.test(result);
        if (failed) {
          // Was it really the giveaway, or did the connection drop meanwhile? If the phone isn't
          // reachable, don't count this attempt and wait for the connection instead.
          const reachable = await wda.status().then(() => true, () => false);
          if (!reachable) { attempts.set(msg.key, attempt - 1); throw new Error('WDA not reachable (connection dropped during this giveaway)'); }
        }
        const age = pushDelay(msg, Date.now()) ?? (Date.now() - (firstSeenAt.get(msg.key) || Date.now())) / 1000;
        const giveUp = !failed || FINAL.test(result) || attempt >= MAX_ATTEMPTS || age > RETRY_UNTIL;
        if (giveUp) { markSeen(msg.key); attempts.delete(msg.key); firstSeenAt.delete(msg.key); retryAt.delete(msg.key); }
        else retryAt.set(msg.key, Date.now() + RETRY_DELAY);
        const pauseStart = Date.now();
        await pause(1, 4);
        lastPauseAfter = Date.now() - pauseStart;
      }
      if (!due.length) await (HUMAN ? pause(POLL / 1000 - 1.5, POLL / 1000 + 1.5) : wda.sleep(POLL));
    } catch (e) {
      // Log the first error, then once a minute while it keeps failing (e.g. phone unreachable).
      if (errorStreak % 12 === 0) log('Error: ' + e.message.slice(0, 200) + ' (retrying every 5s)');
      if (!outageSince) outageSince = Date.now();
      errorStreak++;
      await wda.sleep(5000);
    }
  }
  log('Stopped.');
  process.exit(0);
})();
