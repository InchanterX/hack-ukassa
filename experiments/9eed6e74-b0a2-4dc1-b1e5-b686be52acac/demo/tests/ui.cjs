// DOM simulation: execute the shipped JS handlers and observe quota/status changes.
const fs=require('fs'), vm=require('vm'), assert=require('assert');
const js=fs.readFileSync(process.argv[2]+'/static/app.js','utf8');
const html=fs.readFileSync(process.argv[2]+'/static/index.html','utf8');
assert(html.includes('id="retry-init"'));
const nodes={};
function node(id){return nodes[id]??={hidden:false,disabled:false,textContent:'',value:'',append(){},replaceChildren(){},setAttribute(){}};}
let fail=true, calls=[], count=0, generation='success';
const status=()=>({active_version:'confirmed-old',variant:'A',generation_count:count,generation_limit:3});
const context={document:{getElementById:node,createElement:()=>node(Symbol())},
 window:{location:{origin:'https://public.example'}}, URL, Map, BigInt, crypto:{randomUUID:()=> 'uuid'},
 fetch:async(path)=>{
   calls.push(path);
   if(path==='/sessions/buyer' && fail) return {ok:false,json:async()=>({detail:'cross-origin mutation rejected'})};
   if(path==='/status') return {ok:true,json:async()=>status()};
   if(path==='/integrations/generate') {
     if(count<3) count++;
     if(generation==='failure') return {ok:false,json:async()=>({generation:{errors:['coverage: missing=get_order']}})};
     if(generation==='limit') return {ok:false,json:async()=>({detail:'three new generations per process limit reached'})};
     return {ok:true,json:async()=>({id:'candidate-new',configuration:{capabilities:{},warnings:[],unsupported:[]}})};
   }
   return {ok:true,json:async()=>({role:'buyer'})};
 }};
vm.runInNewContext(js,context);
(async()=>{
 await new Promise(setImmediate);
 assert.equal(node('status').textContent,'Не удалось подключиться.');
 assert.equal(node('retry-init').hidden,false);
 assert.match(node('error').textContent,/Ошибка подключения/);
 fail=false; await node('retry-init').onclick();
 assert.equal(node('retry-init').hidden,true); assert.equal(node('error').hidden,true);
 assert.deepEqual(calls,['/sessions/buyer','/sessions/buyer','/status']);
 vm.runInNewContext('state.operator=true',context);
 for(const [mode,expected] of [['success',1],['failure',2],['failure',3],['limit',3]]) {
   generation=mode; calls=[];
   await node('generate-button').onclick();
   // The handler schedules work; wait for its finite fetch/microtask chain to settle.
   await new Promise(setImmediate);
   assert.deepEqual(calls,['/integrations/generate','/status']);
   assert.match(node('status').textContent,new RegExp(`генераций ${expected}/3`));
   assert.match(node('status').textContent,/Активная версия: confirmed-old/);
   assert.equal(node('error').hidden,mode==='success');
   if(mode==='failure') assert.match(node('error').textContent,/missing=get_order/);
   if(mode==='limit') assert.match(node('error').textContent,/limit reached/);
   if(expected===3) assert.match(node('status').textContent,/Лимит исчерпан/);
   assert.equal(vm.runInNewContext('state.candidate.id',context),'candidate-new');
 }
 console.log('UI initialization, generation success/rejection/limit and unchanged active plan: PASS');
})().catch(error=>{console.error(error);process.exitCode=1;});
