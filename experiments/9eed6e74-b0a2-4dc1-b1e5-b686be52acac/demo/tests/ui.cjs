const fs=require('fs'), vm=require('vm'), assert=require('assert');
const js=fs.readFileSync(process.argv[2]+'/static/app.js','utf8');
const html=fs.readFileSync(process.argv[2]+'/static/index.html','utf8');
assert(html.includes('id="retry-init"'));
const nodes={};
function node(id){return nodes[id]??={hidden:false,disabled:false,textContent:'',value:'',append(){},replaceChildren(){},setAttribute(){}};}
let fail=true, calls=[];
const context={document:{getElementById:node,createElement:()=>node(Symbol())},
 window:{location:{origin:'https://public.example'}}, URL, Map, BigInt, crypto:{randomUUID:()=> 'uuid'},
 fetch:async(path)=>{calls.push(path); if(path==='/sessions/buyer' && fail) return {ok:false,json:async()=>({detail:'cross-origin mutation rejected'})}; return {ok:true,json:async()=>path==='/status'?{active_version:null,variant:null,generation_count:0}:{role:'buyer'}};}};
vm.runInNewContext(js,context);
(async()=>{await new Promise(setImmediate); assert.equal(node('status').textContent,'Не удалось подключиться.'); assert.equal(node('retry-init').hidden,false); assert.match(node('error').textContent,/Ошибка подключения/); fail=false; await node('retry-init').onclick(); assert.equal(node('retry-init').hidden,true); assert.equal(node('error').hidden,true); assert.match(node('status').textContent,/Активная версия/); assert.deepEqual(calls,['/sessions/buyer','/sessions/buyer','/status']); context.fetch=async(path)=>({ok:true,json:async()=>({active_version:null,variant:null,generation_count:3,generation_limit:3})});
await vm.runInNewContext('work(async()=>{throw new Error("rejected")})',context);
assert.match(node('error').textContent,/rejected/); assert.match(node('status').textContent,/3\/3.*Лимит исчерпан/);
console.log('UI initialization, failed operation and quota: PASS');})().catch(e=>{console.error(e);process.exitCode=1;});
