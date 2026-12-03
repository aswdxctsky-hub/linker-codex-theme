import {createServer} from 'node:net';
import {mkdtemp,writeFile,readFile,rm,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
const run=promisify(execFile),here=dirname(fileURLToPath(import.meta.url));

export async function launchPackaged(pkg,args=[],env={},options={}){
 for(let attempt=0;;attempt++){
  try{return await launchAttempt(pkg,args,env,options);}
  catch(error){if(attempt||!error.retryable||options.signal?.aborted)throw error;await options.onRetry?.(error);await delay(250,undefined,{signal:options.signal});}
 }
}
async function activatePackage({pkg,hostPath,request,timeoutMs}){
 return run(join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-NonInteractive','-File',join(here,'package-launch.ps1'),'-Family',pkg.family,'-HostPath',hostPath,'-RequestPath',request],{windowsHide:true,timeout:timeoutMs});
}
async function launchAttempt(pkg,args,env,{debug=true,hostPath=join(here,'PackageHost.exe'),signal,onRetry,timeoutMs=25000,activate=activatePackage}){
 signal?.throwIfAborted();
 const startedAt=Date.now();
 const token=randomBytes(32).toString('hex'),pipe='Linker.Theme.App.'+randomBytes(24).toString('hex');
 const folder=await mkdtemp(join(tmpdir(),'linker-package-')),request=join(folder,'request.json');
 const events=new EventEmitter(),pending=new Map(),child={pid:null,unref(){}};
 let socket,buffer='',serial=0,closed=false,identity,hostConnected=false,accepted=false;
 function finish(){if(closed)return;closed=true;for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('Application closed'));}pending.clear();events.emit('closed');}
 let ready,fail;const started=new Promise((a,b)=>{ready=a;fail=b;});started.catch(()=>{});
 const server=createServer(connection=>{
  if(socket){connection.destroy();return;}socket=connection;connection.setEncoding('utf8');
  connection.on('error',error=>{fail(error);finish();});connection.on('close',()=>{fail(Error('Package host disconnected'));finish();});
  connection.on('data',chunk=>{buffer+=chunk;let i;while((i=buffer.indexOf('\0'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);let m;try{m=JSON.parse(line);}catch{continue;}
   if(!child.pid){
    if(m.hostError){fail(Error(m.hostError));continue;}
    const separator=pkg.family.lastIndexOf('_');
    const expected=m.token===token&&typeof m.identity==='string'&&m.identity.startsWith(pkg.family.slice(0,separator)+'_'+pkg.version+'_')&&m.identity.endsWith('__'+pkg.family.slice(separator+1));
    if(!expected){fail(Error('Invalid package host identity or handshake'));connection.destroy();return;}
    if(m.hostConnected&&!hostConnected){hostConnected=true;identity=m.identity;connection.write(JSON.stringify({start:true,token})+'\0');continue;}
    if(!hostConnected||!m.hostReady||!Number.isSafeInteger(m.pid)||m.identity!==identity){fail(Error('Invalid package host handshake'));connection.destroy();return;}
    child.pid=m.pid;server.close();
    connection.write(JSON.stringify({accept:true,token})+'\0',error=>{if(error)fail(error);else{accepted=true;ready();}});continue;
   }
   if(m.id){const p=pending.get(m.id);if(p){pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error(m.error.message)):p.resolve(m.result);}}else if(m.method)events.emit(m.method,m.params,m.sessionId);
  }});
 });
 await new Promise((a,b)=>{server.once('error',b);server.listen('\\\\.\\pipe\\'+pipe,a);});
 const abort=()=>fail(signal.reason||Error('Package launch cancelled'));signal?.addEventListener('abort',abort,{once:true});
 let timer;
 try{
  await writeFile(request,JSON.stringify({pipe,token,executable:join(pkg.path,'app','ChatGPT.exe'),args,env,debug,family:pkg.family,expectedVersion:pkg.version,deadline:Date.now()+timeoutMs}),{mode:0o600});
  signal?.throwIfAborted();
  // The authenticated host handshake is authoritative. PowerShell can linger
  // after Windows has already started the application successfully.
  Promise.resolve().then(()=>activate({pkg,hostPath,request,timeoutMs})).catch(error=>{if(!hostConnected&&!accepted){error.retryable=!!error.killed||error.code==='ETIMEDOUT';fail(error);}});
  timer=setTimeout(async()=>{const error=Error(await readFile(request+'.error','utf8').catch(()=>'Package activation timed out'));error.retryable=!hostConnected;fail(error);},timeoutMs);
  await started;
 }catch(error){socket?.destroy();server.close();throw error;}
 finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);await rm(request,{force:true});await rm(request+'.error',{force:true});await rmdir(folder).catch(()=>{});}
 function call(method,params={},sessionId,timeout=15000){return new Promise((resolve,reject)=>{if(closed){reject(Error('Application is not running'));return;}const id=++serial,timer=setTimeout(()=>{pending.delete(id);reject(Error(method+' timed out'));},timeout);pending.set(id,{resolve,reject,timer});socket.write(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})})+'\0');});}
 return {child,events,call,identity,startedAt,get closed(){return closed;},get logTail(){return '';},async evaluate(session,expression,{userGesture=false}={}){const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture},session,30000);if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;},disconnect(){socket?.destroy();finish();}};
}
