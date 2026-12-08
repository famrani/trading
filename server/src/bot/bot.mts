#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {IBApi} from '@stoqey/ib';
import {resolveAccount} from './accounts.mts';
import {money,price,pnlText,clockLabel,dateTimeLabel} from './logging.mts';
import {Book,fresh,Minutes,sessions,type State,type Intent,type Session} from './core.mts';

function args(){const a:Record<string,string>={};for(let i=2;i<process.argv.length;i+=2){const k=process.argv[i];if(k==='--help'){console.log('node bot.mts --account s --symbol SHOP --x 4 --y 5 --stopLossPct 2 --capital 392000 --clientId 41 --port 7497 --execute false --txDir ./state');process.exit(0);}if(!k.startsWith('--')||!process.argv[i+1])throw Error('Use --key value');if(a[k.slice(2)]!==undefined)throw Error('Duplicate option '+k);a[k.slice(2)]=process.argv[i+1];}return a;}
const a=args();const allowed=['account','symbol','x','y','stopLossPct','capital','clientId','port','host','execute','allowLive','txDir','commission','minProfit','tickSize','orderTimeoutSec','cashReservePct','primaryExchange','conId','clearHalt','logEverySec','logTicks'];
for(const k in a)if(!allowed.includes(k))throw Error('Unknown option '+k);
const num=(k:string,d:number)=>{const n=Number(a[k]??d);if(!Number.isFinite(n))throw Error('Invalid '+k);return n;};
const bool=(k:string,d=false)=>{if(a[k]===undefined)return d;if(!['true','false'].includes(a[k]))throw Error(k+' must be true/false');return a[k]==='true';};
const route=resolveAccount(a.account,a.port);
const logEverySec=num('logEverySec',10),logTicks=bool('logTicks');
if(logEverySec<1)throw Error('logEverySec must be >= 1');
const account=route.account,symbol=(a.symbol??'').toUpperCase();
if(!/^[A-Z][A-Z0-9]+$/.test(account)||!symbol.match(/^[A-Z][A-Z0-9.\-]*$/))throw Error('Explicit --account and --symbol required');
const x=num('x',4),y=num('y',5),stopPct=num('stopLossPct',0),capital=num('capital',10000),commission=num('commission',1),minProfit=num('minProfit',0),tick=num('tickSize',.01),clientId=num('clientId',41),port=route.port,timeout=num('orderTimeoutSec',60),reservePct=num('cashReservePct',2),execute=bool('execute');
if(![x,y,clientId,port].every(Number.isSafeInteger)||x<1||y<1||clientId<1||port<1||capital<=0||commission<0||minProfit<0||tick<=0||stopPct<0||stopPct>=100||timeout<5||reservePct<0||reservePct>=100)throw Error('Invalid configuration');
if(execute&&!account.startsWith('DU')&&!bool('allowLive'))throw Error('Live account blocked: explicit --allowLive true required');
const dir=path.resolve(a.txDir??'./ibkr-state',account,symbol);fs.mkdirSync(dir,{recursive:true,mode:0o700});
const stateFile=path.join(dir,'state.json'),eventsFile=path.join(dir,'events.jsonl');
// Same account/symbol lock independent of txDir and clientId. Never auto-break stale locks.
const lockRoot=path.join(os.homedir(),'.ibkr-streak-locks');fs.mkdirSync(lockRoot,{recursive:true,mode:0o700});const lock=path.join(lockRoot,`${account}-${symbol}.lock`);
let lockFd:number;try{lockFd=fs.openSync(lock,'wx',0o600);fs.writeFileSync(lockFd,JSON.stringify({pid:process.pid,host:os.hostname(),dir,at:new Date().toISOString()}));fs.fsyncSync(lockFd);}catch{throw Error('Another process or an unresolved stale lock exists: '+lock);}
function audit(kind:string,data:unknown){fs.appendFileSync(eventsFile,JSON.stringify({at:new Date().toISOString(),kind,data})+'\n',{mode:0o600});}
function persist(s:State){const tmp=stateFile+'.tmp';const fd=fs.openSync(tmp,'w',0o600);try{fs.writeFileSync(fd,JSON.stringify(s,null,2));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(tmp,stateFile);const d=fs.openSync(dir,'r');try{fs.fsyncSync(d);}finally{fs.closeSync(d);}}
const existed=fs.existsSync(stateFile);const state:State=existed?JSON.parse(fs.readFileSync(stateFile,'utf8')):fresh(account,symbol,clientId,capital);
if(state.version!==1||state.account!==account||state.symbol!==symbol||state.clientId!==clientId||!Number.isFinite(state.qty)||state.qty<0||!Number.isFinite(state.cash)||!state.orders||!state.fills)throw Error('Invalid/incompatible state. Never erase state to resolve a broker mismatch.');
const book=new Book(state,commission,persist);
if(bool('clearHalt')){audit('clear-halt-request',{previous:state.halt});state.halt=null;}
book.save();
const ib=new IBApi({host:a.host??'127.0.0.1',port,clientId});
// String event names are stable SDK event wire names; wrappers are all synchronous.
const on=(event:string,fn:(...v:any[])=>void)=>(ib as any).on(event,(...v:any[])=>{try{fn(...v);}catch(e){halt(e instanceof Error?e.message:String(e));}});
let connected=false,started=false,stopping=false,managed=false,contract:any=null,calendar:Session[]=[],brokerQty=NaN,readyAt=0,available=NaN,snapshotBusy=false,revision=0,nextReq=10000;
let lastPrice=0,dayOpenPrice=0,lastReconciledAt=0,lastReconcileSignature='',lastReconcileError='',snapshotWait:string[]=[],lastStatusAt=0,lastStatusReason='';
let bid=0,ask=0,bidAt=0,askAt=0,liveMarket=false,prevClose=0,down=0,up=0,lastMinute=-1,dayStart=0,lastBarAt=0,entryUntil=0,ruleUntil=0,shutdownAt=0;
const minutes=new Minutes();
const target=(c:any)=>c?.secType==='STK'&&Number(c.conId)===state.conId;
const sameSymbol=(c:any)=>c?.secType==='STK'&&String(c.symbol).toUpperCase()===symbol;
function resetStreaks(){prevClose=0;down=up=0;entryUntil=ruleUntil=0;minutes.reset();}
function halt(message:string){readyAt=0;state.halt=message;console.error('HALTED:',message);try{book.save();audit('halt',message);}catch{};}
function session(now=Date.now()){return calendar.find(s=>now>=s.start&&now<s.end);}
const roundUp=(v:number)=>Number((Math.ceil((v-1e-10)/tick)*tick).toFixed(8));
function cancel(o:Intent,why:string){if(o.cancelRequested)return;o.cancelRequested=true;book.save();audit('cancel-request',{id:o.id,why});console.log(`⌛ CANCEL REQUEST ${o.id} | ${why} | waiting for broker confirmation`);try{(ib as any).cancelOrder(o.id,'');}catch(e){halt('Cancel outcome uncertain: '+String(e));}}
let settle:((kind:string)=>void)|null=null;
function requestSnapshot(){
 if(snapshotBusy||!connected||!managed||!contract||state.halt)return;
 snapshotBusy=true;readyAt=0;brokerQty=0;available=NaN;snapshotWait=['positions','orders','executions','funds'];const open=new Map<number,{order:any;contract:any}>();let revAtPosition=-1;
 const execId=nextReq++,accountId=nextReq++;const done=new Set<string>();const began=Date.now();
 const end=()=>{
  if(done.size<4)return;settle=null;snapshotBusy=false;ib.cancelPositions();ib.cancelAccountSummary(accountId);
  if(state.halt)return;
  try{
   if(revAtPosition!==revision)throw Error('Execution changed during position snapshot; resync required');
   const active=book.active();
   for(const [id,v]of open){
    const own=active.find(o=>o.id===id&&o.ref===v.order.orderRef&&Number(v.order.clientId)===clientId);
    if(!own)throw Error(`Foreign/untracked working order ${id} blocks this symbol. Inspect in TWS.`);
    if(v.order.action!==own.side||Number(v.order.totalQuantity)!==own.qty)throw Error('Broker order differs from durable reservation');
   }
   book.reconcile(brokerQty,new Set(open.keys()));
   if(!Number.isFinite(available))throw Error('USD AvailableFunds not confirmed');
   readyAt=Date.now();lastReconciledAt=readyAt;lastReconcileError='';
   const signature=JSON.stringify({qty:brokerQty,orders:[...open.keys()]});
   if(signature!==lastReconcileSignature){
    const summary={account,conId:state.conId,brokerQty,ledgerQty:state.qty,openOrderIds:[...open.keys()],availableUSD:available,execute};
    console.log(`✅ BROKER RECONCILED ${symbol} | account=${account} | brokerQty=${brokerQty} ledgerQty=${state.qty} | openOrders=${open.size} | AvailableFunds=${money(available)} | ${execute?'ORDER SUBMISSION ENABLED':'OBSERVATION ONLY'}`);
    audit('reconciliation-ready',summary);lastReconcileSignature=signature;
   }
  }catch(e){const reason=(e as Error).message;if(reason!==lastReconcileError){console.error('⏳ NOT READY:',reason);audit('reconciliation-wait',reason);}lastReconcileError=reason;}
 };
 settle=(kind)=>{done.add(kind);snapshotWait=snapshotWait.filter(k=>k!==kind);end();};
 const snapshotHandlers={open,execId,accountId,setPositionRevision:()=>{revAtPosition=revision;},started:began};currentSnapshot=snapshotHandlers;
 ib.cancelPositions();ib.reqPositions();ib.reqAllOpenOrders();ib.reqExecutions(execId,{acctCode:account});ib.reqAccountSummary(accountId,'All','AvailableFunds');
 setTimeout(()=>{if(snapshotBusy&&currentSnapshot?.started===began){settle=null;currentSnapshot=null;snapshotBusy=false;readyAt=0;lastReconcileError='Snapshot timed out; missing '+snapshotWait.join(', ');console.error('⏳ '+lastReconcileError);audit('reconciliation-timeout',{missing:snapshotWait});}},15000);
}
let currentSnapshot:{open:Map<number,{order:any;contract:any}>;execId:number;accountId:number;setPositionRevision:()=>void;started:number}|null=null;
on('managedAccounts',(accounts:string)=>{console.log('🏦 Managed accounts exposed by TWS/Gateway:',accounts);managed=String(accounts).split(',').map(s=>s.trim()).includes(account);if(!managed)halt('Selected account is not exposed by this TWS connection');else console.log(`✅ Account routing confirmed: ${account}`);});
on('nextValidId',(id:number)=>{
 state.nextId=Math.max(state.nextId,Number(id));book.save();connected=true;console.log(`✅ Connected | nextValidId=${id} | account=${account} | reconciliation required before orders`);audit('connected',{account,nextValidId:id});
 if(started){halt('Unexpected repeated connection initialization: restart and reconcile');return;}started=true;
 ib.reqManagedAccts();requestContract();
});
let details:any[]=[];let detailsPending=false;let detailsReq=0,lastDetails=0;
function requestContract(){if(detailsPending||!connected)return;detailsPending=true;details=[];detailsReq=nextReq++;ib.reqContractDetails(detailsReq,{symbol,secType:'STK',exchange:'SMART',currency:'USD',...(a.primaryExchange?{primaryExch:a.primaryExchange}:{}),...(a.conId?{conId:num('conId',0)}:{})} as any);}
on('contractDetails',(id:number,d:any)=>{if(id===detailsReq)details.push(d);});
on('contractDetailsEnd',(id:number)=>{
 if(id!==detailsReq)return;detailsPending=false;
 const ds=details.filter(d=>sameSymbol(d.contract)&&d.contract.currency==='USD'&&(!a.conId||Number(d.contract.conId)===Number(a.conId)));
 const unique=[...new Map(ds.map(d=>[d.contract.conId,d])).values()];if(unique.length!==1)throw Error('Ambiguous stock contract; specify --conId and/or --primaryExchange');
 const d=unique[0];if(state.conId&&state.conId!==Number(d.contract.conId))throw Error('Contract id changed');
 state.conId=Number(d.contract.conId);if(!state.conId)throw Error('Missing conId');
 calendar=sessions(d.liquidHours,d.timeZoneId);if(!calendar.length)throw Error('No regular sessions in contract liquidHours');
 if(d.minTick>tick+1e-8)throw Error(`Configured tickSize is below contract minimum ${d.minTick}`);
 const first=!contract;contract={...d.contract,exchange:'SMART'};book.save();lastDetails=Date.now();
 if(first){ib.reqMarketDataType(1);ib.reqMktData(9001,contract,'',false,false);ib.reqRealTimeBars(9002,contract,5,'TRADES' as any,true);requestSnapshot();}
 console.log(`📄 Contract confirmed: ${symbol} conId=${state.conId} | ${calendar.length} regular sessions loaded`);audit('contract',{conId:state.conId,calendar});
});
on('openOrder',(id:number,c:any,o:any,os:any)=>{
 state.nextId=Math.max(state.nextId,Number(id)+1);
 if(o.account!==account||!sameSymbol(c))return;
 if(!target(c))throw Error('Different stock contract with same symbol: block to avoid ambiguity');
 if(snapshotBusy)currentSnapshot?.open.set(id,{order:o,contract:c});
 const local=state.orders[id];
 if(local&&o.orderRef===local.ref&&Number(o.clientId)===clientId){book.status(id,String(os.status),local.statusFilled);}
 else if(!snapshotBusy)throw Error(`External order detected for ${symbol}; no automated cancellation`);
});
on('openOrderEnd',()=>{if(snapshotBusy)settle?.('orders');});
on('position',(acct:string,c:any,qty:number)=>{
 if(acct!==account||!sameSymbol(c))return;
 if(!target(c))throw Error('Position in another contract of the same symbol');
 const q=Number(qty);if(q<0)throw Error('Broker short position detected: manual intervention required');
 if(snapshotBusy)brokerQty=q;else if(Math.abs(q-state.qty)>1e-8)readyAt=0;
});
on('positionEnd',()=>{if(snapshotBusy){currentSnapshot?.setPositionRevision();settle?.('positions');}});
on('accountSummary',(id:number,acct:string,tag:string,value:string,currency:string)=>{if(id===currentSnapshot?.accountId&&acct===account&&tag==='AvailableFunds'&&currency==='USD')available=Number(value);});
on('accountSummaryEnd',(id:number)=>{if(snapshotBusy&&id===currentSnapshot?.accountId)settle?.('funds');});
on('execDetails',(_req:number,c:any,e:any)=>{
 if(e.acctNumber!==account||!sameSymbol(c))return;
 if(!target(c))throw Error('Execution contract mismatch');
 const local=state.orders[Number(e.orderId)];
 if(!local){return;} // old/manual executions do not become bot fills; position mismatch blocks adoption.
 if(Number(e.clientId)!==clientId||e.orderRef!==local.ref)throw Error('Execution ownership mismatch');
 const side=e.side==='BOT'?'BUY':e.side==='SLD'?'SELL':null;if(!side)throw Error('Unknown execution side');
 if(book.fill({execId:String(e.execId),orderId:Number(e.orderId),side,qty:Number(e.shares),price:Number(e.price),time:String(e.time)})){
  revision++;readyAt=0;resetStreaks();console.log(`✅ EXECUTION ${side} ${e.shares} ${symbol} @ ${price(Number(e.price))} | order=${e.orderId} exec=${e.execId} | holding=${state.qty} | allocationCash=${money(state.cash)}`);audit('execution',e);
 }
});
on('execDetailsEnd',(id:number)=>{if(snapshotBusy&&id===currentSnapshot?.execId)settle?.('executions');});
on('commissionReport',(r:any)=>audit('actual-commission',r));
on('orderStatus',(id:number,status:string,filled:number)=>{
 state.nextId=Math.max(state.nextId,Number(id)+1);if(!state.orders[id])return;
 book.status(id,String(status),Number(filled));readyAt=0;console.log(`📨 ORDER ${id} ${status} | cumulativeFilled=${filled} | reserved until reconciliation`);audit('order-status',{id,status,filled});
});
on('marketDataType',(id:number,type:number)=>{if(id===9001){liveMarket=type===1;console.log(`📡 Market data type=${type} (${type===1?'LIVE':type===2?'FROZEN':type===3?'DELAYED':'DELAYED/FROZEN'}) | ${liveMarket?'live-data gate satisfied':'orders blocked'}`);audit('market-data-type',{type});if(!liveMarket)readyAt=0;}});
on('tickPrice',(id:number,field:number,price:number)=>{
 if(id!==9001||price<=0)return;
 if(field===1){bid=price;bidAt=Date.now();}if(field===2){ask=price;askAt=Date.now();}
 if(field===4)lastPrice=price;
 if(field===14)dayOpenPrice=price;
 if(logTicks&&[1,2,4,14].includes(field))statusLine('tick');
});
on('realtimeBar',(id:number,t:number,_o:number,_h:number,_l:number,c:number)=>{
 if(id!==9002)return;
 if(!Number.isFinite(Number(t))||!Number.isFinite(c)||c<=0)return;
 const timestamp=Number(t);if(Math.abs(Date.now()-(timestamp+5)*1000)>15000){resetStreaks();return;}
 const s=session(timestamp*1000);if(!s)return;
 if(dayStart!==s.start){dayStart=s.start;dayOpenPrice=0;resetStreaks();console.log(`🗓️ New regular session ${dateTimeLabel(s.start)} → ${dateTimeLabel(s.end)} | streaks reset`);}
 lastBarAt=Date.now();const minute=minutes.push(timestamp,c);if(!minute)return;
 if(lastMinute>=0&&minute.time!==lastMinute+60)prevClose=0;
 lastMinute=minute.time;
 if(prevClose){down=minute.close<prevClose?down+1:0;up=minute.close>prevClose?up+1:0;}
 prevClose=minute.close;
 if(down>=x)entryUntil=Date.now()+10000;
 if(up>=y)ruleUntil=Date.now()+10000;
 console.log(`[${clockLabel()} NY] ${symbol} MINUTE CLOSED | close=${price(minute.close)} | down=${down}/${x} up=${up}/${y}`);statusLine('minute');
 drive();
});
function send(side:'BUY'|'SELL',qty:number,reason:'ENTRY'|'RULE'|'EOD'|'STOP',price?:number){
 if(state.halt||stopping||!connected||!readyAt||Date.now()-readyAt>5000||snapshotBusy||!managed||!contract||book.active().length)return;
 if(side==='BUY'&&(brokerQty!==0||state.qty!==0))throw Error('Buy blocked: broker/ledger not flat');
 if(side==='SELL'&&(brokerQty!==state.qty||qty>Math.floor(brokerQty)||qty>Math.floor(state.qty)))throw Error('Sell blocked: confirmed broker quantity insufficient');
 if(!execute){audit('dry-run-intent',{side,qty,reason,price});console.log('DRY RUN: no order sent',{side,qty,reason,price});entryUntil=ruleUntil=0;return;}
 const id=state.nextId++,ref=`STREAK:${symbol}:${id}:${Date.now()}`;
 const o=book.reserve({id,ref,side,qty,reason,price,created:Date.now()});readyAt=0;entryUntil=ruleUntil=0;resetStreaks();
 console.log(`📨 SUBMIT ${side} ${qty} ${symbol} | id=${id} | ${reason} | ${price===undefined?'MARKET':'LIMIT '+price.toFixed(4)} | account=${account}`);audit('order-intent',o);
 try{ib.placeOrder(id,contract,{action:side,totalQuantity:qty,orderType:reason==='STOP'?'MKT':'LMT',...(price!==undefined?{lmtPrice:price}:{}),account,orderRef:ref,tif:'DAY',outsideRth:false,transmit:true} as any);}catch(e){halt('Submission outcome uncertain; reservation retained: '+String(e));}
}
function drive(){
 const now=Date.now(),s=session(now);if(state.halt||stopping||!connected||!s||!managed||!liveMarket)return;
 if(now-bidAt>5000||bid<=0||now-lastBarAt>15000)return;
 const avg=state.qty>0?state.cost/state.qty:0;
 const stopHit=state.qty>0&&stopPct>0&&bid<=Math.floor((avg*(1-stopPct/100)+1e-10)/tick)*tick;
 const outstanding=book.active();
 if(outstanding.length){for(const o of outstanding){if((stopHit&&o.reason!=='STOP')||(now-o.created>timeout*1000&&o.reason!=='STOP'))cancel(o,stopHit?'stop-priority':'timeout');}return;}
 if(!readyAt||now-readyAt>5000||snapshotBusy)return;
 if(state.qty>0){
  if(!Number.isSafeInteger(state.qty))throw Error('Fractional holdings require manual handling; no rounding up');
  if(stopHit){send('SELL',state.qty,'STOP');return;}
  const closing=now>=s.end-60000;
  if((closing||now<=ruleUntil)&&bid>=book.profitLimit(tick,minProfit))send('SELL',state.qty,closing?'EOD':'RULE',book.profitLimit(tick,minProfit));
 }else if(now<=entryUntil&&now<s.end-120000&&now-askAt<=5000&&ask>0){
  const limit=roundUp(ask),budget=Math.min(state.cash,available)*(1-reservePct/100);
  const qty=Math.floor((budget-commission)/limit);if(qty>0)send('BUY',qty,'ENTRY',limit);
 }
}
function statusReason(now=Date.now()){
 if(state.halt)return 'HALTED: '+state.halt;
 if(stopping)return 'STOPPING';
 if(!connected)return 'WAITING FOR IB CONNECTION';
 if(!managed)return 'WAITING FOR ACCOUNT CONFIRMATION';
 if(!contract)return 'WAITING FOR CONTRACT DETAILS';
 if(lastReconcileError)return 'BLOCKED: '+lastReconcileError;
 if(snapshotBusy&&!lastReconciledAt)return 'RECONCILING: '+snapshotWait.join(', ');
 if(!lastReconciledAt)return 'WAITING FOR BROKER RECONCILIATION';
 const sess=session(now);
 if(!sess){const next=calendar.filter(s=>s.start>now).sort((a,b)=>a.start-b.start)[0];return 'MARKET CLOSED'+(next?' | next open '+dateTimeLabel(next.start):' | awaiting calendar refresh');}
 if(!liveMarket)return 'WAITING FOR LIVE MARKET DATA';
 if(now-bidAt>5000||bid<=0)return 'WAITING FOR FRESH BID';
 if(now-lastBarAt>15000)return 'WAITING FOR FRESH FIVE-SECOND BARS';
 const active=book.active();if(active.length)return 'ORDER RESERVED: '+active.map(o=>`${o.id} ${o.status}${o.cancelRequested?' cancel requested':''}`).join(', ');
 if(snapshotBusy)return 'REFRESHING BROKER SNAPSHOT';
 if(!readyAt||now-readyAt>5000)return 'WAITING FOR FRESH BROKER SNAPSHOT';
 if(!state.qty&&(now-askAt>5000||ask<=0))return 'WAITING FOR FRESH ASK';
 return execute?'MONITORING STRATEGY — orders enabled':'OBSERVATION ONLY — no orders will be sent';
}
function statusLine(source='status'){
 const now=Date.now(),held=state.qty>0,avg=held?state.cost/state.qty:0;
 const mark=bid>0?bid:lastPrice;
 const upl=held&&mark>0?(mark-avg)*state.qty:held?NaN:0;
 const openPct=dayOpenPrice>0&&lastPrice>0?((lastPrice/dayOpenPrice-1)*100).toFixed(3)+'%':'n/a';
 const act=book.active(),pendingSell=act.filter(o=>o.side==='SELL').reduce((n,o)=>n+Math.max(0,o.qty-o.executed),0);
 const pendingBuy=act.filter(o=>o.side==='BUY').reduce((n,o)=>n+Math.max(0,o.qty-o.executed),0);
 console.log(`[${clockLabel(now)} NY] ${symbol} (${source}) bid=${price(bid)} ask=${price(ask)} last=${price(lastPrice)} | IB-open=${price(dayOpenPrice)} changeFromOpen=${openPct} | holding=${state.qty} brokerQty=${Number.isFinite(brokerQty)?brokerQty:'unconfirmed'} | entryCost=${price(avg)} uPnL=${pnlText(upl)} (indicative, before exit fees) | allocationCash=${money(state.cash)} availableUSD=${money(available)} | pendingBuy=${pendingBuy} pendingSell=${pendingSell} | streaks(d=${down}/${x},u=${up}/${y}) | ${statusReason(now)}`);
 lastStatusAt=now;lastStatusReason=statusReason(now);
}
on('error',(error:Error,code:number,req:number)=>{
 audit('ib-error',{message:error?.message,code,req});console.error('IB',code,req,error?.message);
 if([2104,2106,2107,2108,2158].includes(Number(code)))return;
 if([1100,1101,1102,1300,2103,2105].includes(Number(code))){connected=false;halt('IB connection/data interrupted: restart and reconcile');return;}
 if(state.orders[req]||[200,326,354,10167,10168].includes(Number(code)))halt('Broker rejected/uncertain request: '+error?.message);
});
on('disconnected',()=>{connected=false;if(stopping)return;halt('Disconnected: no automatic order retry. Restart to reconcile.');});
const heartbeat=setInterval(()=>{
 try{
  if(stopping){if(!book.active().length||Date.now()>shutdownAt){finish();}return;}
  if(Date.now()-lastStatusAt>=logEverySec*1000||statusReason()!==lastStatusReason)statusLine();
  if(Date.now()-lastDetails>6*3600000)requestContract();
  if(!snapshotBusy&&(!readyAt||Date.now()-readyAt>2500))requestSnapshot();
  drive();
 }catch(e){halt(String(e));}
},1000);
function shutdown(){if(stopping)return;stopping=true;shutdownAt=Date.now()+15000;for(const o of book.active())cancel(o,'shutdown');console.log('Stopping: waiting for cancellation confirmation. Positions are NOT liquidated.');}
function finish(){clearInterval(heartbeat);book.save();try{ib.disconnect();}catch{};fs.closeSync(lockFd);fs.unlinkSync(lock);process.exit(state.halt?1:0);}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
process.on('uncaughtException',e=>{halt('Uncaught exception '+e.message);process.exit(1);});
process.on('unhandledRejection',e=>{halt('Unhandled rejection '+String(e));process.exit(1);});
console.log(`🏦 Selected IBKR account flag=${route.alias??'explicit'} → account=${account}, port=${port}, clientId=${clientId}`);
console.log(`💾 ${existed?'Loaded':'Initialized'} state | allocationCash=${money(state.cash)} | shares=${state.qty} | entryCost=${price(state.qty?state.cost/state.qty:0)} | reservedOrders=${book.active().length}`);
console.log(`Strategy: X=${x} declining MINUTES, Y=${y} rising MINUTES | stop=${stopPct}% | estimated commission=${money(commission)}/order | minProfit=${money(minProfit)} | final-minute profitable exit enabled`);
console.log(`Mode: ${execute?'ORDERS ENABLED':'OBSERVATION ONLY'} | console timezone=America/New_York | status every ${logEverySec}s | per-tick logs=${logTicks}`);
console.log('State:',stateFile);
console.log('⚠️ Synthetic stop requires this process and connection; no protection during outages.');
if(state.halt)throw Error('Persisted HALT: '+state.halt+'; inspect broker and audit logs before recovery.');
ib.connect();
