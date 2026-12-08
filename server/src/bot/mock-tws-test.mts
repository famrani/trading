// Fully offline adapter test: every broker/network method is replaced before loading bot.mts.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {IBApi} from '@stoqey/ib';
const account='DUMOCK'+process.pid,root=fs.mkdtempSync(path.join(os.tmpdir(),'ibkr-mock-'));
let clock=Date.UTC(2026,9,19,13,30),heartbeat:()=>void=()=>{},client:any,position=0;
const contract={symbol:'TEST',secType:'STK',currency:'USD',exchange:'SMART',conId:12345};
const working=new Map<number,any>(),sent:any[]=[],cancelled:number[]=[],executions:any[]=[];
Date.now=()=>clock;
(globalThis as any).setInterval=(fn:()=>void)=>{heartbeat=fn;return 1;};
const proto=IBApi.prototype as any;
proto.connect=function(){client=this;this.emit('nextValidId',1000);return this;};
proto.disconnect=function(){};
proto.reqManagedAccts=function(){this.emit('managedAccounts',account);};
proto.reqContractDetails=function(id:number){this.emit('contractDetails',id,{contract,minTick:.01,timeZoneId:'America/New_York',liquidHours:'20261019:0930-20261019:1600'});this.emit('contractDetailsEnd',id);};
proto.reqMarketDataType=function(){this.emit('marketDataType',9001,1);};
proto.reqMktData=function(){};proto.reqRealTimeBars=function(){};proto.cancelPositions=function(){};proto.cancelAccountSummary=function(){};
proto.reqPositions=function(){this.emit('position',account,contract,position,100);this.emit('positionEnd');};
proto.reqAllOpenOrders=function(){for(const [id,o] of working)this.emit('openOrder',id,contract,o,{status:'Submitted'});this.emit('openOrderEnd');};
proto.reqExecutions=function(id:number){for(const e of executions)this.emit('execDetails',id,contract,e);this.emit('execDetailsEnd',id);};
proto.reqAccountSummary=function(id:number){this.emit('accountSummary',id,account,'AvailableFunds','1000000','USD');this.emit('accountSummaryEnd',id);};
proto.placeOrder=function(id:number,_c:any,o:any){assert.equal(o.account,account);sent.push({id,...o});working.set(id,{...o,clientId:41});this.emit('orderStatus',id,'Submitted',0,o.totalQuantity,0);};
proto.cancelOrder=function(id:number){cancelled.push(id);this.emit('orderStatus',id,'PendingCancel',0,working.get(id)?.totalQuantity,0);};
process.argv=['node','bot.mts','--account',account,'--symbol','TEST','--x','1','--y','1','--capital','10000','--stopLossPct','2','--execute','true','--clientId','41','--txDir',root];
function bar(t:number,c:number){clock=(t+5)*1000;heartbeat();client.emit('tickPrice',9001,1,c-.01);client.emit('tickPrice',9001,2,c+.01);client.emit('realtimeBar',9002,t,c,c,c,c,1,1,1);}
function minute(t:number,c:number){for(let k=0;k<12;k++)bar(t+k*5,c);}
function execution(id:number,qty:number,price:number,side:'BOT'|'SLD',execId:string){
 const o=working.get(id);const e={orderId:id,acctNumber:account,clientId:41,orderRef:o.orderRef,shares:qty,price,side,execId,time:'20261019 13:32:00 UTC'};
 position+=side==='BOT'?qty:-qty;executions.push(e);client.emit('execDetails',-1,contract,e);return e;
}
try{
 await import('./bot.mts');
 const t=clock/1000;minute(t,100);minute(t+60,99);
 assert.equal(sent.length,1);assert.equal(sent[0].action,'BUY');
 // More signals with an outstanding buy must not submit a duplicate.
 minute(t+120,98);assert.equal(sent.length,1);
 const buy=sent[0];const e=execution(buy.id,3,99,'BOT','BUY.01');client.emit('execDetails',-1,contract,e);
 // Stop triggers while partially filled buy still works: cancel request only, no overlapping sell.
 client.emit('tickPrice',9001,1,95);clock+=1000;heartbeat();assert.equal(sent.length,1);assert.ok(cancelled.includes(buy.id));
 heartbeat();assert.equal(sent.length,1);
 // Cancellation acknowledgement and broker snapshot now permit exactly THREE shares to be sold.
 working.delete(buy.id);client.emit('orderStatus',buy.id,'Cancelled',3,buy.totalQuantity-3,99);heartbeat();
 assert.equal(sent.length,2);assert.equal(sent[1].action,'SELL');assert.equal(sent[1].totalQuantity,3);assert.equal(sent[1].orderType,'MKT');
 for(let i=0;i<10;i++)heartbeat();assert.equal(sent.length,2);
 const sell=sent[1];const se=execution(sell.id,3,95,'SLD','SELL.01');client.emit('execDetails',-1,contract,se);working.delete(sell.id);client.emit('orderStatus',sell.id,'Filled',3,0,95);heartbeat();
 assert.equal(position,0);assert.equal(sent.length,2);
 const s=JSON.parse(fs.readFileSync(path.join(root,account,'TEST','state.json'),'utf8'));assert.equal(s.qty,0);assert.equal(s.halt,null);assert.equal(s.cash,9986);
 const events=fs.readFileSync(path.join(root,account,'TEST','events.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
 assert.ok(events.some(e=>e.kind==='connected'));assert.ok(events.some(e=>e.kind==='reconciliation-ready'&&e.data.brokerQty===0));
 console.log('Offline broker-adapter test passed: partial buy, duplicate executions, pending cancel, stop replacement, flat without shorting.');
}finally{
 fs.rmSync(root,{recursive:true,force:true});fs.rmSync(path.join(os.homedir(),'.ibkr-streak-locks',account+'-TEST.lock'),{force:true});
}
process.exit(0);
