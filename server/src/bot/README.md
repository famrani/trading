# IBKR long-only streak bot

This replaces the submitted timer-based bot with a durable, single-working-order state machine. It uses `@stoqey/ib` 1.6.12 and Node.js 24, with `.mts` extensions so there is no CommonJS/import.meta conflict. It does not connect to IB until you run `bot.mts`. Tests use no brokerage connection.

## Start in observation mode

```bash
npm ci
npm test
npm run typecheck

node bot.mts \
  --account s --symbol SHOP --clientId 41 \
  --capital 392000 --x 4 --y 5 --stopLossPct 2 \
  --commission 1 --execute false --txDir ./state
```

The `s` alias selects your paper account DUH673915 on port 7497. Aliases are case-insensitive. Explicit IB account IDs are also accepted. Your earlier account IDs are intentionally not hard-coded. `--execute false` is the default: connects, reconciles, observes quotes and prints/logs proposed entries but sends no orders and does not simulate fills.

After checking observation logs and TWS paper settings, enable actual orders in the paper account with the same command and `--execute true`. Paper trading requires a paper account and its actual port (TWS commonly 7497, Gateway commonly 4002). The bot requires the account to appear in `managedAccounts` before any order. Live-account submission additionally requires explicit `--allowLive true`; port numbers do not prove paper/live mode. No live or paper orders have been placed by this deliverable's tests.

Run one bot per account and symbol, using distinct client IDs for different instances. Use only one host and one state directory per account/symbol. Do not use another bot, manual trades, or another TWS login to trade the same account/symbol concurrently. A local lock cannot coordinate other machines or users. Independent account activity can race an API snapshot; no application can promise zero shorts if other actors also sell the same shares.

## Strategy

- Compare *completed minute closes*: X consecutive lower closes to enter; Y consecutive higher closes to request a profitable exit. Flat closes reset streaks. This is not a comparison with each candle's opening price.
- Build each one-minute bar from twelve contiguous IB five-second real-time `TRADES` bars, RTH only. A partially observed or missing minute cannot count. A restart warms up from new bars; no historical signal is replayed. Streaks reset across sessions and actual fills.
- Entry uses a DAY buy limit at fresh ask, whole shares only. Size is limited by both the strategy's allocated cash and the broker's available USD funds, with a 2% cash reserve by default. No leverage (`multiple`) or pyramiding. This differs from fractional-share/all-capital backtests.
- A normal exit uses a DAY sell limit strictly above entry cost, estimated buy/sell commissions and `minProfit`, submitted only with a fresh bid at or above that limit. A signal expires after 10 seconds. Limits may remain unfilled; cancellation does not mean completion.
- During the final regular-session minute, ignore Y and request that profitable limit exit. Use broker `liquidHours` and its timezone, including early closes. Never assume the exact closing price in advance. A losing position carries overnight.
- `--stopLossPct 2` means a fixed 2% stop threshold below cost per remaining share, including estimated entry fees (0 disables it). It triggers on a fresh bid during RTH. If another bot order is working, request its cancellation first and wait for confirmed cancellation plus full reconciliation. Then submit one market sell for the confirmed remaining shares. It may fill below the threshold, especially after an overnight gap.

**The stop is synthetic/local, not a resting broker stop. It does not protect you during application, machine, market-data, or IB connection outages, or while a cancellation remains unresolved.** This choice avoids overlapping protective and profit sell orders; it is a material trade-off. Do not treat it as an exchange-guaranteed loss cap.

The strategy uses bid/ask and genuine fills rather than future OHLC highs or assumed next-open fills. Live/paper results will not reproduce the backtest exactly. Historical optimal X/Y/stops are not a forecast.

## Duplicate-order and short-position safeguards

