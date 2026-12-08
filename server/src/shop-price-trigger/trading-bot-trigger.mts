#!/usr/bin/env ts-node
/**
 * trading-bot.ts
 *
 * Long-only bucketed streak strategy with RULE exits (X,Y),
 * duplicate-order prevention, RESUME support, startup reconciliation
 * (cancel only legacy open orders), periodic position watcher,
 * optional Telegram notifications, and colored logs for uPnL.
 *
 * Features:
 *  - Optional stale order cancellation:
 *      --orderTimeoutSec N
 *      If N>0, any open ENTRY/EXIT order older than N seconds is auto-cancelled
 *      so the bot can re-place at a fresh price.
 *
 *  - NEW: Optional entry pause when price is too far above day open:
 *      --pauseBuyAboveOpenPct N
 *      If N>0, the bot will NOT place BUY entry orders when
 *        last > dayOpen * (1 + N/100)
 *      (Exits are NOT affected.)
 */

import * as fs from "fs";
import * as path from "path";
import * as https from "https";
import ibPackage from "@stoqey/ib";
import type { ErrorCode, Contract, OrderState } from "@stoqey/ib";
import { StartTrigger } from './start-trigger.mts';
const { IBApi, EventName } = ibPackage;

// ---------- CLI ----------
function arg(key: string, def?: string) {
  const i = process.argv.indexOf(`--${key}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
function numArg(key: string, def: number) {
  return Number(arg(key, String(def)));
}
function parseBool(s: string | undefined, def: boolean) {
  if (s === undefined) return def;
  const v = s.toLowerCase();
  if (["true", "1", "yes", "y"].includes(v)) return true;
  if (["false", "0", "no", "n"].includes(v)) return false;
  return def;
}

// ---------- Types ----------
type ExitReason = "RULE" | "STOP" | "EOD" | "TAKE";

type TxRecord = {
  symbol: string;
  side: "BUY" | "SELL";
  datetime: string;
  price: number;
  shares: number;
  profit: number;
  profitUSD?: string;
  newCapital: number;
  newCapitalUSD?: string;
  tradeIndex: number;
  reason?: ExitReason;
  day?: string;
};

type TrackedOrder = {
  side: "BUY" | "SELL";
  role: "ENTRY" | "EXIT";
  reason: ExitReason;
  qty: number;
  cumQty: number;
  oca?: string;

  // for timeout cancels
  placedAtMs: number;
};

type BotState = {
  version: number;
  symbol: string;
  equity: number;
  entryPrice: number;
  shares: number; // long only (>= 0)
  tradeCounter: number;
  takeAmt?: number;

  pendingExitQty: number;
  currentOcaGroup: string;

  params: {
    x: number;
    y: number;
    multiple: number;
    bucketMins: number;
    tickSize: number;
    eodClose: boolean;
    tz: string;
    allowUnprofitableRuleExit: boolean;
    orderTimeoutSec: number;
    pauseBuyAboveOpenPct: number; // NEW
  };
};

// ---------- Helpers (terminal title) ----------
function setTerminalTitle(title: string) {
  // Works in many terminals (incl. VS Code integrated terminal in many cases),
  // but not guaranteed depending on shell/profile/settings.
  if (process.stdout.isTTY) {
    process.stdout.write(`\x1b]0;${title}\x07`); // OSC 0 ; title BEL
  }
}

// ---------- Params ----------
const startPriceText = arg('startPrice');
const startDirection = arg('startDirection', 'below')!;
if (startDirection !== 'below' && startDirection !== 'above') throw Error('--startDirection must be below or above');
const startTrigger = new StartTrigger(startPriceText === undefined ? undefined : Number(startPriceText), startDirection);
let positionSnapshotPending = false;
let brokerPositionConfirmed = false;
let brokerPosition = NaN;
let connectionStarted = false;
let liveMarketData = false;
let connectionLost = false;
const legacyOrdersPending = new Set<number>();
function startupReady() {
  return !connectionLost && accountIsAvailable() && brokerPositionConfirmed && !positionSnapshotPending
    && !reconcilingOpenOrders && legacyOrdersPending.size === 0;
}
const symbol = (arg("symbol") || "NVDA").toUpperCase();

// Set terminal title to symbol
setTerminalTitle(`BOT ${symbol}`);

const capital = numArg("capital", 10000);
const multiple = Math.max(1, Math.min(2, numArg("multiple", 1)));
const x = numArg("x", 2);
const y = numArg("y", 2);
const bucketMins = Math.max(0.1, numArg("bucketMins", 1));
const takeAmt = numArg("takeAmt", 0); // 0 = any strictly positive profit

const eodClose = parseBool(arg("eodClose"), false);
const tz = arg("tz", "America/New_York")!;
const txDir = arg("txDir", ".")!;
const tickSize = numArg("tickSize", 0.01);
const allowUnprofitableRuleExit = !!arg("allowUnprofitableRuleExit");

// Stale order timeout (seconds); 0 = disabled
const orderTimeoutSec = Math.max(0, numArg("orderTimeoutSec", 60));

// NEW: pause BUY entries if last is more than N% above day open; 0 = disabled
const pauseBuyAboveOpenPct = Math.max(0, numArg("pauseBuyAboveOpenPct", 0));

// Accept --mode but enforce long-only if passed
const modeArg = (arg("mode", "long") || "long").toLowerCase();
if (modeArg !== "long") throw new Error("--mode must be 'long' (this bot is long-only)");

// IB account & client
const accountFlag = (arg("account", "S") || "S").toUpperCase();
const clientId = numArg("clientId", 22);

// Reset flags
const resetState = parseBool(arg("resetState"), false);
const resetRuns = parseBool(arg("resetRuns"), false);
const resetEquity = parseBool(arg("resetEquity"), false);

// Telegram (optional)
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";

// ---------- Validate ----------
if (!fs.existsSync(txDir)) fs.mkdirSync(txDir, { recursive: true });
if (!(capital > 0)) throw new Error("--capital must be > 0");
if (!(multiple >= 1 && multiple <= 2)) throw new Error("--multiple must be in [1,2]");
if (!(x > 0 && Number.isInteger(x))) throw new Error("--x must be positive integer");
if (!(y > 0 && Number.isInteger(y))) throw new Error("--y must be positive integer");
if (!(tickSize > 0)) throw new Error("--tickSize must be > 0");
if (!Number.isFinite(takeAmt) || takeAmt < 0) throw new Error("--takeAmt must be >= 0");

if (!(pauseBuyAboveOpenPct >= 0 && pauseBuyAboveOpenPct < 100)) {
  throw new Error("--pauseBuyAboveOpenPct must be in [0,100). Use 0 to disable.");
}

// ---------- IB Connection ----------
let ibAccount = "DUH673915";
let ibPort = 7497;
switch (accountFlag) {
  case "P":
    ibAccount = "U7648331";
    ibPort = 7496;
    break;
  case "A":
    ibAccount = "U7914923";
    ibPort = 7496;
    console.log('aaaaa');
    break;
  case "S":
    ibAccount = "DUH673915";
    ibPort = 7497;
    break;
  case "F":
    ibAccount = "U11743275";
    ibPort = 7496;
    break;
  case "I":
    ibAccount = "U6466931";
    ibPort = 7496;
    break;
}
console.log(`🏦 Selected IBKR account flag=${accountFlag} -> account=${ibAccount}, port=${ibPort}, clientId=${clientId}`);

if (!['P', 'A', 'S', 'F', 'I'].includes(accountFlag)) throw Error('Unknown --account alias');
const ib = new IBApi({ host: "127.0.0.1", port: ibPort, clientId });

let managedAccountsSeen: string[] = [];
let managedAccountsChecked = false;

function accountIsAvailable(): boolean {
  // Fail closed until TWS confirms the selected account is available.
  if (!managedAccountsChecked || managedAccountsSeen.length === 0) return false;
  return managedAccountsSeen.includes(ibAccount);
}

// ---------- Files ----------
const stateFile = path.join(txDir, `${symbol}_state.json`);
const txFile = path.join(txDir, `${symbol}_transactions.json`);
const dailyFile = path.join(txDir, `${symbol}_daily_pnl.json`);

// ---------- Live state ----------
let equity = capital;
let inPosition = false;
let entryPrice = 0;
let shares = 0; // long only
let tradeCounter = 0;

let lastPrice = 0;
let bidPrice = 0;
let askPrice = 0;
let prevSamplePrice = 0;
let haveFirstSample = false;

let downStreak = 0;
let upStreak = 0;

let nextOrderId = -1;
let orderPending = false;
let lastOrderTime = 0;
const ORDER_COOLDOWN_MS = 300;

// ENTRY cooldown
const ENTRY_COOLDOWN_MS = 15000;
let lastEntryAttemptMs = 0;

let openEntryOrderId: number | null = null;
const openExitOrderIds = new Set<number>();
let pendingExitQty = 0;
let currentOcaGroup = "";

const orders = new Map<number, TrackedOrder>();

const txLog: TxRecord[] = [];
const dailyAgg = new Map<string, { profit: number; capital: number; lastTs: number }>();

const mktDataTickerId = 9101;

// Position polling
let posBuffer: { symbol: string; pos: number; avgCost: number }[] = [];

// Daily open tracking for % below/above
let currentDayStr = "";
let dayOpenPrice = NaN;

// avoid repeated timeout cancel requests
const timedOutCancelRequested = new Set<number>();

// ---------- Helpers ----------
const ansi = {
  reset: "\x1b[0m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  dim: "\x1b[2m",
};

function colorPnL(v: number): string {
  const s = v.toFixed(2);
  return v >= 0 ? `${ansi.green}${s}${ansi.reset}` : `${ansi.red}${s}${ansi.reset}`;
}

function ibStockContract(sym: string): Contract {
  return { symbol: sym, secType: "STK", exchange: "SMART", currency: "USD" } as Contract;
}

function fmtDay(date: Date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function hhmmss(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
  return `${pad2(get("hour"))}:${pad2(get("minute"))}:${pad2(get("second"))}`;
}

function usd(n: number): string {
  const s = (Number.isFinite(n) ? n : 0).toFixed(2);
  return `$${s}`;
}

// Tick rounding
function roundUpToTick(v: number, tick = tickSize): number {
  const n = Math.ceil((v - 1e-9) / tick);
  return Number((n * tick).toFixed(6));
}
function roundDownToTick(v: number, tick = tickSize): number {
  const n = Math.floor((v + 1e-9) / tick);
  return Number((n * tick).toFixed(6));
}

// % above open right now
function pctAboveOpenNow(last: number): number {
  if (!(dayOpenPrice > 0) || !(last > 0)) return 0;
  return (last / dayOpenPrice - 1) * 100;
}

function writeTxAndDaily() {
  try {
    fs.writeFileSync(txFile, JSON.stringify(txLog, null, 2), "utf8");
  } catch {}
  const rows = Array.from(dailyAgg.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, v]) => ({
      date,
      profit: v.profit,
      profitUSD: usd(v.profit),
      capital: v.capital,
      capitalUSD: usd(v.capital),
    }));
  try {
    fs.writeFileSync(dailyFile, JSON.stringify(rows, null, 2), "utf8");
  } catch {}
}

function saveState() {
  const state: BotState = {
    version: 16,
    symbol,
    equity,
    entryPrice,
    shares,
    tradeCounter,
    takeAmt,
  
    pendingExitQty,
    currentOcaGroup,
    params: {
      x,
      y,
      multiple,
      bucketMins,
      tickSize,
      eodClose,
      tz,
      allowUnprofitableRuleExit,
      orderTimeoutSec,
      pauseBuyAboveOpenPct,
    },
  };
  try {
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");
  } catch {}
}

function loadStateIfAny() {
  if (!fs.existsSync(stateFile)) return;
  try {
    const s: BotState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (s.symbol !== symbol) return;

    equity = resetEquity ? capital : s.equity ?? equity;
    entryPrice = s.entryPrice ?? 0;
    shares = Math.max(0, s.shares ?? 0);
    tradeCounter = s.tradeCounter ?? 0;
    pendingExitQty = s.pendingExitQty ?? 0;
    currentOcaGroup = s.currentOcaGroup ?? "";
    inPosition = shares > 0;

    if (resetRuns) {
      upStreak = 0;
      downStreak = 0;
    }

    console.log(
      `💾 Loaded state: equity=${equity.toFixed(2)} shares=${shares} entry=${(entryPrice || 0).toFixed(
        4
      )} inPosition=${inPosition}`
    );
  } catch (e) {
    console.warn("⚠️ Failed to load state; continuing fresh.", e);
  }
}

function recordFlat(profit: number, price: number, reason: ExitReason, when: Date) {
  equity += profit;
  const iso = when.toISOString();
  const day = fmtDay(when);

  txLog.push({
    symbol,
    side: "SELL",
    datetime: iso,
    price,
    shares,
    profit,
    profitUSD: usd(profit),
    newCapital: equity,
    newCapitalUSD: usd(equity),
    tradeIndex: tradeCounter,
    reason,
    day,
  });

  const ts = Date.parse(iso);
  const prev = dailyAgg.get(day);
  const newProfit = (prev?.profit ?? 0) + profit;
  const cap = !prev || ts >= prev.lastTs ? equity : prev.capital;
  const lastTs = !prev || ts >= prev.lastTs ? ts : prev.lastTs;
  dailyAgg.set(day, { profit: newProfit, capital: cap, lastTs });

  inPosition = false;
  entryPrice = 0;
  shares = 0;
  pendingExitQty = 0;

  Array.from(openExitOrderIds).forEach((id) => {
    try {
      ib.cancelOrder(id);
    } catch {}
  });
  openExitOrderIds.clear();
  currentOcaGroup = "";

  upStreak = 0;
  downStreak = 0;

  writeTxAndDaily();
  saveState();
}

function ensureLongOnly() {
  if (shares < 0) {
    console.error("🚫 SAFETY: negative shares detected; clamping to 0 (long-only).");
    shares = 0;
    inPosition = false;
    pendingExitQty = 0;

    Array.from(openExitOrderIds).forEach((id) => {
      try {
        ib.cancelOrder(id);
      } catch {}
    });
    openExitOrderIds.clear();
    currentOcaGroup = "";

    upStreak = 0;
    downStreak = 0;
    saveState();
  }
}

// LIMIT helper (with ticks)
function chooseSellLimitForLong(bid: number, entry: number, fallback: number): number {
  const minProfitable = entry + tickSize;
  const base = bid > 0 ? bid : fallback;
  const want = Math.max(base, minProfitable);
  return roundDownToTick(want);
}

// Telegram notify (optional)
function notifyTelegram(text: string) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const payload = JSON.stringify({
    chat_id: TELEGRAM_CHAT_ID,
    text,
    disable_web_page_preview: true,
  });
  const opts: https.RequestOptions = {
    hostname: "api.telegram.org",
    path: `/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
  };
  const req = https.request(opts, (res) => {
    res.on("data", () => {});
  });
  req.on("error", () => {});
  req.write(payload);
  req.end();
}

