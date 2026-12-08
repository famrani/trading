import {test} from 'node:test';
import assert from 'node:assert/strict';
import {StartTrigger} from './start-trigger.mts';
test('disabled by default',()=>assert.equal(new StartTrigger(undefined,'below').active,true));
test('below threshold is inclusive and latches',()=>{const g=new StartTrigger(100,'below');assert.equal(g.observe(101,1000,1000,true,0),false);assert.equal(g.observe(100,1000,1000,true,0),true);assert.equal(g.active,true);assert.equal(g.observe(99,1000,1000,true,0),false)});
test('above threshold',()=>{const g=new StartTrigger(100,'above');assert.equal(g.observe(99,1000,1000,true,0),false);assert.equal(g.observe(100,1000,1000,true,0),true)});
test('blocks held, short, unconfirmed, stale and future quotes',()=>{for(const [time,now,ready,pos] of [[1000,1000,true,1],[1000,1000,true,-1],[1000,1000,false,0],[1000,20000,true,0],[5000,1000,true,0]] as const){const g=new StartTrigger(100,'below');assert.equal(g.observe(99,time,now,ready,pos),false);assert.equal(g.active,false)}});
test('rejects invalid thresholds and prices',()=>{for(const p of [0,-1,NaN,Infinity]){assert.throws(()=>new StartTrigger(p,'below'));assert.equal(new StartTrigger(100,'below').observe(p,1000,1000,true,0),false)}});
