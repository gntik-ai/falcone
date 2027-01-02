// Usage: node tests/support/record-continuation-previews.mjs /path/to/compiled/engine/graph
// The graph modules must be compiled from the supplied engine revision 0d48a35.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const graph = pathToFileURL(resolve(process.argv[2]) + '/');
const { interpret } = await import(new URL('index.js', graph));
const { continuation } = await import(new URL('resume.js', graph));
import {writeFileSync} from 'node:fs';
const task=id=>({id,type:'task',taskType:'functions.invoke',input:{actionId:'echo',params:{}}});
const fixtures=[];
for(const name of ['fail-fast loop','loop inside parallel','parallel aborted sibling','continue loop','collision wrapped item']) {
 const collision=JSON.stringify(['map','m',0]);
 const item=i=> i===0&&name==='collision wrapped item'?JSON.stringify([collision]):JSON.stringify(['map','m',i]);
 const map={id:'m',type:'map',collection:'[1,2,3]',maxItems:3,maxConcurrency:2,failurePolicy:{mode:name==='continue loop'?'continue':'fail-fast'},body:task('body')};
 let steps=name==='parallel aborted sibling'?[{id:'p',type:'parallel',branches:['a','b','c']},task('a'),task('b'),task('c')]:name==='loop inside parallel'?[{id:'p',type:'parallel',branches:['m','sibling']},map,task('sibling')]:[map];
 if(name==='collision wrapped item')steps.push(task(collision));
 const plan={interpreterVersion:'beta-graph-v1',graph:{nodes:steps}};
 const events=[];
 let r;
 const send=event=>{r=interpret(plan,r?.state,{now:100+events.length,...event});events.push(...r.events)};
 send({kind:'start',input:{}});
 if(name==='parallel aborted sibling') {send({kind:'completed',nodeId:'a',output:'A'});send({kind:'failed',nodeId:'b',error:{code:'FAILED',retryable:false}})}
 else {send({kind:'completed',nodeId:item(0),output:'zero'});
 if(name==='continue loop') {send({kind:'failed',nodeId:item(1),error:{code:'FAILED',retryable:false}});r.state.runDeadline=1000;send({kind:'timer',nodeId:'',operationId:'',timerKind:'runTimeout',now:1000})}
 else send({kind:'failed',nodeId:item(1),error:{code:'FAILED',retryable:false}});
 }
 const prepared=continuation(plan,r.state);if(!prepared)throw Error(name);
 // Same graph-node projection as getRunNodes in engine src/runs/controls.ts.
 const failing=new Set();for(const a of Object.values(r.state.activations))if(a.mapIndex!==undefined&&a.parent===r.state.error?.nodeId&&a.mapIndex===r.state.error.index)failing.add(a.id);
 for(let id=r.state.error?.nodeId;id&&r.state.activations[id]&&!failing.has(id);id=r.state.activations[id].parent)failing.add(id);
 const nodes=steps.map(n=>{const a=r.state.activations[n.id];const error=a?.error??(r.state.error?.nodeId===n.id?r.state.error:undefined);return {nodeId:n.id,status:!a?'skipped':a.done?(!a.aborted?(a.error===undefined?'done':'failed'):failing.has(n.id)||a.error!==undefined?'failed':'cancelled'):'running',...(error?{error}:{}),...(a?.output!==undefined&&!a.aborted&&!a.error?{output:a.output}:{})}});
 fixtures.push({name,steps,nodes,events,error:r.state.error,resumedFrom:prepared.resumedFrom,kept:[...Object.values(prepared.state.activations).filter(a=>a.reused&& !['sequence','parallel','branch','map'].includes(steps.find(n=>n.id===a.id)?.type)).map(a=>a.id),...prepared.state.reusedMapItems]});
}
writeFileSync(new URL('../fixtures/workflow-continuation-previews.json', import.meta.url),JSON.stringify({engine:'0d48a35',source:'interpret() event log, getRunNodes graph projection (controls.ts), and continuation().resumedFrom',fixtures},null,2)+'\n');