1. Create an exclusive lock in `~/.ibkr-streak-locks/ACCOUNT-SYMBOL.lock`, independent of `txDir` and client ID. A second local process cannot start. Stale locks are never automatically stolen.
2. Persist a new order reservation and the next order ID with file and directory fsync **before** calling `placeOrder`. Unknown submission outcome retains the reservation. No blind retries.
3. Exactly one unresolved order per symbol. No overlapping BUY, profit SELL and stop SELL. PendingCancel still occupies the slot.
4. Track partial executions individually, deduplicate persistent execution IDs, charge the configured estimate once per executed order. Repeated orderStatus events never book fills again. Trade corrections halt instead of being double-counted.
5. Before a new order, receive complete position, all-open-order, execution and funds snapshots; account and conId must match. Snapshot position must equal execution-derived ledger quantity. Execution changes during a snapshot force another reconciliation.
6. BUY requires both confirmed broker and ledger quantity to be exactly zero. SELL is whole shares, no greater than BOTH confirmed broker and ledger quantity. Negative broker holdings halt; they are never silently clamped to zero.
7. Release an order only after terminal confirmation, execution accounting, and a fresh snapshot that no longer lists it. Full executed quantity can itself establish Filled even when orderStatus is missing. An absent unconfirmed order stays uncertain.
8. Foreign/untracked orders in the selected account/symbol block trading. The program does not cancel unrelated orders and never calls global cancel.
9. All placed orders include the exact account and unique orderRef. Order IDs advance past every observed broker ID. Restart uses the persisted ledger and IDs.
10. Disconnects, ownership mismatches, rejected orders, state write failures and ambiguous states stop submissions. There is no automatic reconnect/resubmit loop.

These reduce specific duplicate-order and oversell failure modes. They are not a guarantee against exchange/broker errors, other trading applications, or missing permissions. A dedicated account/strategy allocation and exclusive control of the symbol are assumptions of the design.

## State, fees and logs

`--txDir ./state` creates `state/ACCOUNT/SYMBOL/state.json` plus append-only `events.jsonl`. The state is a new schema; it does not read or overwrite the old `SYMBOL_state.json`. Preserve it and use the same path on every restart. A new bot starts with a flat ledger. If TWS already holds shares, it intentionally blocks rather than adopting a possibly unrelated position. No automatic migration, reset or liquidation is performed. Arrange an unambiguous flat start in paper trading; for migration of real holdings use a separately reviewed migration, not manual quantity edits.

`capital` is the strategy's initial allocation, not a command to spend the account's entire balance. Persisted cash takes precedence on restart. Changing `--capital` does not reset it. Broker executions adjust cash/holdings and estimated fees; no locally invented transaction is used to explain manual position changes.

`--commission 1` is an **estimate per order that receives any fill**, not a verified IB fee cap. Actual commissionReport messages are logged separately. Actual broker commission/fees can exceed the estimate, so a nominally profitable limit exit can still be net negative on the broker statement. Budget with an adequate estimate or minProfit buffer. Partial-filled orders cancelled/replaced can incur another commission.

The broker returns only a limited execution-history window. Persisted execution history is therefore required for reliable resume; lost state cannot be rebuilt automatically from current positions. State and audit logs contain account/trading information; keep private backups. Disk failures are fatal.

## Options

| Option | Default / meaning |
|---|---|
| `account` | Required alias P/A/S/F/I or explicit account identifier |
| `symbol` | Required stock symbol |
| `x`, `y` | 4, 5; positive integers |
| `stopLossPct` | 0 disables; fixed percentage below cost |
| `capital` | 10000 initial strategy allocation |
| `commission` | 1 estimated USD/order with fills |
| `minProfit` | 0 USD above estimated total costs |
| `clientId` | 41; positive unique API client ID |
| `host`, `port` | 127.0.0.1; port selected by account mapping (explicit --port overrides) |
| `execute` | false; observation-only until true |
| `allowLive` | false; required in addition to execute for non-DU accounts |
| `txDir` | ./ibkr-state |
| `tickSize` | 0.01; must meet contract minimum |
| `orderTimeoutSec` | 60, minimum 5; cancels ordinary working orders, not market stop exits |
| `cashReservePct` | 2; percentage reserved from available allocation |
| `primaryExchange`, `conId` | Optional disambiguation for contract lookup |
| `clearHalt` | false; explicit recovery flag; does not clear positions, fills or reservations |

Legacy flags `multiple`, `bucketMins`, `resetState`, `allowUnprofitableRuleExit`, `eodClose`, `takeAmt`, Telegram environment variables and `pauseBuyAboveOpenPct` are not carried over. Unknown options error rather than silently changing behavior. Use `minProfit` instead of `takeAmt`; profitable final-minute exits are part of this strategy. No notifications are sent externally.

## Shutdown and recovery

Ctrl-C blocks new orders, requests cancellation of owned working orders, waits up to 15 seconds, then disconnects and releases the local lock. It does not liquidate holdings or erase uncertain reservations. A second signal does not bypass the reservation. Market orders can fill while cancellation is in progress. There is no stop protection after shutdown.

