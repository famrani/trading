export type Side='BUY'|'SELL';
export type Reason='ENTRY'|'RULE'|'EOD'|'STOP';
export type Intent={id:number;ref:string;side:Side;qty:number;price?:number;reason:Reason;created:number;status:string;statusFilled:number;executed:number;feeCharged:boolean;cancelRequested:boolean};
export type Fill={execId:string;orderId:number;side:Side;qty:number;price:number;time:string};
export type State={version:1;account:string;symbol:string;conId:number;clientId:number;created:number;cash:number;qty:number;cost:number;nextId:number;orders:Record<string,Intent>;fills:Record<string,Fill>;halt:string|null};
const terminal=new Set(['Filled','Cancelled','ApiCancelled']);
export function fresh(account:string,symbol:string,clientId:number,capital:number):State{return {version:1,account,symbol,conId:0,clientId,created:Date.now(),cash:capital,qty:0,cost:0,nextId:0,orders:{},fills:{},halt:null};}
export class Book {
 public s:State; public commission:number; private persist:(s:State)=>void;
 constructor(s:State,commission:number,persist:(s:State)=>void){this.s=s;this.commission=commission;this.persist=persist;}
 save(){this.persist(this.s);}
 fail(message:string):never{this.s.halt=message;this.save();throw Error(message);}
 active(){return Object.values(this.s.orders).filter(o=>o.status!=='RECONCILED');}
 reserve(v:Omit<Intent,'status'|'statusFilled'|'executed'|'feeCharged'|'cancelRequested'>){
  if(this.s.halt)throw Error(this.s.halt);
  if(this.active().length)throw Error('Outstanding/uncertain order: cannot place another');
  if(!Number.isSafeInteger(v.qty)||v.qty<=0)throw Error('Invalid order quantity');
  if(v.side==='BUY'&&this.s.qty!==0)throw Error('Cannot buy into an existing position');
  if(v.side==='SELL'&&(this.s.qty<=0||v.qty>this.s.qty))throw Error('Sell exceeds ledger position');
  if(this.s.orders[v.id])throw Error('Order id already used');
  if(v.price!==undefined&&(!Number.isFinite(v.price)||v.price<=0))throw Error('Invalid order price');
  if(v.side==='BUY'&&(v.price===undefined||v.qty*v.price+this.commission>this.s.cash+1e-8))throw Error('Buy exceeds strategy cash allocation');
  this.s.orders[v.id]={...v,status:'INTENT',statusFilled:0,executed:0,feeCharged:false,cancelRequested:false};
  this.s.nextId=Math.max(this.s.nextId,v.id+1);this.save(); // DURABLE BEFORE transmission
  return this.s.orders[v.id];
 }
 status(id:number,status:string,filled:number){
  const o=this.s.orders[id];if(!o)return;
  if(!Number.isFinite(filled)||filled<0||filled>o.qty)this.fail('Invalid cumulative fill quantity');
  o.statusFilled=Math.max(o.statusFilled,filled);
  if(o.status==='RECONCILED'){if(o.statusFilled>o.executed)this.fail('Late fill after reconciliation');return;}
  // PendingCancel is NOT cancellation confirmation. Never downgrade terminal state.
  if(!terminal.has(o.status)||terminal.has(status))o.status=status;
  this.save();
 }
 fill(f:Fill){
  if(this.s.fills[f.execId])return false;
  const root=f.execId.replace(/\.\d{2}$/, '');
  if(Object.keys(this.s.fills).some(id=>id!==f.execId&&id.replace(/\.\d{2}$/, '')===root))this.fail('Execution correction requires manual reconciliation');
  const o=this.s.orders[f.orderId];if(!o)this.fail('Execution for an unknown order');
  if(o.status==='RECONCILED')this.fail('Unexpected late execution after reconciliation');
  if(f.side!==o.side||!Number.isFinite(f.qty)||f.qty<=0||!Number.isFinite(f.price)||f.price<=0||o.executed+f.qty>o.qty+1e-8)this.fail('Invalid or excessive execution');
  if(f.side==='SELL'&&f.qty>this.s.qty+1e-8)this.fail('Execution would create a short position');
  const fee=o.feeCharged?0:this.commission;
  if(f.side==='BUY'){
   this.s.cash-=f.qty*f.price+fee;this.s.qty+=f.qty;this.s.cost+=f.qty*f.price+fee;
  }else{
   const avg=this.s.qty?this.s.cost/this.s.qty:0;
   this.s.cash+=f.qty*f.price-fee;this.s.qty-=f.qty;this.s.cost-=avg*f.qty;
   if(Math.abs(this.s.qty)<1e-8){this.s.qty=0;this.s.cost=0;}
  }
  o.feeCharged=true;o.executed+=f.qty;
  if(Math.abs(o.executed-o.qty)<1e-8){o.status='Filled';o.statusFilled=o.qty;}
  this.s.fills[f.execId]=f;this.save();return true;
 }
 reconcile(position:number,openIds:Set<number>){
  if(!Number.isFinite(position)||position<0)this.fail('Broker reports a short/invalid position; do not clamp it');
  if(Math.abs(position-this.s.qty)>1e-8)throw Error(`Position reconciliation pending: broker=${position}, ledger=${this.s.qty}`);
  for(const o of this.active()){
   if(openIds.has(o.id))continue;
   if(!terminal.has(o.status))throw Error(`Uncertain order ${o.id}: missing from open orders without a terminal confirmation. No retry.`);
   if(Math.abs(o.statusFilled-o.executed)>1e-8)throw Error(`Order ${o.id}: awaiting execution details`);
   o.status='RECONCILED';
  }
  this.save();
 }
 profitLimit(tick:number,minimumProfit:number){
  if(this.s.qty<=0)throw Error('No long position');
  // Cost includes estimated entry commissions; reserve one full exit commission.
  return Number(((Math.floor(((this.s.cost+this.commission+minimumProfit)/this.s.qty+1e-10)/tick)+1)*tick).toFixed(8));
 }
}
export type Session={start:number;end:number};
export function zonedEpoch(date:string,hhmm:string,tz:string){
 const target=Date.UTC(+date.slice(0,4),+date.slice(4,6)-1,+date.slice(6,8),+hhmm.slice(0,2),+hhmm.slice(2,4));let guess=target;
 for(let i=0;i<4;i++){
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(guess));
  const get=(t:string)=>Number(parts.find(p=>p.type===t)?.value);
  const represented=Date.UTC(get('year'),get('month')-1,get('day'),get('hour'),get('minute'),get('second'));
  const delta=target-represented;guess+=delta;if(!delta)break;
 }return guess;
}
export function sessions(hours:string,tz:string):Session[]{
 const result:Session[]=[];
 for(const token of hours.split(';')){
  if(token.includes('CLOSED'))continue;
  const date=token.slice(0,8),body=token.slice(9);
  for(const range of body.split(',')){
   const parts=range.split('-');if(parts.length!==2)throw Error('Invalid IB liquidHours interval');
   const point=(v:string)=>v.includes(':')?zonedEpoch(v.split(':')[0],v.split(':')[1],tz):zonedEpoch(date,v,tz);
   const start=point(parts[0]),end=point(parts[1]);if(!Number.isFinite(start)||end<=start)throw Error('Invalid IB session');result.push({start,end});
  }
 }return result;
}
export class Minutes{
 private bucket=-1;private next=-1;private count=0;private close=0;
 reset(){this.bucket=-1;this.next=-1;this.count=0;}
 push(time:number,close:number):{time:number;close:number}|null{
  const minute=Math.floor(time/60)*60;
  if(minute!==this.bucket){this.bucket=minute;this.count=0;this.next=minute;}
  if(time!==this.next){this.count=-100;this.next=time+5;return null;}
  this.next=time+5;this.count++;this.close=close;
  return this.count===12?{time:minute,close:this.close}:null;
 }
}