// ---------- Timers ----------
function startBucketTimer() {
  const intervalMs = Math.max(1000, Math.round(bucketMins * 60_000));
  console.log(`⏱️  Bucket timer: every ${bucketMins} min(s)`);

  const tick = () => {
    const now = new Date();
    if (lastPrice <= 0) {
      console.log(`[${hhmmss(now)}] ${symbol} (bucket) no price yet; skipping sample`);
      return;
    }

    const sample = lastPrice;
    if (!startupReady() || (!inPosition && !startTrigger.active)) {
      haveFirstSample = false; downStreak = 0; upStreak = 0;
      return;
    }
    if (!haveFirstSample) {
      haveFirstSample = true;
      prevSamplePrice = sample;
      console.log(`[${hhmmss(now)}] ${symbol} (bucket) init sample=${sample.toFixed(4)} | holding=${inPosition ? shares : 0}`);
      return;
    }

    // Update streaks
    if (sample < prevSamplePrice) {
      downStreak += 1;
      upStreak = 0;
    } else if (sample > prevSamplePrice) {
      upStreak += 1;
      downStreak = 0;
    } else {
      upStreak = 0;
      downStreak = 0;
    }

    const arrow = sample > prevSamplePrice ? "▲" : sample < prevSamplePrice ? "▼" : "=";
    const uPnL = inPosition ? (sample - entryPrice) * shares : 0;
    const extra = inPosition ? ` | entry=${entryPrice.toFixed(4)} | uPnL=${colorPnL(uPnL)} | pendingExitQty=${pendingExitQty}` : "";

    console.log(
      `[${hhmmss(now)}] ${symbol} (bucket) sampled=${sample.toFixed(4)} ${arrow} `
        + `(down=${downStreak}, up=${upStreak}) | holding=${inPosition ? shares : 0}${extra}`
    );

    if (inPosition) maybeExitOnSample(sample).catch(() => {});
    if (!inPosition) maybeEnterOnSample(sample).catch(() => {});

    prevSamplePrice = sample;
  };

  setInterval(tick, intervalMs);
}

