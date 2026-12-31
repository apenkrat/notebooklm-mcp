// Paper-trading bot on the IBD 50 list. Fake money only: no broker connection.
// Usage:
//   node bot.js --once            run one cycle now (respects market hours)
//   node bot.js --once --force    run one cycle now even if the market is closed
//   node bot.js                   run hourly, one cycle each hour during market hours
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const FILES = {
  state: path.join(DIR, 'state.json'),
  trades: path.join(DIR, 'trades.csv'),
  equity: path.join(DIR, 'equity.csv'),
  skipped: path.join(DIR, 'skipped.csv'),
  log: path.join(DIR, 'bot.log'),
  stopFlag: path.join(DIR, 'STOP.flag'),
};

// Universe is read from universe.txt (one ticker per line, # for comments)
const TICKERS = fs.readFileSync(path.join(DIR, 'universe.txt'), 'utf8')
  .split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'));
const PARALLEL_PAGES = 4;
const BENCH = 'SPY';

const CFG = {
  startEquity: 10000,
  riskPerTrade: 0.005,   // risk 0.5% of equity per trade (distance to stop)
  stopPct: 0.05,         // stop 5% below entry
  targetPct: 0.10,       // take profit 10% above entry
  maxPosPct: 0.20,       // no single position above 20% of equity
  maxOpen: 4,            // at most 4 open positions
  nearHighPct: 3,        // entry only if within 3% of 52-week high
  dailyLockPct: 0.01,    // no new entries after a 1% loss on the day
  costPct: 0.001,        // 0.1% cost per side
};

const TRADE_HDR = 'time,side,ticker,qty,price,pnl,reason';
const EQUITY_HDR = 'time,equity,cash,open_positions,spy_price';
const SKIP_HDR = 'time,ticker,reason';

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  fs.appendFileSync(FILES.log, line + '\n');
}

function appendCsv(file, header, row) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, header + '\n');
  fs.appendFileSync(file, row.map(v => (v == null ? '' : String(v).replace(/,/g, ';'))).join(',') + '\n');
}

function etParts(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d);
  const o = {};
  for (const p of parts) o[p.type] = p.value;
  if (o.hour === '24') o.hour = '00';
  return o;
}

function marketOpen() {
  const o = etParts();
  if (o.weekday === 'Sat' || o.weekday === 'Sun') return false;
  const m = (+o.hour) * 60 + (+o.minute);
  return m >= 570 && m < 960; // 9:30 to 16:00 ET
}

// Last decimal number in a string, e.g. "-1.29" or "60.99"
function lastNum(s) {
  const m = (s || '').match(/[-+]?[\d,]+\.\d+/g);
  return m ? parseFloat(m[m.length - 1].replace(/,/g, '')) : null;
}
function intNum(s) {
  const m = (s || '').match(/[\d,]+/);
  return m ? parseInt(m[0].replace(/,/g, ''), 10) : null;
}

