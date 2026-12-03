import {readFile,mkdir,writeFile,stat,rm,readdir} from 'node:fs/promises';
import {join,resolve,sep} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {readJson,atomicJson} from './compatibility.mjs';
import {digest} from './release-store.mjs';
import {launchPackaged} from './packaged-client.mjs';
import {checkCapabilities} from './shell-capabilities.mjs';
import {updaterHealth} from './updater-health.mjs';
import {mountTheme} from './media-delivery.mjs';

const run=promisify(execFile);
export const SHELL_SELECTORS=['WorkspaceContent-dnr6uY','MainContentViewport-OinMfT','LeftPanel-e8ghK3','ComposerLayoutRoot-XCKS7O','data-app-shell-main-surface'];
export async function archiveIdentity(path){const s=await stat(path,{bigint:true});return {path,size:String(s.size),mtime:String(s.mtimeNs),ctime:String(s.ctimeNs),ino:String(s.ino)};}
function same(a,b){return a&&b&&Object.keys(b).every(k=>a[k]===b[k]);}
// Packaging is not a UI contract. Cover split archives in cache invalidation,
// but validate the styles actually loaded by the native renderer.
export async function applicationIdentity(pkg){
 const resources=join(pkg.path,'app','resources');
 const archives=(await readdir(resources)).filter(name=>name.endsWith('.asar')).sort();
 return Promise.all([join(pkg.path,'app','ChatGPT.exe'),...archives.map(name=>join(resources,name))].map(archiveIdentity));
}
const sameApplication=(a,b)=>Array.isArray(a)&&a.length===b.length&&a.every((v,i)=>same(v,b[i]));
export const LIVE_STYLES_SOURCE=`(()=>{
 if(location.protocol!=='app:'||location.hostname!=='-'||location.pathname!=='/index.html'||top!==window)throw Error('Unexpected renderer');
 const seen=new Set(),sources=[];let bytes=0;
 function collect(sheet){
  if(seen.has(sheet))return;seen.add(sheet);
  if(sheet.href){const url=new URL(sheet.href,location.href);if(url.protocol!=='app:'||url.hostname!=='-')return;}
  let rules;try{rules=sheet.cssRules;}catch{return;}
  for(const rule of rules){const text=rule.cssText;bytes+=text.length;if(bytes>16*1024*1024)throw Error('Native styles exceed limit');sources.push(text);if(rule.styleSheet)collect(rule.styleSheet);}
 }
 for(const sheet of [...document.styleSheets,...document.adoptedStyleSheets])collect(sheet);
 return sources.join('\\n');
})()`;
export function checkContract(actual,contract){
 if(contract?.schema===2){for(const capability of contract.capabilities)if(!actual.capabilities?.includes(capability))throw Error('Unsupported shell capability: '+capability);return true;}
 if(contract?.schema!==1||!contract.selectors)throw Error('Shell contract missing');
 for(const selector of SHELL_SELECTORS){const value=actual[selector];if(!value?.count||!contract.selectors[selector]?.includes(value.sha256))throw Error('Application layout changed: '+selector);}
 return true;
}
export async function cachedCompatibility(root,pkg,release){
 if(pkg.family!=='OpenAI.Codex_2p2nqsd0c76g0')return null;
 const identities=await applicationIdentity(pkg);
 const cache=await readJson(join(root,'local-compatibility.json'),{records:[]});
 const key=digest(Buffer.from(release.envelope.payload));
 const record=cache.records.find(r=>r.protocol===3&&r.packageVersion===pkg.version&&r.release===key&&sameApplication(r.identities,identities));
 return record||null;
}
export async function ensureCompatible({root,pkg,release,mediaPath,ui,signal,force=false}){
 if(pkg.family!=='OpenAI.Codex_2p2nqsd0c76g0')throw Error('Unexpected application package');
 if(!force){const cached=await cachedCompatibility(root,pkg,release);if(cached)return {...cached,cached:true};}
 signal?.throwIfAborted();ui?.update({title:'正在验证',english:'Verifying',detail:'检查应用兼容性',progress:null});
 const identities=await applicationIdentity(pkg),contract=await readJson(join(release.directory,'shell-contract.json'),null);
 signal?.throwIfAborted();
 const testRoot=join(root,'probes',Date.now()+'-'+process.pid),profile=join(testRoot,'browser'),data=join(testRoot,'codex');
 await mkdir(profile,{recursive:true});await mkdir(data,{recursive:true});
 ui?.update({title:'正在验证',english:'Verifying',detail:'确认连接与界面恢复',progress:null});
 const client=await launchPackaged(pkg,['--user-data-dir='+profile,'--no-first-run'],{CODEX_ELECTRON_USER_DATA_PATH:profile,CODEX_HOME:data,CODEX_SQLITE_HOME:join(data,'sqlite')},{hostPath:join(release.directory,'PackageHost.exe'),signal,onRetry:()=>ui?.update({detail:'正在重新连接应用'})});
 ui?.update({probePid:client.child.pid});const result={passed:false,pid:client.child.pid};
 const cancel=()=>{if(!client.closed)void run('taskkill.exe',['/PID',String(client.child.pid),'/T','/F'],{windowsHide:true}).catch(()=>{});};signal?.addEventListener('abort',cancel,{once:true});
 const until=async(fn,message)=>{const end=Date.now()+30000;while(Date.now()<end){signal?.throwIfAborted();const value=await fn();if(value)return value;await delay(100);}throw Error(message);};
 const measure="(()=>({attribute:document.documentElement.getAttribute('data-linker-pearl'),background:getComputedStyle(document.body).backgroundImage,nodes:document.querySelectorAll('[id^=linker-pearl-v4-]').length}))()";
 try{
  result.browser=await client.call('Browser.getVersion');
  const target=await until(async()=>(await client.call('Target.getTargets')).targetInfos.find(t=>t.type==='page'&&/^app:\/\/-\/index\.html(?:[?#]|$)/.test(t.url)),'Main page unavailable');
  const session=(await client.call('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
  // Login availability depends on the network; local theme verification must not.
  await until(()=>client.evaluate(session,"document.readyState==='complete'&&document.getElementById('root')?.childElementCount>0"),'Application renderer did not become ready');
  // Lazy native styles may arrive after the root appears. Validate before
  // injecting our own CSS, which must never make a missing capability pass.
  const stylesDeadline=Date.now()+15000;let stylesError;
  do{
   signal?.throwIfAborted();
   const styles=await client.evaluate(session,LIVE_STYLES_SOURCE);
   try{result.capabilities=checkCapabilities(styles);checkContract(result,contract);stylesError=null;break;}
   catch(error){stylesError=error;await delay(400);}
  }while(Date.now()<stylesDeadline);
  if(stylesError)throw stylesError;
  const before=await client.evaluate(session,measure),runtime=await readFile(join(release.directory,'runtime.js'),'utf8'),media=JSON.parse(await readFile(mediaPath,'utf8'));
  const {mounted,delivery}=await mountTheme(client,session,runtime,media,{binding:'__linker_compatibility_probe',config:{language:'zh',sound:false},playIntro:true});
  if(!mounted?.installed)throw Error('Theme mount failed');
  await until(async()=>(await client.evaluate(session,'window.__linkerThemeV4?.status()')).introStage==='ready','Theme did not become ready');
  await delivery;signal?.throwIfAborted();
  await client.evaluate(session,'window.__linkerThemeV4.dispose();true');
  const restored=await client.evaluate(session,measure);
  if(JSON.stringify(restored)!==JSON.stringify(before))throw Error('Theme did not restore the native page');
  result.packageIdentity=client.identity;result.updater=await updaterHealth(client.child.pid,{since:client.startedAt});
  if(result.updater.status==='unavailable')throw Error('Official updater unavailable in packaged probe');
  result.passed=true;
 }catch(error){result.error=error.message;throw error;}
 finally{
  signal?.removeEventListener('abort',cancel);if(!client.closed)await run('taskkill.exe',['/PID',String(client.child.pid),'/T','/F'],{windowsHide:true}).catch(()=>{});
  client.disconnect();ui?.update({probePid:0});await writeFile(join(testRoot,'result.json'),JSON.stringify(result,null,2));
  // Delete only the two generated profiles inside this owned probe directory.
  for(const generated of [profile,data]){const target=resolve(generated);if(!target.startsWith(resolve(root,'probes')+sep)||!target.startsWith(resolve(testRoot)+sep))throw Error('Unexpected probe cleanup path');await rm(target,{recursive:true,force:true,maxRetries:3,retryDelay:100}).catch(()=>{});}
 }
 if(!sameApplication(identities,await applicationIdentity(pkg)))throw Error('Application changed during verification');
 const record={protocol:3,packageVersion:pkg.version,release:digest(Buffer.from(release.envelope.payload)),identities,capabilities:result.capabilities,packageIdentity:result.packageIdentity,updater:result.updater.status,verifiedAt:new Date().toISOString(),method:'live-renderer-packaged-runtime-and-restore'};
 const path=join(root,'local-compatibility.json'),cache=await readJson(path,{records:[]});
 await atomicJson(path,{records:[record,...cache.records.filter(r=>!(r.packageVersion===record.packageVersion&&r.release===record.release))].slice(0,12)});
 return {...record,cached:false};
}