// cancel stale orders so bot can re-place
function startOrderTimeoutWatcher() {
  if (orderTimeoutSec <= 0) {
    console.log("⏳ Order timeout watcher disabled (--orderTimeoutSec=0).");
    return;
  }
  console.log(`⏳ Order timeout watcher ON: cancel orders older than ${orderTimeoutSec}s.`);

  const intervalMs = 1000;
  setInterval(() => {
    const nowMs = Date.now();
    const timeoutMs = orderTimeoutSec * 1000;

    const maybeCancel = (orderId: number) => {
      const meta = orders.get(orderId);
      if (!meta) return;
      if (timedOutCancelRequested.has(orderId)) return;

      const ageMs = nowMs - meta.placedAtMs;
      if (ageMs < timeoutMs) return;

      timedOutCancelRequested.add(orderId);
      try {
        ib.cancelOrder(orderId);
        console.log(
          `⌛️ Order timed out -> cancel id=${orderId} (${meta.role} ${meta.side}) age=${(ageMs / 1000).toFixed(1)}s`
        );
        notifyTelegram(`⌛️ Cancelled timed-out order ${symbol} id=${orderId} (${meta.role} ${meta.side})`);
      } catch (e) {
        console.log(`⌛️ Timeout cancel failed id=${orderId}:`, e);
      }
    };

    if (openEntryOrderId !== null) maybeCancel(openEntryOrderId);
    for (const id of Array.from(openExitOrderIds)) maybeCancel(id);
  }, intervalMs);
}