async function fetchQuote(page, t) {
  await page.goto(`https://finance.yahoo.com/quote/${t}/`, { timeout: 30000, waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="qsp-price"]', { timeout: 20000 });
  await page.waitForTimeout(1500);
  const r = await page.evaluate(() => {
    const q = s => { const e = document.querySelector(s); return e ? e.textContent : null; };
    const L = document.body.innerText.split('\n').map(s => s.trim()).filter(Boolean);
    const after = lab => {
      const i = L.findIndex(l => l === lab || l.startsWith(lab + ' '));
      return i >= 0 ? (L[i] === lab ? L[i + 1] : L[i].slice(lab.length).trim()) : null;
    };
    return {
      price: q('[data-testid="qsp-price"]'), change: q('[data-testid="qsp-price-change"]'),
      prevClose: after('Previous Close'), volume: after('Volume'), avgVolume: after('Avg. Volume'),
      w52: after('52 Week Range'), asof: (L.find(l => /^As of/.test(l)) || null),
    };
  });
  const price = lastNum(r.price);
  const change = lastNum(r.change);
  if (price == null || change == null) throw new Error('price not found');
  const prev = price - change;
  const w = (r.w52 || '').split(' - ').map(x => lastNum(x));
  return {
    price,
    dayPct: prev ? (change / prev) * 100 : 0,
    lo: w[0], hi: w[1],
    volume: intNum(r.volume), avgVolume: intNum(r.avgVolume),
    asof: r.asof,
  };
}

function loadState() {
  if (fs.existsSync(FILES.state)) return JSON.parse(fs.readFileSync(FILES.state, 'utf8'));
  return { cash: CFG.startEquity, positions: {}, lastPrice: {}, day: null, dayStart: null, benchStart: null };
}

async function cycle({ force = false } = {}) {
  if (fs.existsSync(FILES.stopFlag)) { log('STOP.flag present; not trading'); return; }
  if (!force && !marketOpen()) { log('Market closed; skipping cycle'); return; }

  const state = loadState();
  const stamp = new Date().toISOString();
  const et = etParts();
  const today = `${et.year}-${et.month}-${et.day}`;

  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const quotes = {};
  const queue = [...TICKERS, BENCH];
  const worker = async () => {
    const page = await browser.newPage();
    while (queue.length) {
      const t = queue.shift();
      try {
        quotes[t] = await fetchQuote(page, t);
        state.lastPrice[t] = quotes[t].price;
      } catch (e) {
        log(`quote failed ${t}: ${e.message.split('\n')[0]}`);
      }
    }
    await page.close();
  };
  await Promise.all(Array.from({ length: PARALLEL_PAGES }, worker));
  await browser.close();

  const skip = (t, reason) => appendCsv(FILES.skipped, SKIP_HDR, [stamp, t, reason]);
  const mtm = () => state.cash + Object.values(state.positions)
    .reduce((s, p) => s + p.qty * (state.lastPrice[p.ticker] ?? p.entry), 0);

  if (state.day !== today) { state.day = today; state.dayStart = mtm(); log(`New trading day ${today}; start equity ${state.dayStart.toFixed(2)}`); }

  // 1. Exits: stop-loss or take-profit, checked against this hour's price
  for (const [t, p] of Object.entries(state.positions)) {
    const q = quotes[t];
    if (!q) continue;
    let reason = null;
    if (q.price <= p.stop) reason = 'stop';
    else if (q.price >= p.target) reason = 'target';
    if (!reason) continue;
    const proceeds = p.qty * q.price * (1 - CFG.costPct);
    const pnl = proceeds - p.qty * p.buyPrice;
    state.cash += proceeds;
    delete state.positions[t];
    appendCsv(FILES.trades, TRADE_HDR, [stamp, 'SELL', t, p.qty, q.price.toFixed(2), pnl.toFixed(2), reason]);
    log(`SELL ${t} ${p.qty} @ ${q.price} (${reason}) pnl ${pnl.toFixed(2)}`);
  }

  // 2. Entries: up on the day, within 3% of 52-week high, risk and position limits
  const locked = mtm() <= state.dayStart * (1 - CFG.dailyLockPct);
  if (locked) log('Daily loss lock hit; no new entries today');
  const cands = [];
  for (const t of TICKERS) {
    const q = quotes[t];
    if (!q) { skip(t, 'no quote'); continue; }
    if (state.positions[t]) { skip(t, 'already holding'); continue; }
    if (!(q.dayPct > 0)) { skip(t, 'not up on the day'); continue; }
    if (!q.hi) { skip(t, 'no 52-week high data'); continue; }
    const dist = (q.price - q.hi) / q.hi * 100;
    if (dist < -CFG.nearHighPct) { skip(t, `${dist.toFixed(1)}% below 52-week high`); continue; }
    cands.push({ t, q, dist });
  }
  cands.sort((a, b) => b.dist - a.dist); // closest to the high first
  for (const c of cands) {
    if (locked) { skip(c.t, 'daily loss lock'); continue; }
    if (Object.keys(state.positions).length >= CFG.maxOpen) { skip(c.t, 'max open positions'); continue; }
    const equity = mtm();
    const buyPrice = c.q.price * (1 + CFG.costPct);
    const qty = Math.floor(Math.min(
      CFG.riskPerTrade * equity / (c.q.price * CFG.stopPct),
      CFG.maxPosPct * equity / c.q.price,
      state.cash / buyPrice,
    ));
    if (qty < 1) { skip(c.t, 'size below 1 share or no cash'); continue; }
    state.cash -= qty * buyPrice;
    state.positions[c.t] = {
      ticker: c.t, qty, entry: c.q.price, buyPrice,
      stop: c.q.price * (1 - CFG.stopPct), target: c.q.price * (1 + CFG.targetPct), time: stamp,
    };
    appendCsv(FILES.trades, TRADE_HDR, [stamp, 'BUY', c.t, qty, c.q.price.toFixed(2), '', 'signal']);
    log(`BUY ${c.t} ${qty} @ ${c.q.price} (${c.dist.toFixed(1)}% from high, day ${c.q.dayPct.toFixed(2)}%)`);
  }

  // 3. Mark to market and record
  const eq = mtm();
  if (state.benchStart == null && quotes[BENCH]) state.benchStart = quotes[BENCH].price;
  const benchRet = state.benchStart && quotes[BENCH] ? (quotes[BENCH].price / state.benchStart - 1) * 100 : null;
  const n = Object.keys(state.positions).length;
  appendCsv(FILES.equity, EQUITY_HDR, [stamp, eq.toFixed(2), state.cash.toFixed(2), n, quotes[BENCH] ? quotes[BENCH].price : '']);
  log(`Equity $${eq.toFixed(2)} (${((eq / CFG.startEquity - 1) * 100).toFixed(2)}% since start) | SPY since first run ${benchRet == null ? 'n/a' : benchRet.toFixed(2) + '%'} | open ${n}`);
  state.lastRun = stamp;
  fs.writeFileSync(FILES.state, JSON.stringify(state, null, 2));
}

(async () => {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  if (args.includes('--once')) { await cycle({ force }); return; }
  for (;;) {
    const now = Date.now();
    const next = Math.ceil((now + 1) / 3600000) * 3600000 + 60000; // one minute past each hour
    await new Promise(r => setTimeout(r, next - now));
    try { await cycle({}); } catch (e) { log(`cycle error: ${e.message}`); }
  }
})();
