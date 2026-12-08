import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
test('bot adapter: startup, account filtering, trigger reset and duplicate entry barrier',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'trigger-test-'));
  const callbacks:{fn:()=>void,ms:number}[]=[];
  class MockIB extends EventEmitter {
    placed:any[]=[];
    connect(){} reqManagedAccts(){} reqMktData(){} reqPositions(){} reqOpenOrders(){}
    cancelOrder(){} disconnect(){}
    placeOrder(...args:any[]){this.placed.push(args)}
  }
  const ib=new MockIB();
  const savedInterval=globalThis.setInterval, savedArgv=process.argv;
  (globalThis as any).__mockIB=ib;
  globalThis.setInterval=((fn:()=>void,ms:number)=>{callbacks.push({fn,ms});return 1}) as any;
  process.argv=['node','test','--symbol','SHOP','--account','S','--startPrice','100','--x','1','--y','5','--txDir',dir];
  let source=readFileSync(new URL('./trading-bot-trigger.mts',import.meta.url),'utf8');
  source=source.replace('import ibPackage from "@stoqey/ib";',`const ibPackage = {IBApi: class {constructor(){return (globalThis as any).__mockIB}}, EventName: new Proxy({}, {get:(_,key)=>key})};`);
  source=source.replace("'./start-trigger.mts'",JSON.stringify(new URL('./start-trigger.mts',import.meta.url).href));
  writeFileSync(join(dir,'bot.mts'),source);
  try {
    await import(pathToFileURL(join(dir,'bot.mts')).href);
    ib.emit('nextValidId',10);
    const count=callbacks.length;
    ib.emit('nextValidId',11);
    assert.equal(callbacks.length,count,'no duplicate timers');
    const bucket=callbacks.find(c=>c.ms===60000)!.fn;
    const price=(v:number)=>ib.emit('tickPrice',9101,4,v);
    price(110);bucket();price(109);bucket();assert.equal(ib.placed.length,0);
    ib.emit('managedAccounts','DUH673915');
    ib.emit('position','OTHER',{symbol:'SHOP'},50,100);
    ib.emit('positionEnd');ib.emit('openOrderEnd');
    ib.emit('marketDataType',9101,1);
    const trade=(v:number,t=Date.now())=>ib.emit('tickString',9101,48,`${v};100;${t};100;100;true`);
    trade(99,Date.now()-60000);price(98);bucket();price(97);bucket();assert.equal(ib.placed.length,0,'stale trade cannot activate');
    trade(99);assert.equal(ib.placed.length,0,'trigger itself sends no order');
    price(99);bucket();assert.equal(ib.placed.length,0,'pre-trigger streaks discarded');
    price(98);bucket();assert.equal(ib.placed.length,1);
    assert.equal(ib.placed[0][2].action,'BUY');
    price(97);bucket();assert.equal(ib.placed.length,1,'working entry blocks duplicate buy');
    ib.emit('disconnected');price(96);bucket();assert.equal(ib.placed.length,1);
  } finally {globalThis.setInterval=savedInterval;process.argv=savedArgv;delete (globalThis as any).__mockIB;rmSync(dir,{recursive:true,force:true})}
});