// ---------- Duplicate-order prevention ----------
function hasOutstandingOrders(): boolean {
  if (openEntryOrderId !== null) return true;
  if (openExitOrderIds.size > 0) return true;
  const now = Date.now();
  if (orderPending && now - lastOrderTime < ORDER_COOLDOWN_MS) return true;
  return false;
}

function placeOrderSafe(
  contract: Contract,
  order: any,
  side: "BUY" | "SELL",
  role: "ENTRY" | "EXIT",
  reason: ExitReason,
  qty: number,
  oca?: string
): number {
  if (nextOrderId < 0) throw new Error("nextValidId not received yet");
  if (hasOutstandingOrders()) {
    console.log("⏳ Skipping order: outstanding order or cooldown");
    return -1;
  }

  const orderId = nextOrderId++;
  order.orderId = orderId;

  if (oca) {
    order.ocaGroup = oca;
    order.ocaType = 1;
  }

  orders.set(orderId, {
    side,
    role,
    reason,
    qty,
    cumQty: 0,
    oca,
    placedAtMs: Date.now(),
  });

  if (role === "ENTRY") openEntryOrderId = orderId;
  else openExitOrderIds.add(orderId);

  // CRITICAL: explicitly route every order to the selected account.
  // Without this, IBKR/TWS can use its default allocation account, often the P account.
  order.account = ibAccount;

  if (!accountIsAvailable()) {
    console.error(
      `🚫 Account routing blocked: selected account ${ibAccount} is not in managed accounts: ` +
        `${managedAccountsSeen.join(", ") || "<none>"}`
    );
    orders.delete(orderId);
    if (role === "ENTRY") openEntryOrderId = null;
    else openExitOrderIds.delete(orderId);
    return -1;
  }

  orderPending = true;
  lastOrderTime = Date.now();

  console.log(
    `📨 Placing order id=${orderId} action=${order.action} qty=${order.totalQuantity} ` +
      `${symbol} account=${order.account} role=${role} reason=${reason}`
  );

  ib.placeOrder(orderId, contract, order);
  return orderId;
}

