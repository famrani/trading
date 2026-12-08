# Price-triggered start for the attached trading bot

Copy `trading-bot-trigger.mts` and `start-trigger.mts` together into your project's `src/` folder. Keep your existing dependency installation, or install the pinned dependencies in this folder with `npm ci`. Requires Node 24.

Example using the paper account; **100 USD is an illustrative threshold**:

```sh
node src/trading-bot-trigger.mts \
  --account s --symbol SHOP --clientId 41 \
  --capital 392000 --multiple 1 --x 1 --y 5 --bucketMins 1 \
  --startPrice 100 --startDirection below \
  --txDir ./state
```

- `--startPrice 100 --startDirection below`: activate when a fresh live SHOP trade is **100 or lower**.
- `--startDirection above`: activate at **100 or higher**.
- Omitting `--startPrice` preserves the ordinary strategy without the price gate.
- The threshold applies to the same `--symbol`; it is not a separate watch symbol.
- Activation requires the selected account to have a completed broker position snapshot showing **exactly zero**, and completed startup order reconciliation. Holdings in other accounts are ignored.
- Reaching the threshold **does not buy**. It clears prior streaks and enables the original X-declining-bucket entry rule. The first subsequent bucket establishes a baseline; later declines count toward X. Existing exit/profit rules remain in place.
- An existing long position continues to receive exit management while the trigger waits. After that position is flat, a new qualifying trade can activate the trigger.
- Activation stays enabled for the current process, including subsequent trades and trading days. Restarting the process rearms it. It is not persisted in the legacy state file.
- Requires live streaming market data with IBKR RTVolume (generic tick 233). Delayed/frozen data, trade timestamps older than 15 seconds, and future timestamps more than two seconds ahead cannot activate it. A quiet or closed market will leave it waiting.

This is a modification of the attached legacy bot, **not** the separately discussed optimizer/bot.mts implementation. Its original supported options and state format are retained; it does not add the optimizer's stop-loss or commission model. The legacy state files are still named by symbol: use a separate `--txDir` per account, and run only one bot per account/symbol.

Additional safeguards added for this change: account availability must be confirmed; repeated nextValidId callbacks do not start duplicate timers; startup cancellation requests remain a trading barrier until terminal order status; unexpected negative positions, partial fills, and disconnects block further strategy orders until manual review and restart. A partial-fill halt does not cancel an already working order: manage that order in TWS. This is not a comprehensive rewrite of legacy order recovery or multi-process coordination.

## Offline verification

```sh
npm ci
npm run check
npm test
```

Six tests cover threshold direction/equality, one-shot activation, invalid prices, stale timestamps, nonzero positions, startup gating, account filtering, streak reset, repeated connection events, outstanding-entry duplicate prevention, and disconnect gating. The integration test substitutes an in-memory broker and timer callbacks; it makes no broker connection and sends no real orders. Paper execution with your own TWS remains necessary before live use.
