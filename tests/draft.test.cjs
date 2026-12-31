const {test}=require('node:test');const assert=require('node:assert/strict');const {readFileSync}=require('node:fs');const vm=require('node:vm');
const core=require('../internal/overlay/web/server-core.js');
const CONF='/home/web_user/.OrcaSlicer/OrcaSlicer.conf';
// The smallest file system the module needs: files by absolute path, directories implied.
function fakeFS(files=new Map()){
 const dir=path=>[...files.keys()].some(name=>name.startsWith(path+'/'));
 return {files,
  lstat(path){if(files.has(path))return {mode:1};if(dir(path))return {mode:2};throw Object.assign(Error('missing'),{errno:44})},
  isLink:()=>false,isDir:mode=>mode===2,isFile:mode=>mode===1,
  readdir(path){return ['.','..',...new Set([...files.keys()].filter(name=>name.startsWith(path+'/')).map(name=>name.slice(path.length+1).split('/')[0]))]},
  readFile(path){if(!files.has(path))throw Error('missing '+path);return files.get(path)},
  mkdirTree(){},
  writeFile(path,bytes){files.set(path,bytes);this.close({path,flags:1})},
  close(){},rename(from,to){files.set(to,files.get(from));files.delete(from)},unlink(path){files.delete(path)},
  // what the program does: write a file and close it
  nativeWrite(path,text){files.set(path,new TextEncoder().encode(text));this.close({path,flags:1})},
 };
}
function start({hash='',conf={app:{last_backup_path:'/tmp/orcaslicer_model/Mon_Jan_01/10_00_00#42#1'}},server=new Map(),failGet=null}={}){
 const FS=fakeFS();if(conf)FS.files.set(CONF,new TextEncoder().encode(JSON.stringify(conf)+'\n# MD5 checksum 0123456789ABCDEF0123456789ABCDEF\n'));
 const requests=[],state={now:1000000,project:null,hydrated:false,nativeReady:false};
 const workspace={get hydrated(){return state.hydrated},get nativeReady(){return state.nativeReady},get projectId(){return state.project},
  async hydrate(restore){await restore({files:[]},[]);state.hydrated=true},
  async request(path,init={}){
   const method=init.method||'GET',id=decodeURIComponent(path.slice('/drafts/'.length));requests.push(method+' '+path);
   if(method==='PUT'){server.set(id,init.body.slice());return {}}
   if(method==='DELETE'){server.delete(id);return {}}
   if(failGet)throw failGet;
   if(!server.has(id))throw Object.assign(Error('missing'),{status:404});
   const bytes=server.get(id);return {arrayBuffer:async()=>bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength)};
  }};
 const location={hash,pathname:'/app/',search:'?x=1'},warnings=[];
 class History{replaceState(_state,_title,address){const at=address.indexOf('#');location.hash=at<0?'':address.slice(at)}}
 const context={Module:{serverWorkspace:workspace,preRun:[],FS},OrcaServerCore:core,location,history:new History(),History,URLSearchParams,TextDecoder,TextEncoder,Uint8Array,
  crypto:{getRandomValues:bytes=>bytes.fill(0xab)},Date:{now:()=>state.now},console:{warn:text=>warnings.push(text)},
  setInterval:()=>0,MutationObserver:class{observe(){}},document:{title:'Untitled',querySelector:()=>({})}};
 vm.createContext(context);vm.runInContext(readFileSync('internal/overlay/web/server-draft.js','utf8'),context);
 for(const run of context.Module.preRun)run();
 return {FS,state,workspace,server,requests,location,warnings,document:context.document,draft:()=>workspace.draft,
  async ready(){await workspace.hydrate(async()=>{});state.nativeReady=true}};
}
const ID='d_'+'ab'.repeat(16),FOLDER='/tmp/orcaslicer_model/Mon_Jan_01/11_00_00#42#2';
function edit(t,text='model'){t.FS.nativeWrite(FOLDER+'/3D/Objects/cube.model',text);t.FS.nativeWrite(FOLDER+'/.3mf',text+'-project');t.FS.nativeWrite(FOLDER+'/lock.txt','42');t.document.title='*cube'}
const stored=t=>Object.fromEntries(core.unpackDraft(t.server.get(ID)).map(file=>[file.path,new TextDecoder().decode(file.bytes)]));

test('an edited unsaved project is copied to the server once its backup is complete and quiet, and linked in the address',async()=>{
 const t=start();await t.ready();
 await t.draft().tick();assert.deepEqual(t.requests,[],'an untouched program saves nothing');
 t.FS.nativeWrite(FOLDER+'/lock.txt','42');t.document.title='*cube';t.state.now+=5000;
 await t.draft().tick();assert.deepEqual(t.requests,[],'no project file yet');
 edit(t);await t.draft().tick();assert.deepEqual(t.requests,[],'the program may still be writing');
 t.state.now+=2000;await t.draft().tick();
 assert.deepEqual(t.requests,['PUT /drafts/'+ID]);assert.equal(t.location.hash,'#draft='+ID);assert.equal(t.draft().id,ID);
 assert.deepEqual(stored(t),{'.3mf':'model-project','3D/Objects/cube.model':'model','lock.txt':'42'});
 await t.draft().tick();assert.equal(t.requests.length,1,'nothing changed, nothing sent');
 edit(t,'second');t.state.now+=2000;await t.draft().tick();
 assert.equal(t.requests.length,2);assert.equal(stored(t)['.3mf'],'second-project');assert.equal(t.location.hash,'#draft='+ID,'the same draft is replaced');
});

