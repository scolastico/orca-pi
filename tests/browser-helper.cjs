const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const {once}=require('node:events');
const {chromium}=require('playwright');
async function startHost(options={}){
 const child=spawn('go',['run','./tests/browserhost'],{stdio:['pipe','pipe','inherit'],env:{...process.env,...options}});
 const closed=once(child,'close');
 const lines=createInterface({input:child.stdout});
 const origin=await Promise.race([once(lines,'line').then(([line])=>line),closed.then(([code])=>{throw Error('fixture exited '+code)})]);
 lines.close();
 return {origin,async close(){child.stdin.end();const [code]=await closed;if(code!==0)throw Error('fixture exited '+code)}};
}
async function launch(){return chromium.launch({executablePath:process.env.CHROMIUM||undefined,headless:true,args:['--enable-features=WebAssemblyJSPI','--enable-unsafe-swiftshader']})}
async function localContext(browser,origin,options={}){
 const context=await browser.newContext(options);
 await context.route('**/*',route=>{
  const url=route.request().url();
  return url.startsWith(origin+'/')||/^(blob:|data:|about:)/.test(url)?route.continue():route.abort();
 });
 return context;
}
async function proxyBrowserLocation(context){
 // Reproduce omo UI's injected top-level location notifier. Its custom-scheme
 // navigation triggers the browser's real beforeunload guard before the host
 // can cancel it. A renderer keyboard event alone cannot exercise this path.
 await context.addInitScript(()=>{
  if(window!==window.top)return;
  const changed=()=>{window.location.href='omo-ui:location'};
  for(const method of ['pushState','replaceState']){
   const original=history[method];
   history[method]=function(...args){const result=original.apply(this,args);changed();return result};
  }
  window.addEventListener('popstate',changed);
  window.addEventListener('hashchange',changed);
 });
}
module.exports={startHost,launch,localContext,proxyBrowserLocation};