// ---------- Strategy: ENTRY (long-only) ----------
async function maybeEnterOnSample(samplePrice: number) {
  if (!startupReady() || !startTrigger.active || brokerPosition !== 0) return;
  if (inPosition) return;

  if (hasOutstandingOrders()) {
    console.log("➤ NO ENTRY: outstanding order present");
    return;
  }

  const nowMs = Date.now();
  if (nowMs - lastEntryAttemptMs < ENTRY_COOLDOWN_MS) {
    const msLeft = ENTRY_COOLDOWN_MS - (nowMs - lastEntryAttemptMs);
    console.log(`⏳ ENTRY COOLDOWN: skipping entry, ${Math.ceil(msLeft / 1000)}s remaining`);
    return;
  }

  // NEW: pause BUY entries if last is too far above today's open
  if (pauseBuyAboveOpenPct > 0 && dayOpenPrice > 0) {
    const above = pctAboveOpenNow(samplePrice);
    if (above > pauseBuyAboveOpenPct) {
      console.log(
        `🛑 ENTRY PAUSED: last is +${above.toFixed(3)}% above open (limit=${pauseBuyAboveOpenPct}%) `
          + `| last=${samplePrice.toFixed(4)} open=${dayOpenPrice.toFixed(4)}`
      );
      // optional:
      // notifyTelegram(`🛑 ENTRY PAUSED ${symbol}: +${above.toFixed(2)}% above open > ${pauseBuyAboveOpenPct}%`);
      return;
    }
  }

  // LONG entry when downStreak >= x
  if (downStreak >= x) {
    const lmt = roundUpToTick(samplePrice);
    const positionValue = equity * multiple;
    const qty = Math.floor(positionValue / lmt);

    if (qty <= 0) {
      console.log(`➤ NO ENTRY (size=0) | lmt=${lmt.toFixed(4)} | equity=${equity}`);
      return;
    }

    const order: any = {
      action: "BUY",
      totalQuantity: qty,
      orderType: "LMT",
      lmtPrice: lmt,
      tif: "DAY",
      transmit: true,
    };

    const oid = placeOrderSafe(ibStockContract(symbol), order, "BUY", "ENTRY", "RULE", qty);
    if (oid < 0) return;

    lastEntryAttemptMs = nowMs;
    upStreak = 0;
    downStreak = 0;

    console.log(`🟢 BUY LMT ORDER id=${oid} ${qty} ${symbol} @ ${lmt.toFixed(4)} | downStreak>=${x}`);
    notifyTelegram(`🟢 BUY LMT ${symbol} qty=${qty} @ ${lmt.toFixed(2)} | downStreak>=${x}`);
    saveState();
  }
}

// ---------- Strategy: EXIT (long-only) ----------
async function maybeExitOnSample(samplePrice: number) {
  if (!startupReady()) return;
  if (!inPosition || shares <= 0 || entryPrice <= 0) return;
  if (upStreak < y) return;
  // Use the executable selling side, not LAST, for the profit threshold.
  // Without a BID, do not assume that the sample price is executable.
  if (!(bidPrice > 0)) {
    console.log(`✋ SELL WAIT: no BID available (upStreak=${upStreak}/${y})`);
    return;
  }
  const lmt = roundDownToTick(bidPrice);
  const pnlNow = (lmt - entryPrice) * shares;
  if (!(pnlNow > 0 && pnlNow >= takeAmt)) {
    console.log(`✋ SELL WAIT: upStreak=${upStreak}/${y} BID=${usd(bidPrice)} ` +
      `limit=${usd(lmt)} profit=${usd(pnlNow)} takeAmt=${usd(takeAmt)}`);
    return;
  }
  if (hasOutstandingOrders()) {
    console.log(`⏳ SELL SIGNAL: profit=${usd(pnlNow)} >= takeAmt=${usd(takeAmt)}, ` +
      `but an outstanding order is being managed`);
    return;
  }
  const qtyToExit = Math.max(0, shares - pendingExitQty);
  if (qtyToExit <= 0) return;
  if (!currentOcaGroup) currentOcaGroup = `POS_${symbol}_${Date.now()}`;
  const order: any = {
    action: "SELL", totalQuantity: qtyToExit, orderType: "LMT", lmtPrice: lmt,
    tif: "DAY", transmit: true, ocaGroup: currentOcaGroup, ocaType: 1,
  };
  const oid = placeOrderSafe(
    ibStockContract(symbol), order, "SELL", "EXIT", "RULE", qtyToExit, currentOcaGroup
  );
  if (oid < 0) return;
  pendingExitQty += qtyToExit;
  console.log(`↘️ SELL TRIGGERED id=${oid} ${qtyToExit} ${symbol} @ ${lmt.toFixed(4)} ` +
    `| upStreak=${upStreak}/${y} profit=${usd(pnlNow)} takeAmt=${usd(takeAmt)}`);
  notifyTelegram(`↘️ SELL ${symbol} qty=${qtyToExit} @ ${lmt.toFixed(4)} ` +
    `| profit=${usd(pnlNow)} takeAmt=${usd(takeAmt)}`);
  saveState();
}

