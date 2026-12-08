// Control panel for the giveaway bot: start/stop it and see its status from anywhere via Tailscale.
// Usage: node panel.js   then open http://<this PC's Tailscale IP>:3100 on your phone.
// Only listens on localhost and this PC's Tailscale address(es), so it's not reachable from the
// local network or the internet - only from your own Tailscale devices.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork, spawn, execSync } = require('child_process');

const PORT = Number(process.env.PANEL_PORT || 3100);
const DIR = __dirname;
const LOG_FILE = path.join(DIR, 'giveaway-log.txt');
const LOCK_FILE = path.join(DIR, 'giveaway-bot.pid');

const readFirstLine = (f) => { try { return fs.readFileSync(path.join(DIR, f), 'utf8').trim().split(/\r?\n/)[0]; } catch { return ''; } };
const WDA_URLS = [readFirstLine('phone-ip.txt'), readFirstLine('tailscale-ip.txt')]
  .filter(Boolean).map((ip) => `http://${ip}:8100`);

// ---- bot process ------------------------------------------------------------
let child = null;      // bot started by this panel
let startedAt = null;
let lastExit = null;   // why the bot last stopped: { code, at, output }
const BOT_OUT = path.join(DIR, 'bot-out.txt'); // the bot's console output, incl. crashes

