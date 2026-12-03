using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Collections.Generic;

// Activated by Windows inside the official package. No injected code or TCP listener.
public static class PackageHost {
 public class Request { public string pipe; public string token; public string executable; public string[] args; public Dictionary<string,string> env; public bool debug; public string family; public long deadline; }
 public class Ack { public string token; public bool start; public bool accept; }
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern int GetPackageFullName(IntPtr process,ref uint length,StringBuilder name);
 static readonly JavaScriptSerializer Json=new JavaScriptSerializer();
 static void Send(Stream stream,object value) {var b=Encoding.UTF8.GetBytes(Json.Serialize(value)+"\0");stream.Write(b,0,b.Length);stream.Flush();}
 static long Now() {return (long)(DateTime.UtcNow-new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc)).TotalMilliseconds;}
 static void Confirm(Stream stream,Request request,bool accepting) {
  var bytes=new List<byte>();var b=new byte[1];
  while(bytes.Count<1024){
   int remaining=(int)Math.Max(0,Math.Min(30000,request.deadline-Now()));if(remaining==0)throw new Exception("Package request expired");
   var read=stream.ReadAsync(b,0,1);if(!read.Wait(remaining))throw new Exception("Package handshake timed out");
   if(read.Result==0)throw new Exception("Launcher disconnected before handoff");if(b[0]==0){var ack=Json.Deserialize<Ack>(Encoding.UTF8.GetString(bytes.ToArray()));if(ack.token!=request.token||!(accepting?ack.accept:ack.start))throw new Exception("Invalid launcher acknowledgement");return;}bytes.Add(b[0]);
  }
  throw new Exception("Invalid launcher acknowledgement");
 }
 public static string Identity(Process p) {uint n=0;int result=GetPackageFullName(p.Handle,ref n,null);if(result!=122)throw new Exception("Package identity unavailable: "+result);var value=new StringBuilder((int)n);result=GetPackageFullName(p.Handle,ref n,value);if(result!=0)throw new Exception("Package identity unavailable: "+result);return value.ToString();}
 [STAThread] public static int Main(string[] args) {
  if(args.Length != 1) return 2;
  NamedPipeClientStream channel=null;Process child=null;bool handedOff=false;
  try {
   var request=Json.Deserialize<Request>(File.ReadAllText(args[0]));File.Delete(args[0]);
   channel=new NamedPipeClientStream(".",request.pipe,PipeDirection.InOut,PipeOptions.Asynchronous);channel.Connect(15000);
   var hostIdentity=Identity(Process.GetCurrentProcess());
   Send(channel,new {hostConnected=true,token=request.token,identity=hostIdentity});Confirm(channel,request,false);
   var input=new AnonymousPipeServerStream(PipeDirection.Out,HandleInheritability.Inheritable);
   var output=new AnonymousPipeServerStream(PipeDirection.In,HandleInheritability.Inheritable);
   var arguments=new List<string>(request.args??new string[0]);
   if(request.debug){arguments.Insert(0,"--remote-debugging-pipe");arguments.Insert(1,"--remote-debugging-io-pipes="+input.GetClientHandleAsString()+","+output.GetClientHandleAsString());}
   var info=new ProcessStartInfo(request.executable,String.Join(" ",arguments.ConvertAll(Quote).ToArray()));
   info.UseShellExecute=false;info.CreateNoWindow=true;info.RedirectStandardOutput=true;info.RedirectStandardError=true;
   foreach(var pair in request.env)info.EnvironmentVariables[pair.Key]=pair.Value;
   if(Now()>=request.deadline)throw new Exception("Package request expired");
   child=Process.Start(info);
   child.OutputDataReceived+=(s,e)=>{};child.ErrorDataReceived+=(s,e)=>{};child.BeginOutputReadLine();child.BeginErrorReadLine();
   input.DisposeLocalCopyOfClientHandle();output.DisposeLocalCopyOfClientHandle();
   string identity;
   try{identity=Identity(child);if(identity!=hostIdentity)throw new Exception("Child package identity mismatch");}catch{try{child.Kill();}catch{}throw;}
   Send(channel,new {hostReady=true,token=request.token,pid=child.Id,identity=identity,hostPid=Process.GetCurrentProcess().Id});
   Confirm(channel,request,true);handedOff=true;
   if(!request.debug){channel.Dispose();input.Dispose();output.Dispose();child.WaitForExit();return 0;}
   var inbound=new Thread(()=>{try{channel.CopyTo(input);}catch{}finally{try{input.Dispose();}catch{}}});inbound.IsBackground=true;inbound.Start();
   try{output.CopyTo(channel);}catch{}finally{output.Dispose();channel.Dispose();}
   return 0;
  }catch(Exception error){
   if(child!=null&&!handedOff){try{if(!child.HasExited){var stop=new ProcessStartInfo("taskkill.exe","/PID "+child.Id+" /T /F"){UseShellExecute=false,CreateNoWindow=true};using(var cleanup=Process.Start(stop))cleanup.WaitForExit(5000);}}catch{try{child.Kill();}catch{}}}
   try{if(channel!=null)Send(channel,new {hostError=error.Message});}catch{}
   return 1;
  }finally{if(channel!=null)channel.Dispose();}
 }
 public static string Quote(string value) {
  var result=new System.Text.StringBuilder("\""); int slashes=0;
  foreach(char c in value) {
   if(c=='\\') {slashes++;continue;}
   result.Append('\\',c=='"'?slashes*2+1:slashes);result.Append(c);slashes=0;
  }
  return result.Append('\\',slashes*2).Append('"').ToString();
 }
}