test('other parts of the address stay; a failed save is tried again',async()=>{
 const t=start({hash:'#view=3'});await t.ready();edit(t);t.state.now+=2000;
 const request=t.workspace.request;t.workspace.request=async()=>{throw Error('offline')};
 await t.draft().tick();assert.equal(t.location.hash,'#view=3');assert.equal(t.draft().id,null);assert.match(t.warnings[0],/offline/);
 t.workspace.request=request;await t.draft().tick();
 assert.equal(t.location.hash,'#view=3&draft='+ID);assert.ok(t.server.has(ID));
});

test('saving the project under a server identity gives the draft up',async()=>{
 const t=start();await t.ready();edit(t);t.state.now+=2000;await t.draft().tick();assert.ok(t.server.has(ID));
 t.state.project='f_1';t.document.title='cube';await t.draft().tick();
 assert.equal(t.server.has(ID),false);assert.equal(t.location.hash,'');assert.equal(t.draft().id,null);
 // a saved project is not drafted, edited or not
 edit(t,'later');t.state.now+=2000;await t.draft().tick();assert.equal(t.server.size,0);assert.equal(t.location.hash,'');
});

test('emptying the project gives the draft up, and the next unsaved project gets a draft again',async()=>{
 const t=start();await t.ready();edit(t);t.state.now+=2000;await t.draft().tick();
 t.document.title='Untitled';await t.draft().tick();
 assert.equal(t.server.has(ID),false);assert.equal(t.location.hash,'');
 edit(t,'new');t.state.now+=2000;await t.draft().tick();
 assert.equal(stored(t)['.3mf'],'new-project');assert.equal(t.location.hash,'#draft='+ID);
});

test('a linked draft is put back into the folder the program will look into, before the program starts',async()=>{
 const server=new Map([[ID,core.packDraft([{path:'.3mf',bytes:new TextEncoder().encode('P')},{path:'3D/Objects/a.model',bytes:new TextEncoder().encode('A')}])]]);
 const t=start({hash:'#draft='+ID,server});
 let before=null;await t.workspace.hydrate(async()=>{before=t.FS.files.size});
 assert.equal(before,1,'the workspace is restored first');
 const target='/tmp/orcaslicer_model/Mon_Jan_01/10_00_00#42#1';
 assert.equal(new TextDecoder().decode(t.FS.files.get(target+'/.3mf')),'P');assert.equal(new TextDecoder().decode(t.FS.files.get(target+'/3D/Objects/a.model')),'A');
 // Until the person answered the restore question and changed something, the draft stays.
 t.state.nativeReady=true;t.state.now+=60000;await t.draft().tick();await t.draft().tick();
 assert.ok(t.server.has(ID));assert.equal(t.location.hash,'#draft='+ID);assert.deepEqual(t.requests,['GET /drafts/'+ID]);
 // Restored and edited: the same draft goes on.
 edit(t,'restored');t.state.now+=2000;await t.draft().tick();
 assert.equal(stored(t)['.3mf'],'restored-project');assert.equal(t.location.hash,'#draft='+ID);
});

test('a draft link that leads nowhere is dropped; a server that cannot be reached keeps it',async()=>{
 let t=start({hash:'#draft='+ID+'&view=3'});await t.ready();
 assert.equal(t.location.hash,'#view=3');assert.equal(t.draft().id,null);
 t=start({hash:'#draft='+ID,server:new Map([[ID,new Uint8Array([1,2,3,4,5])]])});await t.ready();
 assert.equal(t.location.hash,'','a damaged draft is dropped');
 t=start({hash:'#draft=../../config'});assert.equal(t.location.hash,'','an id of another shape is never requested');await t.ready();assert.deepEqual(t.requests,[]);
 t=start({hash:'#draft='+ID,failGet:Object.assign(Error('bad gateway'),{status:502})});await t.ready();
 assert.equal(t.location.hash,'#draft='+ID);assert.match(t.warnings[0],/bad gateway/);
});

test('a draft is not put back next to a project link, nor outside the backup folder',async()=>{
 const packed=core.packDraft([{path:'.3mf',bytes:new Uint8Array([1])}]);
 let t=start({hash:'#project=f_1&draft='+ID,server:new Map([[ID,packed]])});await t.ready();
 assert.deepEqual(t.requests,[]);assert.equal(t.FS.files.size,1);
 for(const path of ['/home/web_user/elsewhere','/tmp/orcaslicer_model/../../etc','/tmp/orcaslicer_model',undefined]){
  t=start({hash:'#draft='+ID,server:new Map([[ID,packed]]),conf:{app:{last_backup_path:path}}});await t.ready();
  assert.equal(t.FS.files.size,1,String(path));
 }
});
