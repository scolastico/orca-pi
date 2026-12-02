const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const {once}=require('node:events');
const {chromium}=require('playwright');
async function startHost(){
 const child=spawn('go',['run','./tests/browserhost'],{stdio:['pipe','pipe','inherit']});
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
module.exports={startHost,launch,localContext};