function lockedPid() {
  try {
    const pid = Number(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (pid) { process.kill(pid, 0); return pid; }
  } catch {}
  return null;
}

// ---- WebDriverAgent (Mac only) -------------------------------------------------
// On the Mac the panel starts WebDriverAgent (wda-keepalive.sh) together with the bot and stops it
// again afterwards, so nothing runs on the iPhone while the bot is off: no "Automation Running"
// banner and no "passcode for XCTest" prompts when you unlock your phone.
// MANAGE_WDA=0 turns this off (e.g. if you start WDA yourself).
const MANAGE_WDA = process.platform === 'darwin' && process.env.MANAGE_WDA !== '0'
  && fs.existsSync(path.join(DIR, 'wda-keepalive.sh'));
const WDA_OUT = path.join(DIR, 'wda-out.txt');
let wdaChild = null;

function startWda() {
  if (!MANAGE_WDA) return;
  if (wdaChild) {
    // Still shutting down from a Stop a moment ago: start again once it is gone, or the new
    // bot would wait forever for a WebDriverAgent that is switching off.
    if (wdaChild.stopping && !wdaChild.restartQueued) {
      wdaChild.restartQueued = true;
      wdaChild.once('exit', () => { if (child) startWda(); });
    }
    return;
  }
  // Leftovers from an earlier run (e.g. a closed Terminal window) would block the new start.
  try { execSync('pkill -f "xcodebuild.*wda-derived"', { stdio: 'ignore' }); } catch {}
  const out = fs.openSync(WDA_OUT, 'w');
  wdaChild = spawn('/bin/bash', [path.join(DIR, 'wda-keepalive.sh')], {
    cwd: DIR,
    env: { ...process.env, WDA_DIR: process.env.WDA_DIR || path.join(os.homedir(), 'WebDriverAgent') },
    stdio: ['ignore', out, out],
  });
  wdaChild.on('exit', () => { wdaChild = null; fs.closeSync(out); });
}

function stopWda() {
  if (!wdaChild) return;
  wdaChild.stopping = true;
  wdaChild.kill('SIGTERM'); // wda-keepalive.sh stops xcodebuild (and so WDA on the iPhone) on SIGTERM
}

// ---- Renew signature (Mac only) ---------------------------------------------------
// With a free Apple ID the WebDriverAgent signature expires after 7 days. Renewing = stop
// everything, throw away the old build, start again: wda-keepalive.sh then builds and signs
// WebDriverAgent afresh (-allowProvisioningUpdates). Works best with the iPhone on a cable, unlocked.
const DERIVED = path.join(process.env.TMPDIR || '/tmp', 'wda-derived'); // same path as wda-keepalive.sh
const XCB_LOG = path.join(process.env.TMPDIR || '/tmp', 'wda-keepalive.log'); // xcodebuild output
let renewing = false;

async function renewSignature() {
  if (!MANAGE_WDA) return 'only possible on the Mac (where WebDriverAgent is built)';
  if (renewing) return 'already renewing';
  renewing = true;
  try {
    // Kill this bot only. Checking `child` when the timer fires would hit the new bot that
    // startBot() below has started by then, and stop the renewal's own restart.
    const old = child;
    if (old) { try { old.send('stop'); } catch {} setTimeout(() => { if (child === old) old.kill('SIGKILL'); }, 2000); }
    stopWda();
    for (let i = 0; i < 30 && (child || wdaChild); i++) await new Promise((r) => setTimeout(r, 500));
    try { execSync('pkill -f "xcodebuild.*wda-derived"', { stdio: 'ignore' }); } catch {}
    fs.rmSync(DERIVED, { recursive: true, force: true });
    fs.appendFileSync(path.join(DIR, 'wda-history.log'), `===== ${new Date().toISOString()} RENEW: old build removed, rebuilding\n`);
    const r = startBot();
    return r.startsWith('started')
      ? 'renewing: building and signing WebDriverAgent afresh (1-3 minutes, keep the iPhone unlocked, preferably on a cable). Watch the WebDriverAgent log.'
      : 'old build removed, but starting failed: ' + r;
  } finally {
    renewing = false;
  }
}

// Signs that the signature expired / the app isn't trusted, from xcodebuild's output.
const SIGNING_PROBLEM = /expired|no longer valid|provisioning profile|not been explicitly trusted|untrusted developer|invalid code signature|code ?sign|0xe8008012|0xe800801c|0xe8008016|unable to launch|failed to install/i;
function signingProblem() {
  // Per file, only look at what came after the last successful start: an old error that was
  // followed by a working start doesn't count.
  for (const [f, okMark] of [[XCB_LOG, /ServerURLHere/], [path.join(DIR, 'wda-history.log'), /started OK|RENEW/]]) {
    let lines = [];
    try { lines = fs.readFileSync(f, 'utf8').split(/\r?\n/).slice(-300); } catch { continue; }
    const lastOk = lines.map((l) => okMark.test(l)).lastIndexOf(true);
    const hit = lines.slice(lastOk + 1).reverse().find((l) => SIGNING_PROBLEM.test(l));
    if (hit) return hit.trim().slice(0, 200);
  }
  return null;
}

// Also stop WDA when the panel itself stops.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { stopWda(); setTimeout(() => process.exit(0), 1500); });
process.on('exit', () => { if (wdaChild) wdaChild.kill('SIGTERM'); });

let pausedSince = null; // set while the bot is paused from the panel
function pauseBot(on) {
  if (!child) return 'not running (or started outside the panel)';
  if (on && pausedSince) return 'already paused';
  if (!on && !pausedSince) return 'not paused';
  child.send(on ? 'pause' : 'resume');
  return on ? 'pausing: the current giveaway is finished first, then the phone is yours' : 'resumed';
}

const MODE_FILE = path.join(DIR, 'bot-mode.json');
const giftOnly = () => { try { return !!JSON.parse(fs.readFileSync(MODE_FILE, 'utf8')).giftOnly; } catch { return false; } };

function startBot() {
  if (child || lockedPid()) return 'already running';
  if (!WDA_URLS.length) return 'cannot start: phone-ip.txt / tailscale-ip.txt missing';
  startWda();
  const out = fs.openSync(BOT_OUT, 'w');
  try {
    child = fork(path.join(DIR, 'giveaway-bot.js'), [], {
      cwd: DIR,
      env: { ...process.env, WDA_URL: WDA_URLS.join(','), MATCH: process.env.MATCH || 'Giveaway' },
      stdio: ['ignore', out, out, 'ipc'], // console output (incl. crash messages) -> bot-out.txt
    });
  } catch (e) {
    fs.closeSync(out);
    return 'failed to start: ' + e.message;
  }
  startedAt = Date.now();
  pausedSince = null;
  child.on('message', (m) => { if (m && 'paused' in m) pausedSince = m.paused; });
  lastExit = null;
  child.on('error', (e) => { lastExit = { code: null, at: Date.now(), output: 'spawn error: ' + e.message }; });
  const self = child;
  child.on('exit', (code, signal) => {
    fs.closeSync(out);
    // A bot that exits after a newer one has started (Renew) must not clear or stop the new one.
    if (child !== self) return;
    let output = '';
    try { output = fs.readFileSync(BOT_OUT, 'utf8').trim().split(/\r?\n/).slice(-8).join('\n'); } catch {}
    lastExit = { code: code ?? signal, at: Date.now(), output };
    child = null; startedAt = null; pausedSince = null;
    stopWda(); // bot is done: switch WebDriverAgent off too
  });
  return MANAGE_WDA ? 'started (WebDriverAgent is starting on the iPhone, can take up to a minute)' : 'started';
}

function stopBot() {
  if (child) {
    const c = child;
    try { c.send('stop'); } catch {}
    // If it doesn't exit within 2s (e.g. stuck in a call to the phone), end it hard.
    setTimeout(() => { if (child === c) c.kill('SIGKILL'); }, 2000);
    return 'stopped (WebDriverAgent is switching off)';
  }
  const pid = lockedPid();
  if (pid) { process.kill(pid); stopWda(); return 'stopped (it was started outside the panel)'; }
  if (wdaChild) { stopWda(); return 'WebDriverAgent switched off'; }
  return 'not running';
}

// ---- status ---------------------------------------------------------------------
async function phoneStatus() {
  for (const url of WDA_URLS) {
    try {
      const s = await fetch(url + '/status', { signal: AbortSignal.timeout(4000) }).then((r) => r.json());
      if (!s.value?.ready) continue;
      const locked = await fetch(url + '/wda/locked', { signal: AbortSignal.timeout(4000) })
        .then((r) => r.json()).then((j) => j.value).catch(() => null);
      return { reachable: true, via: url.includes('//100.') ? 'Tailscale' : 'home Wi-Fi', url, locked };
    } catch {}
  }
  return { reachable: false };
}

// WebDriverAgent's own output + its stop history (why it stopped), for diagnosing from the panel.
function wdaLog() {
  const tail = (f, n) => { try { return fs.readFileSync(path.join(DIR, f), 'utf8').split(/\r?\n/).filter(Boolean).slice(-n); } catch { return []; } };
  return [...tail('wda-out.txt', 10), ...tail('wda-history.log', 20).map((l) => '[history] ' + l)];
}

// Every win in the log, newest first: when, who, which giveaway and (when known) the prize.
// Older wins were logged without the prize; it is looked up in the remembered Bark messages.
function winsList(lines) {
  // From the remembered Bark messages: prizes of wins (pushes from the purchases tab carry it)
  // and of giveaways, to fill in wins that were only "seen live in the stream".
  const prizeByUrl = new Map();   // win push url -> prize
  const gaByUrl = new Map();      // stream url -> [{ sent: 'HH:MM:SS', num, prize }]
  const gaBySellerNum = new Map(); // 'seller #n' -> prize
  const clean = (p) => p.replace(/\s*#\d+\s*$/, '').trim();
  try {
    for (const k of JSON.parse(fs.readFileSync(path.join(DIR, 'giveaway-seen.json'), 'utf8'))) {
      const parts = k.split('\n').map((l) => l.trim()).filter(Boolean);
      const url = (k.match(/https:\/\/www\.whatnot\.com\/\S+/) || [])[0];
      if (!url || !parts[1]) continue;
      if (/You won/.test(parts[0])) {
        if (!/^Seen live|^https?:/.test(parts[1])) prizeByUrl.set(url, clean(parts[1]));
        continue;
      }
      const seller = (/Giveaway — (\S+) 🎁/.exec(parts[0]) || [])[1];
      const num = (parts[1].match(/#\d+/) || [])[0];
      if (!seller || !num) continue;
      gaBySellerNum.set(`${seller} ${num}`, clean(parts[1]));
      const sent = (/Sent (\d\d:\d\d:\d\d)/.exec(k) || [])[1];
      if (sent) { if (!gaByUrl.has(url)) gaByUrl.set(url, []); gaByUrl.get(url).push({ sent, num, prize: clean(parts[1]) }); }
    }
  } catch {}
  const out = [];
  let day = null;
  const lastTry = new Map(); // seller -> '#n' of the bot's latest attempt on that seller
  for (const l of lines) {
    const mk = /^=== (\d{4}-\d\d-\d\d) ===$/.exec(l);
    if (mk) { day = mk[1]; continue; }
    const tr = /-> 🎁 Giveaway — (\S+) 🎁 (#\d+)/.exec(l);
    if (tr) { lastTry.set(tr[1], tr[2]); continue; }
    if (!/WIN:/.test(l)) continue;
    const time = (/^\[([^\]]+)\]/.exec(l) || [])[1] || '';
    const seller = (/You won — (.+?)!/.exec(l) || [])[1] || null;
    let num = (/🏆\s+(#\d+)/.exec(l) || [])[1] || null;
    const url = (l.match(/https:\/\/www\.whatnot\.com\/\S+/) || [])[0] || '';
    let prize = (/ · (.+?)\s{2}https?:/.exec(l) || [])[1] || prizeByUrl.get(url) || null;
    let guessed = false;
    if (!prize && url) {
      // Seen live: the giveaway announced last on that stream before the win is the one drawn.
      const cands = (gaByUrl.get(url) || []).filter((g) => g.sent <= time).sort((a, b) => (a.sent < b.sent ? -1 : 1));
      const g = cands[cands.length - 1];
      if (g) { prize = g.prize; num = num || g.num; guessed = true; }
    }
    if (!prize && seller && lastTry.has(seller)) {
      const n = lastTry.get(seller), p = gaBySellerNum.get(`${seller} ${n}`);
      if (p) { prize = p; num = num || n; guessed = true; }
    }
    out.push({ day, time, seller, num, prize, guessed });
  }
  return out.reverse().slice(0, 300);
}

function logTail() {
  let lines = [];
  try { lines = fs.readFileSync(LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean); } catch {}
  // Stats since the last bot start.
  const lastStart = lines.map((l) => l.includes('Giveaway bot started')).lastIndexOf(true);
  const run = lastStart >= 0 ? lines.slice(lastStart) : [];
  const count = (re) => run.filter((l) => re.test(l)).length;
  // Wins and entries per day, from the "=== YYYY-MM-DD ===" markers the bot writes. Lines from
  // before the first marker have no known date and are left out.
  const perDay = new Map();
  let day = null;
  for (const l of lines) {
    const m = /^=== (\d{4}-\d\d-\d\d) ===$/.exec(l);
    if (m) { day = m[1]; if (!perDay.has(day)) perDay.set(day, { date: day, wins: 0, entered: 0 }); continue; }
    if (!day) continue;
    if (/WIN:/.test(l)) perDay.get(day).wins++;
    else if (/ENTERED/.test(l)) perDay.get(day).entered++;
  }
  return {
    lines: lines.filter((l) => !l.startsWith('=== ')).slice(-60),
    days: [...perDay.values()].slice(-31),
    wins: winsList(lines),
    extras: extras(lines, run),
    stats: { entered: count(/ENTERED/), already: count(/already entered/), skipped: count(/\b(skipped|unconfirmed):/), wins: count(/WIN:/) },
  };
}

// Everything the panel's extra cards show, read from the same log in one pass.
function extras(lines, run) {
  const today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
  const sellers = new Map(), hours = Array(24).fill(0);
  let day = null, seller = null, lastWin = null, current = null;
  const todayLines = [];
  for (const l of lines) {
    const mk = /^=== (\d{4}-\d\d-\d\d) ===$/.exec(l);
    if (mk) { day = mk[1]; continue; }
    if (day === today) todayLines.push(l);
    const time = (/^\[([^\]]+)\]/.exec(l) || [])[1];
    const g = /-> 🎁 Giveaway — (\S+) 🎁/.exec(l);
    if (g) {
      seller = g[1];
      const s = sellers.get(seller) || { seller, giveaways: 0, entered: 0, wins: 0 };
      s.giveaways++; sellers.set(seller, s);
      current = { seller, label: l.replace(/^.*🎁 Giveaway — \S+ 🎁\s*/, ''), time, day };
      continue;
    }
    if (/ENTERED|already entered|\b(skipped|unconfirmed):|Stopped|Giveaway bot started/.test(l)) {
      if (/ENTERED/.test(l) && seller && sellers.has(seller)) sellers.get(seller).entered++;
      current = null;
    }
    const w = /WIN:.*You won — (.+?)!/.exec(l);
    if (w) {
      const s = sellers.get(w[1]) || { seller: w[1], giveaways: 0, entered: 0, wins: 0 };
      s.wins++; sellers.set(w[1], s);
      lastWin = { seller: w[1], time, day };
      const h = Number((time || '').split(':')[0]);
      if (h >= 0 && h < 24) hours[h]++;
    }
  }
  // health: today when the log has dates, otherwise since the last start
  const scope = todayLines.length ? todayLines : run;
  const durations = scope.map((l) => /ENTERED (\d+(?:\.\d+)?)s/.exec(l)).filter(Boolean).map((m) => Number(m[1]));
  const failed = scope.filter((l) => /\b(skipped|unconfirmed):/.test(l)).length;
  const reconnects = scope.filter((l) => /Phone reachable again/.test(l)).length;
  return {
    lastWin,
    now: current,
    topSellers: [...sellers.values()].filter((s) => s.wins).sort((a, b) => b.wins - a.wins || a.giveaways - b.giveaways).slice(0, 5),
    winHours: hours,
    health: {
      scope: todayLines.length ? 'today' : 'since start',
      okRate: durations.length + failed ? durations.length / (durations.length + failed) : null,
      avgEntry: durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null,
      recent: durations.slice(-24),
      reconnects,
    },
  };
}

async function status() {
  const pid = child?.pid || lockedPid();
  return {
    bot: { running: !!pid, pid, byPanel: !!child, since: startedAt, paused: pausedSince, lastExit },
    wda: { managed: MANAGE_WDA, running: !!wdaChild, log: wdaLog(), signingProblem: MANAGE_WDA ? signingProblem() : null },
    phone: await phoneStatus(),
    ...logTail(),
  };
}

// For the combined control panel (served by the watcher, which proxies here): the attempt in
// progress, today's attempts from attempts.jsonl and today's wins.
function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function feed() {
  const today = localDay();
  let current = null;
  try {
    const c = JSON.parse(fs.readFileSync(path.join(DIR, 'current-attempt.json'), 'utf8'));
    // Only while the bot runs, and a finished attempt only for a few seconds (the panel animates it).
    const age = Date.now() - new Date(c.at).getTime();
    if ((child?.pid || lockedPid()) && (!c.done || age < 6000)) current = c;
  } catch {}
  const attempts = [];
  try {
    const lines = fs.readFileSync(path.join(DIR, 'attempts.jsonl'), 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      let r; try { r = JSON.parse(lines[i]); } catch { continue; }
      if (r.type !== 'attempt') continue;
      const d = localDay(new Date(r.at));
      if (d < today) break;
      if (d !== today) continue;
      attempts.push({ at: r.at, seller: r.seller, prize: r.prize || null, giveaway: r.giveaway, stream: r.stream,
        attempt: r.attempt, outcome: r.outcome, reason: r.reason, total: r.total, steps: r.steps,
        spinWait: r.spinWait, sent: r.sent || null, shots: (r.shots || []).map((x) => ({ tag: x.tag, file: x.file })) });
    }
  } catch {}
  let lines = [];
  try { lines = fs.readFileSync(LOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean); } catch {}
  const wins = winsList(lines).filter((w) => w.day === today);
  const month = today.slice(0, 7);
  return { today, current, attempts: attempts.reverse(), wins,
    winsMonth: winsList(lines).filter((w) => (w.day || '').startsWith(month)).length,
    running: !!(child?.pid || lockedPid()), paused: pausedSince, giftOnly: giftOnly() };
}

// ---- http ----------------------------------------------------------------------
// Read on every request, so a new panel design shows up on reload without restarting the panel
// (a restart would also stop the bot and WebDriverAgent).
const PAGE = path.join(DIR, 'public', 'panel.html');

async function handler(req, res) {
  const send = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(obj));
  try {
    if (req.method === 'GET' && req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(fs.readFileSync(PAGE));
    if (req.method === 'GET' && req.url === '/api/status') return send(200, await status());
    if (req.method === 'GET' && req.url.startsWith('/api/feed')) return send(200, feed());
    // Debug screenshots of an attempt, for the control panel (file names only, no paths).
    const dm = /^\/api\/debug\/([\w.-]+\.(?:jpg|png))$/.exec(req.url);
    if (req.method === 'GET' && dm) {
      const f = path.join(DIR, 'debug', dm[1]);
      if (!fs.existsSync(f)) return send(404, { error: 'not found' });
      return res.writeHead(200, { 'Content-Type': dm[1].endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'max-age=86400' }).end(fs.readFileSync(f));
    }
    if (req.method === 'POST' && req.url === '/api/start') return send(200, { result: startBot() });
    if (req.method === 'POST' && req.url === '/api/stop') return send(200, { result: stopBot() });
    // "Gift cards only": the bot reads bot-mode.json every round, so this applies at once.
    if (req.method === 'POST' && req.url === '/api/mode') {
      const body = await new Promise((ok) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => ok(b)); });
      let giftOnly = false; try { giftOnly = !!JSON.parse(body || '{}').giftOnly; } catch {}
      fs.writeFileSync(MODE_FILE, JSON.stringify({ giftOnly }));
      return send(200, { result: giftOnly ? 'gift cards only: other giveaways are passed over' : 'all giveaways again', giftOnly });
    }
    if (req.method === 'POST' && req.url === '/api/pause') return send(200, { result: pauseBot(true) });
    if (req.method === 'POST' && req.url === '/api/resume') return send(200, { result: pauseBot(false) });
    // WebDriverAgent alone, for a bot running on the other machine (the PC can't start it:
    // that needs Xcode). Stop only switches it off when no bot runs here.
    if (req.method === 'POST' && req.url === '/api/wda/start') {
      if (!MANAGE_WDA) return send(400, { error: 'this machine cannot start WebDriverAgent' });
      const was = !!wdaChild; startWda();
      return send(200, { result: was ? 'WebDriverAgent already running' : 'starting WebDriverAgent' });
    }
    // The PC asks this when the phone stayed unreachable although WebDriverAgent "runs" here.
    if (req.method === 'POST' && req.url === '/api/wda/restart') {
      if (!MANAGE_WDA) return send(400, { error: 'this machine cannot start WebDriverAgent' });
      if (!wdaChild) { startWda(); return send(200, { result: 'starting WebDriverAgent' }); }
      const old = wdaChild; old.restartQueued = true; old.once('exit', () => startWda()); stopWda();
      return send(200, { result: 'restarting WebDriverAgent' });
    }
    if (req.method === 'POST' && req.url === '/api/wda/stop') {
      if (child?.pid || lockedPid()) return send(200, { result: 'a bot runs here, WebDriverAgent stays on' });
      stopWda(); return send(200, { result: 'WebDriverAgent switched off' });
    }
    if (req.method === 'POST' && req.url === '/api/renew') return send(200, { result: await renewSignature() });
    send(404, { error: 'not found' });
  } catch (e) {
    send(500, { error: e.message });
  }
}

// Listen on localhost + every Tailscale address (100.64.0.0/10) of this machine.
const isTailscale = (ip) => { const [a, b] = ip.split('.').map(Number); return a === 100 && b >= 64 && b <= 127; };
const addrs = ['127.0.0.1', ...Object.values(os.networkInterfaces()).flat()
  .filter((i) => i && i.family === 'IPv4' && isTailscale(i.address)).map((i) => i.address)];

for (const host of addrs) {
  http.createServer(handler).listen(PORT, host, () => console.log(`Giveaway panel: http://${host}:${PORT}`));
}
if (addrs.length === 1) console.log('Note: no Tailscale address found on this PC - panel only reachable locally.');
console.log(`Phone addresses: ${WDA_URLS.join(', ') || '(none - add phone-ip.txt / tailscale-ip.txt)'}`);
