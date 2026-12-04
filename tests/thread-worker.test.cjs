const {test}=require('node:test');const assert=require('node:assert/strict');const {readFileSync}=require('node:fs');const vm=require('node:vm');

// Models the Firefox defect: a transferred canvas refuses every getContext call
// after the one that created its context on a worker.
function defectiveCanvas(){
 return class OffscreenCanvas{
  getContext(type,options){
   this.calls=(this.calls||0)+1;
   if(this.created){
    if(this.created.type!==type)return null;
    const error=new Error('Cannot update created context to different thread');error.name='InvalidStateError';throw error;
   }
   if(type==='unsupported')return null;
   this.created={type,options,canvas:this};return this.created;
  }
 };
}
function thread(){
 const imports=[];const context={WeakMap,OffscreenCanvas:defectiveCanvas(),importScripts:path=>imports.push(path)};
 context.self=context;vm.createContext(context);
 vm.runInContext(readFileSync('internal/overlay/web/server-thread.js','utf8'),context);
 return {context,imports};
}

test('runtime threads return the existing context of a canvas without asking the browser again',()=>{
 const {context,imports}=thread();
 const canvas=new context.OffscreenCanvas(),other=new context.OffscreenCanvas();
 const first=canvas.getContext('2d',{alpha:false});
 assert.equal(first.type,'2d');assert.deepEqual(first.options,{alpha:false});
 assert.equal(canvas.getContext('2d'),first);assert.equal(canvas.getContext('2d'),first);
 assert.equal(canvas.calls,1);
 assert.equal(canvas.getContext('webgl2'),null,'another context type still gets the browser answer');
 assert.equal(other.getContext('webgl2').canvas,other,'contexts are kept per canvas');
 assert.deepEqual(imports,['./orcaslicer.js']);
});

test('a refused context is not remembered',()=>{
 const {context}=thread();const canvas=new context.OffscreenCanvas();
 assert.equal(canvas.getContext('unsupported'),null);
 assert.equal(canvas.getContext('2d').type,'2d');
});

test('the shim is installed before the pristine runtime loads',()=>{
 let patched;const context={WeakMap,OffscreenCanvas:defectiveCanvas()};const native=context.OffscreenCanvas.prototype.getContext;
 context.importScripts=()=>{patched=context.OffscreenCanvas.prototype.getContext!==native};
 context.self=context;vm.createContext(context);
 vm.runInContext(readFileSync('internal/overlay/web/server-thread.js','utf8'),context);
 assert.equal(patched,true);
});

function page(){
 const created=[];
 class Worker{constructor(url,options){created.push({url:String(url),options});this.native=true}}
 Worker.prototype.postMessage=function(){};
 const context={URL,Worker,ORCA_RUNTIME:'/mounted/orca/2.3.2-oto34s4/',location:{href:'http://host/mounted/'}};
 context.window=context;vm.createContext(context);
 vm.runInContext(readFileSync('internal/overlay/web/server-threads.js','utf8'),context);
 return {context,created,Worker};
}

test('runtime threads start through the host thread script beside the runtime',()=>{
 const {context,created,Worker}=page();
 const worker=new context.Worker('http://host/mounted/orca/2.3.2-oto34s4/orcaslicer.js',{workerData:'em-pthread',name:'em-pthread'});
 assert.deepEqual(created,[{url:'http://host/mounted/orca/2.3.2-oto34s4/server-thread.js',options:{workerData:'em-pthread',name:'em-pthread'}}]);
 assert.equal(worker instanceof Worker,true);assert.equal(worker instanceof context.Worker,true);
 assert.equal(context.Worker.prototype,Worker.prototype);
});

test('other workers keep their own script',()=>{
 const {context,created}=page();
 new context.Worker('blob:http://host/1');new context.Worker('http://host/mounted/orca/2.3.2-oto34s4/other.js',{name:'helper'});
 assert.deepEqual(created.map(entry=>entry.url),['blob:http://host/1','http://host/mounted/orca/2.3.2-oto34s4/other.js']);
});