After a crash the stale lock intentionally remains. First confirm the old PID/process is gone, inspect all account/symbol orders and executions in TWS, and retain state/logs. Remove only that account-symbol lock when certain no old instance remains. Never delete all locks or state as a convenience. A malformed state or another host trading the same symbol requires manual investigation.

After a benign disconnect, restart the same account/client/state with `--clearHalt true` only after inspection. This clears the halt text, not order reservations; all snapshot barriers still apply. A reservation absent from broker open orders without terminal evidence cannot be safely retried. The bot stays NOT READY. Resolve missing execution/terminal history with broker records and a reviewed recovery; this package intentionally has no force-reset command.

TWS/API prerequisites: API enabled, correct socket port, API order permission if execute=true, valid market-data subscriptions, live data type, USD AvailableFunds reported for the selected account, and access to all open orders. No delayed-data fallback. Non-USD base accounts are not supported by the current funds gate. Read-only API mode can be used for observation.

## Validation delivered

- 20 deterministic unit tests: reservation durability, duplicate signals/status/fills, partial fills, cancel/fill races, oversell rejection, restart persistence, execution corrections, capital sizing, contiguous minute bars and early-close/DST calendar parsing.
- Offline fake-TWS adapter test: full real adapter event path with partial BUY, duplicate executions, pending cancel, confirmed cancellation, exactly-sized stop SELL, no second sell or short. All network and broker methods are replaced before import. It cannot submit a real order.
- TypeScript typecheck against pinned @stoqey/ib.
- No real TWS/Gateway paper or live session has been exercised here. Verify actual order/account/data callbacks and restart scenarios in your paper account before considering live use. There is no claim of production or broker certification.

## Primary references

- https://ib.stoqey.com/docs/ib/concepts/orders
- https://stoqey.github.io/ib-doc/classes/IBApi.html
- https://interactivebrokers.github.io/tws-api/order_submission.html (legacy IB API reference; documents duplicate/missing orderStatus callbacks and execution tracking)

## Your account aliases

| Flag (case-insensitive) | Resolved account | Default port |
|---|---|---:|
| P | U7648331 | 7496 |
| A | U7914923 | 7496 |
| S | DUH673915 | 7497 |
| F | U11743275 | 7496 |
| I | U6466931 | 7496 |

No default alias: an explicit --account remains required. Unknown aliases fail; they never fall back to a different account. --port overrides only the port, not the resolved account. Locks, persisted state, managed-account checks and every order use the resolved full account ID, so alias and full-ID launches cannot bypass the same-symbol lock. Live accounts still require BOTH --execute true and --allowLive true. --execute false remains the default.

```bash
# Paper observation
node bot.mts --account s --symbol SHOP --x 4 --y 5 --stopLossPct 2 --capital 392000 --execute false --txDir ./state

# Observe live account P without placing orders
node bot.mts --account p --symbol SHOP --x 4 --y 5 --stopLossPct 2 --capital 392000 --execute false --txDir ./state
```

## Console visibility

Readable logs now include connection/order-ID confirmation, managed accounts, route confirmation, loaded local state, contract confirmation, market-data type, and a successful BROKER RECONCILED line after all snapshot barriers pass. Reconciliation-ready events are also appended to events.jsonl. Connection alone is not reconciliation. Reconciliation alone is not fresh market data or an order signal.

`--logEverySec 10` prints a periodic status even outside market hours. It shows New York time, bid/ask/last, broker-provided opening price (not the first tick seen), percentage from that open, ledger holdings, latest broker snapshot quantity, cost per share including estimated entry fees, indicative unrealized P/L, allocation cash, available funds, pending buy/sell quantities, X/Y streaks and the current waiting reason. Unknown prices/open remain n/a. Quotes outside market hours are not represented as executable. Unrealized P/L uses the latest bid, falling back to LAST, and excludes exit fees. It is indicative and can be stale.

`--logTicks true` additionally prints on each bid, ask, last or open-price update. This can be verbose. ANSI colors are used for P/L only in an interactive terminal. Every completed minute prints its close and streaks regardless of tick logging. The logging interval does NOT alter the one-minute strategy; the original 0.2-minute sampling behavior has not been restored.

Examples:

```bash
node bot.mts --account p --symbol SHOP --clientId 41 --capital 392000 --x 4 --y 5 --stopLossPct 2 --commission 1 --execute false --txDir ./state --logEverySec 10 --logTicks true
```

Successful snapshot messages are printed when the position/open-order set changes, not on every unchanged refresh. Failure messages are printed on changes; periodic status retains the reason. This update changes visibility only and does not import the old bot's position/state schema.
