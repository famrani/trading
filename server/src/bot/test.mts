import test from 'node:test';
import assert from 'node:assert/strict';
import {Book,fresh,Minutes,sessions,zonedEpoch,type Intent,type State} from './core.mts';
function setup(){const saves:State[]=[];const b=new Book(fresh('DU123','SHOP',41,10000),1,s=>saves.push(JSON.parse(JSON.stringify(s))));return {b,saves};}
function reserve(b:Book,id=1,side:'BUY'|'SELL'='BUY',qty=10){return b.reserve({id,ref:'test-'+id,side,qty,reason:side==='BUY'?'ENTRY':'RULE',created:Date.now(),price:100});}
function fill(b:Book,id:number,qty:number,side:'BUY'|'SELL'='BUY',execId='exec-'+id,price=100){return b.fill({execId,orderId:id,side,qty,price,time:'test'});}
function bought(){const {b}=setup();reserve(b);fill(b,1,10);b.reconcile(10,new Set());return b;}
test('durable reservation exists before transmission and blocks 100 duplicate signals',()=>{const {b,saves}=setup();reserve(b);assert.equal(saves.at(-1)!.orders['1'].status,'INTENT');for(let i=2;i<102;i++)assert.throws(()=>reserve(b,i));});
test('duplicate execution and duplicate Filled status do not double-account',()=>{const b=bought();assert.equal(fill(b,1,10),false);b.status(1,'Filled',10);b.status(1,'Filled',10);assert.equal(b.s.qty,10);assert.equal(b.s.cash,8999);assert.equal(b.s.cost,1001);});
test('partial buy blocks a second buy and sale until cancellation resolves',()=>{const {b}=setup();reserve(b);fill(b,1,3);assert.equal(b.s.qty,3);assert.throws(()=>reserve(b,2,'BUY'));assert.throws(()=>reserve(b,2,'SELL',3));b.status(1,'PendingCancel',3);assert.throws(()=>b.reconcile(3,new Set()));});
test('cancel confirmation does not release reservation until fills and position match',()=>{const {b}=setup();reserve(b);fill(b,1,3);b.status(1,'Cancelled',5);assert.throws(()=>b.reconcile(3,new Set()));fill(b,1,2,'BUY','second-exec');assert.throws(()=>b.reconcile(3,new Set()));b.reconcile(5,new Set());assert.equal(b.active().length,0);});
test('missing order without terminal acknowledgement remains unknown, never retried',()=>{const {b}=setup();reserve(b);assert.throws(()=>b.reconcile(0,new Set()),/Uncertain/);assert.throws(()=>reserve(b,2));});
test('confirmed unfilled cancellation releases only after snapshot',()=>{const {b}=setup();reserve(b);b.status(1,'Cancelled',0);assert.equal(b.active().length,1);b.reconcile(0,new Set());reserve(b,2);});
test('confirmed broker open order still reserves shares after cancellation callback',()=>{const b=bought();reserve(b,2,'SELL',10);b.status(2,'Cancelled',0);b.reconcile(10,new Set([2]));assert.equal(b.active().length,1);assert.throws(()=>reserve(b,3,'SELL',10));});
test('sell quantity cannot exceed holdings; no shorting',()=>{const b=bought();assert.throws(()=>reserve(b,2,'SELL',11));reserve(b,2,'SELL',10);fill(b,2,4,'SELL','sell-a',110);assert.equal(b.s.qty,6);assert.throws(()=>reserve(b,3,'SELL',6));fill(b,2,6,'SELL','sell-b',110);b.reconcile(0,new Set());assert.equal(b.s.qty,0);assert.equal(b.s.cash,10098);assert.throws(()=>reserve(b,3,'SELL',1));});
test('sell fills repeated by broker are idempotent',()=>{const b=bought();reserve(b,2,'SELL',10);fill(b,2,5,'SELL','sell-1');fill(b,2,5,'SELL','sell-1');assert.equal(b.s.qty,5);});
test('restart retains reservation and known executions',()=>{const {b}=setup();reserve(b);fill(b,1,3);const copy=JSON.parse(JSON.stringify(b.s));const restart=new Book(copy,1,()=>{});assert.equal(fill(restart,1,3),false);assert.throws(()=>reserve(restart,2));assert.equal(restart.s.qty,3);});
test('no automatic adoption or clamping of broker mismatch',()=>{const {b}=setup();assert.throws(()=>b.reconcile(10,new Set()));assert.throws(()=>b.reconcile(-1,new Set()));assert.ok(b.s.halt);});
test('profit limit covers buy and sell commission and rounds strictly above breakeven',()=>{const b=bought();assert.equal(b.profitLimit(.01,0),100.21);assert.ok(b.profitLimit(.01,0)*10>1001+1);});
test('late status cannot silently introduce a previously unaccounted fill',()=>{const {b}=setup();reserve(b);b.status(1,'Cancelled',0);b.reconcile(0,new Set());assert.throws(()=>b.status(1,'Filled',1));assert.ok(b.s.halt);});
test('one minute only after twelve contiguous five-second bars; ignores gaps',()=>{const m=new Minutes();for(let i=0;i<11;i++)assert.equal(m.push(120+i*5,100),null);assert.deepEqual(m.push(175,101),{time:120,close:101});m.reset();assert.equal(m.push(185,100),null);for(let i=2;i<12;i++)assert.equal(m.push(180+i*5,100),null);});
test('broker calendar handles early closes, holidays and New York daylight saving',()=>{const s=sessions('20261127:0930-20261127:1300;20261128:CLOSED','America/New_York');assert.equal(s.length,1);assert.equal(new Date(s[0].end).toISOString(),'2026-11-27T18:00:00.000Z');assert.equal(new Date(zonedEpoch('20261016','1600','America/New_York')).toISOString(),'2026-10-16T20:00:00.000Z');});
test('execution corrections halt instead of counting corrected partial fill twice',()=>{const {b}=setup();reserve(b);fill(b,1,3,'BUY','broker.01');assert.throws(()=>fill(b,1,3,'BUY','broker.02'));assert.equal(b.s.qty,3);});
test('entry cannot exceed strategy cash allocation',()=>{const {b}=setup();assert.throws(()=>reserve(b,1,'BUY',101));assert.equal(b.active().length,0);});
import {resolveAccount} from './accounts.mts';
test('case-insensitive aliases map to exact account and default port',()=>{
 for(const [flag,account,port] of [['p','U7648331',7496],['a','U7914923',7496],['s','DUH673915',7497],['f','U11743275',7496],['i','U6466931',7496]] as const){
  assert.deepEqual(resolveAccount(flag),{account,port,alias:flag.toUpperCase()});
  assert.deepEqual(resolveAccount(flag.toUpperCase()),resolveAccount(flag));
 }
});
test('explicit account and alias resolve to same identity; override changes only port',()=>{
 assert.equal(resolveAccount('s').account,resolveAccount('DUH673915').account);
 assert.equal(resolveAccount('U7648331').port,7496);
 assert.deepEqual(resolveAccount('s','4002'),{account:'DUH673915',port:4002,alias:'S'});
 assert.throws(()=>resolveAccount('z'));assert.throws(()=>resolveAccount(undefined));assert.throws(()=>resolveAccount('s','0'));assert.throws(()=>resolveAccount('s','99999'));
});
import {money,price,pnlText} from './logging.mts';
test('console formats missing quotes and signed P/L without terminal color',()=>{
 assert.equal(money(NaN),'n/a');assert.equal(price(0),'n/a');assert.equal(price(100),'100.0000');assert.equal(pnlText(-12.5,false),'-$12.50');assert.equal(pnlText(12.5,false),'+$12.50');
});
