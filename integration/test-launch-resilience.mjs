import assert from 'node:assert/strict';
import {readFile,access,mkdir,writeFile,rm} from 'node:fs/promises';
import {createConnection,createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {launchPackaged} from './packaged-client.mjs';
import {windowsContext} from './windows-context.mjs';
import {updateCoolingDown} from './release-store.mjs';
const pkg={family:'OpenAI.Codex_2p2nqsd0c76g0',version:'1.2.3.4',path:'C:/test'},identity='OpenAI.Codex_1.2.3.4_x64__2p2nqsd0c76g0';
const sockets=[],requests=[];let starts=0,accepts=0;
async function host({request},options={}){
 requests.push(request);const r=JSON.parse(await readFile(request,'utf8'));
 if(options.late)await delay(options.late);
 const socket=createConnection('\\\\.\\pipe\\'+r.pipe);sockets.push(socket);let buffer='';
 socket.on('error',()=>{});
 socket.on('connect',()=>socket.write(JSON.stringify({hostConnected:true,token:r.token,identity:options.identity||identity})+'\0'));
 socket.on('data',chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf('\0'))>=0){const m=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);if(m.start){starts++;socket.write(JSON.stringify({hostReady:true,token:r.token,identity,pid:123456})+'\0');}if(m.accept)accepts++;}});
 if(options.linger)return new Promise(()=>{});
}
try{
 const first=await launchPackaged(pkg,[],{},{timeoutMs:1000,activate:args=>host(args,{linger:true})});
 await delay(20);assert.equal(first.identity,identity);assert.equal(accepts,1);first.disconnect();
 let attempts=0;const retried=await launchPackaged(pkg,[],{},{timeoutMs:100,activate:args=>host(args,{late:++attempts===1?160:0})});
 await delay(20);assert.equal(attempts,2);assert.equal(starts,2,'Late host must not receive permission to start');retried.disconnect();
 let rejected=0;await assert.rejects(()=>launchPackaged(pkg,[],{},{timeoutMs:300,activate:args=>{rejected++;return host(args,{identity:'OpenAI.Codex_9.9.9.9_x64__2p2nqsd0c76g0'});}}),/identity/);assert.equal(rejected,1);
 const abort=new AbortController();let cancelled=0;
 await assert.rejects(()=>launchPackaged(pkg,[],{},{timeoutMs:300,signal:abort.signal,activate:async({request})=>{requests.push(request);cancelled++;abort.abort(Error('cancelled'));}}),/cancelled/);assert.equal(cancelled,1);
 for(const request of requests)await assert.rejects(()=>access(request));
 const now=Date.now(),failed={rejectedVersion:'0.7.1',packageVersion:'1.2.3.4',retryAfter:now+300000};
 assert.equal(updateCoolingDown(failed,'0.7.1','1.2.3.4',now),true);
 assert.equal(updateCoolingDown(failed,'0.7.1','1.2.3.5',now),false);
 assert.equal(updateCoolingDown(failed,'0.7.1','1.2.3.4',now+300001),false);
 assert.equal(updateCoolingDown({rejectedVersion:'0.7.1'},'0.7.1','1.2.3.4'),false);
 console.log(JSON.stringify({passed:true,hostHandshakeOverridesLingeringPowerShell:true,preLaunchTimeoutRetriedOnce:true,lateHostCannotStartApp:true,wrongIdentityNotRetried:true,cancellationCleansRequest:true,rejectedUpdateExpires:true,newOfficialVersionRetries:true}));
}finally{for(const socket of sockets)socket.destroy();}

if(process.argv.includes('--real-handoff')){
 const actual=(await windowsContext()).package,root=resolve('integration/verification/handoff-'+Date.now());await mkdir(root,{recursive:true});
 const request=join(root,'request.json'),pipe='Linker.Test.Handoff.'+process.pid,token='handoff-test-'+Date.now();let pid,done;
 const outcome=new Promise(resolve=>done=resolve),server=createServer(socket=>{let buffer='';socket.on('error',()=>{});socket.on('data',chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf('\0'))>=0){const m=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);if(m.hostConnected)socket.write(JSON.stringify({start:true,token})+'\0');if(m.hostReady){pid=m.pid;socket.destroy();done();}}});});
 await new Promise(resolve=>server.listen('\\\\.\\pipe\\'+pipe,resolve));
 try{
  const profile=join(root,'browser');await mkdir(profile,{recursive:true});
  await writeFile(request,JSON.stringify({pipe,token,executable:join(actual.path,'app','ChatGPT.exe'),expectedVersion:actual.version,args:['--user-data-dir='+profile,'--no-first-run'],env:{CODEX_ELECTRON_USER_DATA_PATH:profile,CODEX_HOME:join(root,'codex')},debug:true,deadline:Date.now()+20000}));
  await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-File',resolve('integration/package-launch.ps1'),'-Family',actual.family,'-HostPath',resolve('integration/bundle/PackageHost.exe'),'-RequestPath',request],{windowsHide:true,timeout:20000});
  await Promise.race([outcome,delay(20000).then(()=>{throw Error('Host did not start');})]);
  let alive=true;for(let i=0;i<60;i++){try{process.kill(pid,0);}catch{alive=false;break;}await delay(100);}
  assert.equal(alive,false,'Unacknowledged child must exit');console.log(JSON.stringify({realHandoffPassed:true,unacknowledgedProcessCleaned:true}));
 }finally{server.close();await rm(request,{force:true});if(pid)await promisify(execFile)('taskkill.exe',['/PID',String(pid),'/T','/F'],{windowsHide:true}).catch(()=>{});}
}