// ---------- Position polling / reconciliation ----------
function pollPositionsOnce() {
  if (positionSnapshotPending || connectionLost) return;
  positionSnapshotPending = true;
  posBuffer = [];
  ib.reqPositions();
}
function startPositionWatcher(intervalMs = 10_000) {
  setInterval(() => {
    try {
      pollPositionsOnce();
    } catch {}
  }, intervalMs);
  try {
    pollPositionsOnce();
  } catch {}
}

// ---------- main ----------
main().catch((e) => {
  console.error(e);
  process.exit(1);
});

async function main() {
  if (resetState) {
    try {
      if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
    } catch {}
    try {
      if (fs.existsSync(txFile)) fs.unlinkSync(txFile);
    } catch {}
    try {
      if (fs.existsSync(dailyFile)) fs.unlinkSync(dailyFile);
    } catch {}
    console.log("🧹 resetState: cleared state and logs on disk.");
  }

  loadStateIfAny();

  // Startup logs
  if (pauseBuyAboveOpenPct > 0) {
    console.log(`🛑 Entry pause ON: no BUY when last > open by ${pauseBuyAboveOpenPct}%`);
  } else {
    console.log("🟢 Entry pause OFF");
  }

  console.log(`Exit config: upStreak>=${y}, profit>0, profit>=takeAmt=${usd(takeAmt)}`);
  ib.on(EventName.error, (err: Error, code: ErrorCode, reqId: number) => {
    console.error(`❌ IB Error ${err?.message} code=${code} reqId=${reqId}`);
  });

  ib.on("managedAccounts" as any, (accounts: string) => {
    managedAccountsChecked = true;
    managedAccountsSeen = String(accounts || "")
      .split(",")
      .map((a) => a.trim())
      .filter(Boolean);

    console.log(`🏦 Managed accounts exposed by TWS/Gateway: ${managedAccountsSeen.join(", ") || "<none>"}`);

    if (!managedAccountsSeen.includes(ibAccount)) {
      console.error(
        `🚫 WARNING: selected account ${ibAccount} is NOT exposed by this TWS/Gateway session. ` +
          `Orders will be blocked until you connect to a session that exposes this account.`
      );
    } else {
      console.log(`✅ Account routing confirmed: ${ibAccount} is available.`);
    }
  });

  ib.on(EventName.nextValidId, (oid) => {
    nextOrderId = Math.max(nextOrderId, oid);
    if (connectionStarted) return;
    connectionStarted = true;
    firstLocalOrderIdStart = oid;
    console.log(`✅ Connected. nextValidId = ${oid} (startup reconciliation ON) | selected account=${ibAccount}`);

    try {
      // Ask TWS/Gateway which accounts this API session can actually route to.
      (ib as any).reqManagedAccts();
    } catch (e) {
      console.warn("⚠️ Could not request managed accounts; continuing but explicit order.account routing remains enabled.", e);
    }

    ib.reqMktData(mktDataTickerId, ibStockContract(symbol), startPriceText === undefined ? "" : "233", false, false);

    beginOpenOrderReconciliation();
    requestPositionsAndAdopt();
    startPositionWatcher(10_000);

    startOrderTimeoutWatcher();
    startBucketTimer();
  });

  // Startup reconciliation: cancel legacy open orders for this symbol only
  ib.on(EventName.openOrder, (orderId: number, contract: Contract, _order: any, _orderState: OrderState) => {
    if ((contract?.symbol || "").toUpperCase() !== symbol) return;
    if (_order?.account !== ibAccount) return;
    if (!reconcilingOpenOrders) return;
    if (firstLocalOrderIdStart >= 0 && orderId >= firstLocalOrderIdStart) return;
    if (cancelledOnce.has(orderId)) return;

    cancelledOnce.add(orderId);
    legacyOrdersPending.add(orderId);
    try {
      ib.cancelOrder(orderId);
      console.log(`🧹 Cancelled legacy open order id=${orderId} ${symbol}`);
    } catch (e) {
      console.log(`🧹 Cancel attempt failed id=${orderId}:`, e);
    }
  });

  ib.on("openOrderEnd" as any, () => {
    if (reconcilingOpenOrders) {
      reconcilingOpenOrders = false;
      console.log("✅ Open-order reconciliation complete; normal trading resumed.");
    }
  });

  // Positions snapshot
  ib.on(EventName.position, (_account, contract, pos, avgCost) => {
    if (_account !== ibAccount) return;
    const sym = (contract?.symbol || "").toUpperCase();
    if (sym) posBuffer.push({ symbol: sym, pos, avgCost: Number(avgCost) || 0 });
  });

  ib.on("positionEnd" as any, () => {
    if (!positionSnapshotPending) return;
    positionSnapshotPending = false;
    brokerPositionConfirmed = true;
    const row = posBuffer.find((r) => r.symbol === symbol);
    const exchangeSaysPosRaw = row?.pos ?? 0;
    brokerPosition = Number(exchangeSaysPosRaw);
    if (!Number.isFinite(brokerPosition) || brokerPosition < 0) {
      connectionLost = true;
      console.error('HALTED: unexpected short/invalid broker position; inspect broker manually.');
      return;
    }
    const exchangeSaysPos = Math.max(0, exchangeSaysPosRaw); // clamp >=0
    const exchangeAvgCost = row?.avgCost ?? 0;

    if (inPosition && exchangeSaysPos === 0) {
      console.log(`🧹 Detected external flat for ${symbol}. Clearing local state.`);

      Array.from(openExitOrderIds).forEach((id) => {
        try {
          ib.cancelOrder(id);
        } catch {}
      });
      openExitOrderIds.clear();
      pendingExitQty = 0;
      currentOcaGroup = "";

      inPosition = false;
      shares = 0;
      entryPrice = 0;

      txLog.push({
        symbol,
        side: "SELL",
        datetime: new Date().toISOString(),
        price: lastPrice || 0,
        shares: 0,
        profit: 0,
        profitUSD: usd(0),
        newCapital: equity,
        newCapitalUSD: usd(equity),
        tradeIndex: tradeCounter,
        reason: "RULE",
      });

      upStreak = 0;
      downStreak = 0;
      writeTxAndDaily();
      saveState();
      return;
    }

    if (!inPosition && exchangeSaysPos > 0) {
      inPosition = true;
      shares = exchangeSaysPos;
      entryPrice = exchangeAvgCost || entryPrice;
      pendingExitQty = 0;
      openEntryOrderId = null;
      openExitOrderIds.clear();
      currentOcaGroup = `POS_${symbol}_${Date.now()}`;

      console.log(`🧭 Adopted live position: shares=${shares}, entry=${entryPrice.toFixed(4)}`);
      notifyTelegram(`🧭 Adopted ${symbol} position: shares=${shares}, entry=${entryPrice.toFixed(4)}`);
      saveState();
    }

    if (inPosition && exchangeSaysPos > 0 && exchangeSaysPos !== shares) {
      console.log(`🔄 External position change: ${shares} → ${exchangeSaysPos}. Syncing.`);
      shares = exchangeSaysPos;
      if (exchangeAvgCost > 0) entryPrice = exchangeAvgCost;

      pendingExitQty = 0;
      openExitOrderIds.clear();
      currentOcaGroup = `POS_${symbol}_${Date.now()}`;
      saveState();
    }

    ensureLongOnly();
  });

  // Order status / fills
  ib.on(EventName.orderStatus, (orderId, status, filled, remaining, avgFillPrice) => {
    if (legacyOrdersPending.has(orderId) && ['Cancelled','ApiCancelled','Filled','Inactive'].includes(status)) {
      legacyOrdersPending.delete(orderId);
      pollPositionsOnce();
    }
    const meta = orders.get(orderId);
    if (!meta) return;

    if (typeof filled === "number") meta.cumQty = filled;
    // A partial fill must be reconciled before any further order is possible.
    if (filled > 0 && remaining > 0) {
      connectionLost = true;
      console.error('HALTED: partial fill; manage the remaining order in TWS and restart after reconciliation.');
    }

    if (status === "Cancelled" || status === "ApiCancelled") {
      timedOutCancelRequested.delete(orderId);

      if (orderId === openEntryOrderId) openEntryOrderId = null;
      if (openExitOrderIds.has(orderId)) openExitOrderIds.delete(orderId);

      if (meta.role === "EXIT") {
        const unfilled = Math.max(0, meta.qty - (meta.cumQty || 0));
        pendingExitQty = Math.max(0, pendingExitQty - unfilled);
      }

      orders.delete(orderId);
      orderPending = false;
      saveState();
      try {
        pollPositionsOnce();
      } catch {}
      return;
    }

    if (status === "Filled" || (remaining === 0 && filled > 0)) {
      timedOutCancelRequested.delete(orderId);

      if (orderId === openEntryOrderId) openEntryOrderId = null;
      if (openExitOrderIds.has(orderId)) openExitOrderIds.delete(orderId);

      orderPending = false;

      if (meta.role === "ENTRY") {
        tradeCounter += 1;
        inPosition = true;
        entryPrice = avgFillPrice;
        shares = meta.qty;

        console.log(`🟢 BUY FILLED id=${orderId} ${shares} ${symbol} @ ${entryPrice.toFixed(4)}`);
        notifyTelegram(`🟢 BUY FILLED ${symbol} qty=${shares} @ ${entryPrice.toFixed(4)}`);

        pendingExitQty = 0;
        openExitOrderIds.clear();
        currentOcaGroup = `POS_${symbol}_${Date.now()}`;

        upStreak = 0;
        downStreak = 0;

        txLog.push({
          symbol,
          side: "BUY",
          datetime: new Date().toISOString(),
          price: entryPrice,
          shares,
          profit: 0,
          profitUSD: usd(0),
          newCapital: equity,
          newCapitalUSD: usd(equity),
          tradeIndex: tradeCounter,
          reason: meta.reason,
        });

        ensureLongOnly();
        saveState();
      } else {
        const exitQty = meta.qty;
        const exitPrice = avgFillPrice;
        pendingExitQty = Math.max(0, pendingExitQty - exitQty);

        const realized = exitQty * (exitPrice - entryPrice);
        shares -= exitQty;

        ensureLongOnly();

        if (shares === 0) {
          recordFlat(realized, exitPrice, meta.reason, new Date());
          console.log(
            `✅ SELL FILLED id=${orderId} ALL ${symbol} @ ${exitPrice.toFixed(4)} | reason=${meta.reason} | P&L=${colorPnL(
              realized
            )} | equity=${equity.toFixed(2)}`
          );
          notifyTelegram(`✅ SELL FILLED ${symbol} ALL @ ${exitPrice.toFixed(4)} | P&L=${usd(realized)} | equity=${usd(equity)}`);
        } else {
          equity += realized;
          console.log(
            `✅ PARTIAL SELL id=${orderId} ${exitQty} ${symbol} @ ${exitPrice.toFixed(4)} | reason=${meta.reason} | Realized=${colorPnL(
              realized
            )} | equity=${equity.toFixed(2)} | remaining=${Math.abs(shares)}`
          );
          notifyTelegram(
            `✅ PARTIAL SELL ${symbol} qty=${exitQty} @ ${exitPrice.toFixed(4)} | Realized=${usd(realized)} | equity=${usd(equity)} | rem=${Math.abs(shares)}`
          );
          saveState();
        }
      }

      orders.delete(orderId);
      try {
        pollPositionsOnce();
      } catch {}
      return;
    }
  });

  if (startPriceText !== undefined) console.log(
    `⏳ Start trigger: ${symbol} ${startDirection === 'below' ? '<=' : '>='} ${startTrigger.price}; waiting for confirmed flat position and fresh live trade.`);
  ib.on('disconnected' as any, () => {
    connectionLost = true;
    brokerPositionConfirmed = false;
    console.error('HALTED: disconnected; restart to reconcile before trading.');
  });
  ib.on('marketDataType' as any, (id: number, type: number) => {
    if (id === mktDataTickerId) liveMarketData = type === 1;
  });
  ib.on('tickString' as any, (id: number, field: number, value: string) => {
    if (id !== mktDataTickerId || field !== 48 || !liveMarketData) return;
    const parts = value.split(';');
    const price = Number(parts[0]), timestamp = Number(parts[2]);
    if (startTrigger.observe(price, timestamp, Date.now(), startupReady() && !hasOutstandingOrders(), brokerPosition)) {
      haveFirstSample = false; downStreak = 0; upStreak = 0; prevSamplePrice = 0;
      console.log(`🟢 Start trigger reached: ${symbol} trade=${price}; X/Y strategy activated (no order placed by trigger).`);
    }
  });
  // Ticks
  ib.on(EventName.tickPrice, async (tickerId, field, price) => {
    if (tickerId !== mktDataTickerId) return;
    if (!(price > 0)) return;

    if (field === 1) bidPrice = price;
    else if (field === 2) askPrice = price;
    else if (field === 4) {
      lastPrice = price;

      const now = new Date();
      const t = hhmmss(now);

      const dayStr = fmtDay(now);
      if (!currentDayStr || dayStr !== currentDayStr || !isFinite(dayOpenPrice)) {
        currentDayStr = dayStr;
        dayOpenPrice = lastPrice;
        console.log(`[${t}] ${symbol} NEW DAY OPEN set to ${dayOpenPrice.toFixed(4)} (day=${currentDayStr})`);
      }

      const pctFromOpen = dayOpenPrice > 0 ? (lastPrice / dayOpenPrice - 1) * 100 : 0;
      const pctBelowOpen = Math.max(0, -pctFromOpen);
      const pctAboveOpen = Math.max(0, pctFromOpen);

      const uPnL = inPosition ? (lastPrice - entryPrice) * shares : 0;

      console.log(
        `[${t}] ${symbol} bid=${bidPrice ? bidPrice.toFixed(4) : "0"} ask=${askPrice ? askPrice.toFixed(4) : "0"} last=${lastPrice.toFixed(4)} `
          + `| open=${dayOpenPrice.toFixed(4)} | belowOpen=${pctBelowOpen.toFixed(3)}% | aboveOpen=${pctAboveOpen.toFixed(3)}% `
          + `| holding=${inPosition ? shares : 0}`
          + (inPosition
            ? ` | entry=${entryPrice.toFixed(4)} | uPnL=${colorPnL(uPnL)} | pendingExitQty=${pendingExitQty} | entryOrd=${openEntryOrderId ?? "none"} | exitOrds=${openExitOrderIds.size}`
            : "")
          + ` | streaks(d=${downStreak},u=${upStreak})`
      );
    }
  });

  try {
    await ib.connect();
  } catch (e) {
    console.error("IB connect error:", e);
  }

  const persist = () => {
    try {
      writeTxAndDaily();
    } catch {}
    try {
      saveState();
    } catch {}
    try {
      ib.disconnect();
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", persist);
  process.on("SIGTERM", persist);
}

// ---------- Startup reconciliation helpers ----------
let reconcilingOpenOrders = false;
let firstLocalOrderIdStart = -1;
const cancelledOnce = new Set<number>();

function beginOpenOrderReconciliation() {
  reconcilingOpenOrders = true;
  cancelledOnce.clear();
  ib.reqOpenOrders();
}
function requestPositionsAndAdopt() {
  pollPositionsOnce();
}
