#!/bin/bash

STOCKS=(ACN NKE PANW META AVGO NFLX CRM AMZN MRVL ARM ZS ORCL DELL SAP MSFT)
BASE_CLIENT_ID=114

i=0
for STOCK in "${STOCKS[@]}"; do
  CLIENT_ID=$((BASE_CLIENT_ID + i))

  code --command workbench.action.terminal.new
  sleep 0.3
  code --command workbench.action.terminal.sendSequence \
    --args "{\"text\":\"npx ts-node src/trading-bot.ts --symbol $STOCK --multiple 1 --mode long --x 4 --y 1 --bucketMins 0.2 --eodClose false --txDir --account P --clientId $CLIENT_ID --takeAmt 100 --resetEquity true\\u000D\"}"

  ((i++))
done
