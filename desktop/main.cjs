"use strict";
const {app,BrowserWindow,Menu,ipcMain,dialog,session}=require("electron");
const {spawn,spawnSync}=require("node:child_process");
const {createHash,X509Certificate,randomUUID}=require("node:crypto");
const {verifyPayload:verifyPayloadRaw}=require("./payload-integrity.cjs");
const {resolveInstalledDataRoot:resolveInstalledDataRootRaw}=require("./data-root-policy.cjs");
const {passwordInput,cookiesForRole}=require("./shared-login.cjs");
const {createCloudAdminWindow}=require("./cloud-admin-window.cjs");
const {createCloudCounterWindow}=require("./cloud-counter-window.cjs");
const {createCloudCounterStore}=require("./cloud-counter-store.cjs");
const fs=require("node:fs"),path=require("node:path"),{pathToFileURL}=require("node:url");
// A short stage reference lets support see WHY startup failed without changing the owner-facing message.
// It carries a stage name and at most 300 characters of helper error text: never passwords, keys or shop data.
function startupError(stage,detail){const error=Error(stage);error.stage=stage;error.detail=typeof detail==="string"?detail.replace(/\s+/g," ").trim().slice(0,300):"";return error;}
const verifyPayload=async value=>{setStartupStep("CHECKING_FILES");try{const result=await verifyPayloadRaw(value);setStartupStep("STARTING");return result;}catch(error){throw startupError("PAYLOAD_CHECK",error?.message);}};
const resolveInstalledDataRoot=(...values)=>{try{return resolveInstalledDataRootRaw(...values);}catch(error){throw startupError("INSTALL_IDENTITY",error?.message);}};
const payload=path.join(process.resourcesPath,"payload"),root=process.resourcesPath;
const roleWindows=new Map(),roleOrigins=new Map();let startupWindow,child,setupWindow,pendingSetup,setupValues,ready,quitting=false,shutdownStarted=false,initializing=true;
app.enableSandbox();
let ownerWindow,ownerRequest,recoveryBusy=false,recoveryCompleted=false;
let sharedLoginBusy=false;const sharedLoginRequests=new Map();
const diagnosticHarness=process.argv.includes("--disposable-harness");let diagnosticPath,diagnosticStreamOpen=true;if(diagnosticHarness)process.stderr.on("error",()=>{diagnosticStreamOpen=false;});
let evaluationMode=false,shopMode=false;
app.on("browser-window-created",(_event,window)=>{if(shopMode||evaluationMode){window.setTitle("Shop POS");window.on("page-title-updated",event=>{event.preventDefault();window.setTitle("Shop POS");});}});
function productTitle(){return shopMode?"Shop POS":"Shop POS TEST";}
function safeErrorMessage(){return shopMode?"Shop POS could not open. Saved shop data has been retained. Nothing was reset.":"Shop POS TEST unavailable. Existing data has been retained. No production activation or automatic reset was performed.";}
let lastBackendStage="";
function recordStartupFailure(stage,detail){
 // Best effort and never blocks the dialog. One small file outside the protected data root, so it also survives an uninstall.
 if(diagnosticHarness)return undefined;
 try{
  const file=path.join(process.env.LOCALAPPDATA,"Programs","SalamTech","shop-pos-startup.log");
  try{if(fs.statSync(file).size>65536)fs.renameSync(file,file+".1");}catch{}
  fs.appendFileSync(file,new Date().toISOString()+" v"+app.getVersion()+" "+stage+(detail?" | "+String(detail).replace(/\s+/g," ").trim().slice(0,300):"")+"\n");
  return file;
 }catch{return undefined;}
}
function failureReference(stage,detail){const file=recordStartupFailure(stage,detail);return "Reference: "+stage+(file?"\nDiagnostic file: "+file:"");}
function diagnostic(value){if(typeof value==="string"&&value.startsWith("STARTUP_STAGE ")){lastBackendStage=value.slice(14).split(" +")[0];setStartupStep(lastBackendStage);}if(diagnosticHarness){if(diagnosticPath)try{fs.appendFileSync(diagnosticPath,value+"\n");}catch{}if(diagnosticStreamOpen)try{process.stderr.write("SHOP_POS_TEST_LIFECYCLE "+value+"\n",error=>{if(error)diagnosticStreamOpen=false;});}catch{diagnosticStreamOpen=false;}}}
function protectData(directory){
 // These tiny native helpers are pinned before first execution. The complete
 // inventory is still verified before any backend/database/account startup.
 const helpers={"private-data.ps1":"e2bbc7ab94d42931f542ab576b5e4328c3908b68c11f7885896b699087aca2af","lifecycle.ps1":"c60f5ce8c095948068d027517c8232d16cd8d9409ae9235e0813b8797275c8f7"};
 for(const [name,expected]of Object.entries(helpers)){const file=path.join(__dirname,name),stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||createHash("sha256").update(fs.readFileSync(file)).digest("hex")!==expected)throw startupError("HELPER_INTEGRITY",name);}
 // "-ExecutionPolicy RemoteSigned" applies to this one process only. Windows 10/11 defaults to Restricted on a new
 // computer, which refuses every -File script; developer computers usually already allow local scripts.
 // Downloaded (internet-marked) scripts stay blocked and no machine or user setting is changed.
 const result=spawnSync(path.join(process.env.SystemRoot,"System32/WindowsPowerShell/v1.0/powershell.exe"),["-NoLogo","-NoProfile","-NonInteractive","-ExecutionPolicy","RemoteSigned","-File",path.join(__dirname,"private-data.ps1")],{windowsHide:true,input:JSON.stringify({directory}),encoding:"utf8",maxBuffer:8192,timeout:60000});
 if(result.error||result.status!==0||result.stderr||result.stdout!=="true")throw startupError("PROTECT_DATA",result.error?String(result.error.code||result.error.message):"exit "+result.status+(result.stderr?" "+result.stderr:result.stdout?" output "+String(result.stdout).slice(0,20):""));
}
function prepareNormalDataRootParent(dataRoot,mode){try{prepareNormalDataRootParentRaw(dataRoot,mode);}catch(error){throw startupError("DATA_FOLDER",error?.code||error?.message);}}
function prepareNormalDataRootParentRaw(dataRoot,mode){
 const base=path.join(process.env.LOCALAPPDATA,"Programs","SalamTech");
 const parts=mode==="production"?["ShopPOSData"]:mode==="evaluation"?["0.2.0-eval.3"]:["0.2.0-test.21r2"];
 const parent=path.join(base,...parts);
 if(path.resolve(path.dirname(dataRoot))!==path.resolve(parent))throw Error();
 const baseStat=fs.lstatSync(base);if(!baseStat.isDirectory()||baseStat.isSymbolicLink())throw Error();
 let current=base;
 for(const part of parts){
  current=path.join(current,part);
  try{const stat=fs.lstatSync(current);if(!stat.isDirectory()||stat.isSymbolicLink())throw Error();}
  catch(error){if(error?.code!=="ENOENT")throw error;fs.mkdirSync(current);const stat=fs.lstatSync(current);if(!stat.isDirectory()||stat.isSymbolicLink())throw Error();}
 }
}
function harden(window,allowed){
 window.webContents.setWindowOpenHandler(()=>({action:"deny"}));
 window.webContents.on("will-navigate",(event,url)=>{if(!allowed(url))event.preventDefault();});
 window.webContents.on("will-frame-navigate",(event)=>{if(!allowed(event.url))event.preventDefault();});
 window.webContents.on("will-attach-webview",event=>event.preventDefault());
 window.webContents.on("devtools-opened",()=>window.webContents.closeDevTools());
 window.webContents.session.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
 window.webContents.session.setPermissionCheckHandler(()=>false);
 window.webContents.session.on("will-download",event=>event.preventDefault());
}
const appIcon=path.join(__dirname,"shop-logo.ico");
function preferences(partition,preload){return {nodeIntegration:false,nodeIntegrationInWorker:false,nodeIntegrationInSubFrames:false,contextIsolation:true,sandbox:true,webSecurity:true,allowRunningInsecureContent:false,webviewTag:false,devTools:false,partition,...(preload?{preload}:{})};}
let counterStore;
const cloudAdmin=createCloudAdminWindow({payload,preferences,harden,icon:appIcon,getCounterStore:()=>counterStore});
const cloudCounter=createCloudCounterWindow({payload,preferences,harden,icon:appIcon,getStore:()=>counterStore});
function closeStartupWindow(){if(startupWindow&&!startupWindow.isDestroyed())startupWindow.destroy();startupWindow=undefined;}
// Plain-language progress for the "Opening Shop POS" window. Keys are main-process steps and the backend's
// own startup-stage names; the text comes only from this fixed list, never from the backend message itself.
const startupSteps={CHECKING_FILES:"Checking the app files",STARTING:"Starting the shop service",PRIVATE_DATA:"Preparing your shop data",FRESH_SCHEMA:"Preparing your shop data",LOCAL_TLS:"Creating a secure local connection",ENROLLMENT:"Setting up the shop accounts",CURRENT_RESOLUTION:"Checking your protected database",CURRENT_ROOT_AUTHORITY:"Checking your protected database",CURRENT_CANDIDATE_LEDGER:"Checking your protected database",CURRENT_ROUTING_CHECK:"Checking your protected database",RECOVERY_REVIEW:"Checking an unfinished operation",PROTECTED_KEYS:"Unlocking your protected data",BACKUP_CONFIGURATION:"Checking your backups",HTTPS_RUNTIME:"Starting the shop screens",READY:"Opening the sign-in screen"};
let startupStep="Getting ready",startupTarget;
function startupPage(){
 const html=`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Opening Shop POS</title><style>@keyframes s{to{transform:rotate(360deg)}}.w{display:inline-block;width:18px;height:18px;margin-right:10px;vertical-align:-3px;border:3px solid #b9d6ca;border-top-color:#1f6f54;border-radius:50%;animation:s 0.9s linear infinite}@media (prefers-reduced-motion:reduce){.w{animation:none}}</style></head><body style="font:18px Segoe UI,sans-serif;background:#f0f7f4;color:#102b3e;padding:32px"><h2>Opening Shop POS</h2><p role="status"><span class="w" aria-hidden="true"></span>${startupStep}...</p><p style="font-size:14px">Please wait. Your saved data is being kept safe.</p></body></html>`;
 return "data:text/html;charset=utf-8,"+encodeURIComponent(html);
}
function setStartupStep(key){const text=typeof key==="string"&&Object.hasOwn(startupSteps,key)?startupSteps[key]:undefined;if(!text||text===startupStep)return;startupStep=text;if(startupWindow&&!startupWindow.isDestroyed()){startupTarget=startupPage();startupWindow.loadURL(startupTarget).catch(()=>{});}}
function showStartupWindow(){
 startupWindow=new BrowserWindow({width:500,height:260,resizable:false,title:"Opening Shop POS",icon:appIcon,webPreferences:preferences("startup-"+Date.now())});
 startupTarget=startupPage();harden(startupWindow,url=>url===startupTarget);
 startupWindow.on("close",event=>{if(!quitting&&!shutdownStarted){event.preventDefault();void close();}});void startupWindow.loadURL(startupTarget);
}
function setupPage(){return shopMode?"shop-setup.html":"setup.html";}
function setup(message){
 closeStartupWindow();
 if(setupWindow||pendingSetup)throw Error();pendingSetup=message;
 setupWindow=new BrowserWindow({width:650,height:720,title:shopMode?"Shop POS setup":"Disposable TEST setup",icon:appIcon,webPreferences:preferences("setup-"+message.id,path.join(__dirname,"setup-preload.cjs"))});
 const expected=pathToFileURL(path.join(__dirname,setupPage())).href;harden(setupWindow,url=>url===expected);
 setupWindow.on("closed",()=>{setupWindow=undefined;if(pendingSetup){child?.send({type:"reply",id:pendingSetup.id,value:"CANCELLED"});pendingSetup=undefined;setupValues=undefined;void close();}});
 void setupWindow.loadFile(path.join(__dirname,setupPage()));
}
async function validSetupPasswords(value){
 if(value.ADMIN===value.SALESPERSON)return false;
 try{const {assertOfflinePassword}=await import(pathToFileURL(path.join(payload,"server/auth/offline-password.js")).href);assertOfflinePassword(value.ADMIN);assertOfflinePassword(value.SALESPERSON);return true;}catch{return false;}
}
ipcMain.handle("shop-pos:trusted-test-setup",async(event,value)=>{
 const expected=pathToFileURL(path.join(__dirname,setupPage())).href;
 if(!setupWindow||!pendingSetup||event.sender!==setupWindow.webContents||event.senderFrame!==event.sender.mainFrame||event.senderFrame.url!==expected||!value||Object.keys(value).sort().join(",")!=="ADMIN,SALESPERSON,confirmed"||value.confirmed!==true||["ADMIN","SALESPERSON"].some(k=>typeof value[k]!=="string"||value[k].length<8||value[k].length>128))return {ok:false};
 // Preflight only: the unchanged sole account provisioner still performs every policy/KDF/ownership check.
 const submittedWindow=setupWindow,submittedRequest=pendingSetup;
 if(submittedRequest.value.action==="FIRST_ENROLLMENT"&&!await validSetupPasswords(value)){diagnostic("SETUP_POLICY_REJECTED");return {ok:false,code:"PASSWORD_POLICY"};}
 // Revalidate the exact original window/request after asynchronous module loading; close/cancel wins.
 if(!setupWindow||setupWindow!==submittedWindow||pendingSetup!==submittedRequest||event.sender!==setupWindow.webContents||event.senderFrame!==event.sender.mainFrame||event.senderFrame.url!==expected||shutdownStarted)return {ok:false};
 const request=pendingSetup;pendingSetup=undefined;setupValues={ADMIN:value.ADMIN,SALESPERSON:value.SALESPERSON};
 child.send({type:"reply",id:request.id,value:request.value.action==="FIRST_ENROLLMENT"?"CONFIRM_FIRST_ENROLLMENT":"CONFIRM_MATCHING_COMMITTED_ENROLLMENT"});
 setupWindow.destroy();setupWindow=undefined;return {ok:true};
});

function recoveryPage(){return shopMode?"shop-recovery.html":"recovery.html";}
function ownerSender(event){const expected=pathToFileURL(path.join(__dirname,recoveryPage())).href;return !!ownerWindow&&!!ownerRequest&&event.sender===ownerWindow.webContents&&event.senderFrame===event.sender.mainFrame&&event.senderFrame.url===expected;}
function ownerForm(request){
 if(ownerWindow||ownerRequest||setupWindow||pendingSetup||shutdownStarted)throw Error();ownerRequest=request;
 ownerWindow=new BrowserWindow({width:740,height:850,title:shopMode?"Shop POS recovery":"Shop POS TEST owner recovery",icon:appIcon,webPreferences:preferences("owner-"+Date.now(),path.join(__dirname,"recovery-preload.cjs"))});const expected=pathToFileURL(path.join(__dirname,recoveryPage())).href;harden(ownerWindow,url=>url===expected);
 ownerWindow.on("closed",()=>{ownerWindow=undefined;const r=ownerRequest;ownerRequest=undefined;if(r?.id)child?.send({type:"reply",id:r.id,value:"CANCELLED"});if(["RECOVERY","RECOVERY_REVIEW","QUARANTINE"].includes(r?.mode))recoveryBusy=false;});void ownerWindow.loadFile(path.join(__dirname,recoveryPage()));
}
ipcMain.handle("shop-pos:native-owner-context",async event=>ownerSender(event)?{mode:ownerRequest.mode,description:ownerRequest.description??(ownerRequest.mode==="RECOVERY"?"Archive: "+path.basename(ownerRequest.archive)+"; SHA256: "+ownerRequest.archiveSha256:"Native CURRENT generation "+ownerRequest.generation+". A fresh backup namespace will retain the original custody and all prior archives.")}:undefined);
ipcMain.handle("shop-pos:native-owner-submit",async(event,value)=>{
 if(!ownerSender(event)||!value||value.confirmed!==true)return {ok:false};const r=ownerRequest,keys=["RECOVERY","RECOVERY_REVIEW"].includes(r.mode)?["ADMIN","SALESPERSON","confirmed","sourceAdmin"]:r.mode==="QUARANTINE"?["sourceAdmin","confirmed"]:["ADMIN","confirmed"];
 if(Object.keys(value).sort().join(",")!==keys.sort().join(",")||keys.filter(k=>k!=="confirmed").some(k=>typeof value[k]!=="string"||value[k].length<8||value[k].length>128))return {ok:false};
 ownerRequest=undefined;ownerWindow.destroy();ownerWindow=undefined;
 if(["RECOVERY_REVIEW","QUARANTINE"].includes(r.mode)){const reply={sourceAdmin:value.sourceAdmin,...(r.mode==="RECOVERY_REVIEW"?{ADMIN:value.ADMIN,SALESPERSON:value.SALESPERSON}:{})};child.send({type:"reply",id:r.id,value:reply});}
 else if(r.mode==="BACKUP_HANDOFF")child.send({type:"reply",id:r.id,value:value.ADMIN});
 else{for(const window of roleWindows.values())if(!window.isDestroyed())window.hide();child.send({type:"recover",value:{archive:r.archive,archiveSha256:r.archiveSha256,sourceAdmin:value.sourceAdmin,ADMIN:value.ADMIN,SALESPERSON:value.SALESPERSON}});}
 return {ok:true};
});
async function chooseRecovery(){
 if(!ready||recoveryBusy||sharedLoginBusy||shutdownStarted||ownerWindow)return;recoveryBusy=true;
 try{const selected=await dialog.showOpenDialog({title:shopMode?"Choose protected shop archive":"Choose existing protected TEST archive",properties:["openFile"],filters:[{name:"Protected encrypted snapshot",extensions:["age"]}]});if(selected.canceled||selected.filePaths.length!==1){recoveryBusy=false;return;}const archive=selected.filePaths[0],stat=fs.lstatSync(archive);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size<1||stat.size>2147483648)throw Error();const digest=createHash("sha256");for await(const bytes of fs.createReadStream(archive))digest.update(bytes);ownerForm({mode:"RECOVERY",archive,archiveSha256:digest.digest("hex")});}catch{recoveryBusy=false;unavailable();}
}
async function ownerConfirmation(message){
 const r=message.value,selection=message.type==="confirm-writer-selection",quarantine=message.type==="confirm-quarantine",fields=selection?["action","operationId","destinationFileIdentity","targetStateDigest","targetVaultDigest","productionActivation"]:quarantine?["action","operationId","destinationFileIdentity","sourceStateDigest","intentDigest","sqlOutcome","productionActivation"]:["action","operationId","archiveSha256","sourceFileIdentity","productionActivation"];
 const action=selection?"SELECT_KNOWN_COMPLETED_WRITER":quarantine?"QUARANTINE_NEVER_ADMITTED":"RESTORE_SEPARATE_PROTECTED41";
 if(!recoveryBusy||!r||Object.keys(r).sort().join(",")!==fields.sort().join(",")||r.productionActivation!==false||r.action!==action||! /^[a-f0-9-]{36}$/.test(r.operationId)||quarantine&&r.sqlOutcome!=="UNKNOWN"||fields.filter(k=>!["action","operationId","productionActivation","sqlOutcome"].includes(k)).some(k=>!(quarantine&&k==="intentDigest"&&r[k]===null)&&! /^[a-f0-9]{64}$/.test(r[k])))throw Error();
 const result=await dialog.showMessageBox({type:"warning",title:shopMode?"Confirm exact shop recovery operation":"Confirm exact TEST recovery operation",message:selection?"Select this exact known completed database and retire the prior writer?":quarantine?"Permanently deny this never-admitted candidate? Its SQL outcome remains UNKNOWN. All original data will be retained.":"Create this separate restore candidate?",detail:fields.filter(k=>k!=="action").map(k=>k+": "+r[k]).join("\n"),buttons:["Cancel",shopMode?"Confirm exact shop operation":"Confirm exact TEST operation"],defaultId:0,cancelId:0,noLink:true});
 child?.send({type:"reply",id:message.id,value:result.response===1?(selection?"CONFIRM_TEST_WRITER_SELECTION":quarantine?"CONFIRM_PERMANENT_NO_ADMISSION":"CONFIRM_SEPARATE_TEST_RESTORE41"):"CANCELLED"});
}

function roleWindow(role,initialPath="/login"){
 if(!ready||quitting)return;
 const existing=roleWindows.get(role);if(existing&&!existing.isDestroyed()){existing.show();existing.focus();return existing;}
 const origin=ready.origins[role],partition="role-"+role+"-"+Date.now(),ses=session.fromPartition(partition,{cache:false});
 ses.setCertificateVerifyProc((request,callback)=>{
  try{
   if(!["localhost","127.0.0.1"].includes(request.hostname))return callback(-2);
   const actual=new X509Certificate(request.certificate.data),expected=new X509Certificate(ready.certificate),ca=new X509Certificate(ready.trustAnchor),now=Date.now();
   const valid=actual.fingerprint256===expected.fingerprint256&&actual.verify(ca.publicKey)&&actual.checkIssued(ca)&&!actual.ca&&ca.ca&&now>=Math.max(Date.parse(actual.validFrom),Date.parse(ca.validFrom))&&now<Math.min(Date.parse(actual.validTo),Date.parse(ca.validTo))&&(request.hostname==="localhost"?actual.checkHost("localhost",{subject:"never",wildcards:false}):actual.checkIP("127.0.0.1"));
   callback(valid?0:-2);
  }catch{callback(-2);}
 });
 ses.webRequest.onBeforeRequest((details,callback)=>{try{callback({cancel:new URL(details.url).origin!==origin});}catch{callback({cancel:true});}});
 const window=new BrowserWindow({width:1280,height:900,title:"Shop POS TEST - "+role,icon:appIcon,webPreferences:preferences(partition,path.join(__dirname,"operation-key-preload.cjs"))});
 window.webContents.once("did-finish-load",closeStartupWindow);
 const contentsId=window.webContents.id;roleWindows.set(role,window);roleOrigins.set(contentsId,origin);
 harden(window,url=>{try{return new URL(url).origin===origin;}catch{return false;}});
 window.webContents.on("preload-error",()=>diagnostic("OPERATION_KEYS_PRELOAD_ERROR"));
 window.on("close",event=>{if(!quitting&&roleWindows.size===1){event.preventDefault();void close();}});
 window.on("closed",()=>{roleOrigins.delete(contentsId);roleWindows.delete(role);void ses.clearStorageData();});
 if(initialPath!==null)void window.loadURL(origin+initialPath);
 return window;
}

function sharedLoginSender(event,source,role){
 try{return !shutdownStarted&&!recoveryBusy&&!!ready&&!!source&&!source.isDestroyed()&&roleWindows.get(role)===source&&event.sender===source.webContents&&event.senderFrame===event.sender.mainFrame&&event.senderFrame.url===ready.origins[role]+"/login"&&event.sender.getURL()===event.senderFrame.url&&roleOrigins.get(event.sender.id)===ready.origins[role];}catch{return false;}
}
ipcMain.handle("shop-pos:shared-login",async(event,password)=>{
 const sourceRole=[...roleWindows].find(([,w])=>!w.isDestroyed()&&w.webContents===event.sender)?.[0],source=roleWindows.get(sourceRole);
 if(sharedLoginBusy||!child?.connected||!passwordInput(password)||!sharedLoginSender(event,source,sourceRole))return{ok:false};
 sharedLoginBusy=true;let issued=false;
 try{
  const id=randomUUID(),value=await new Promise(resolve=>{
   const finish=value=>{clearTimeout(timer);sharedLoginRequests.delete(id);resolve(value);};
   const timer=setTimeout(()=>{finish({ok:false});void close();},45000);
   sharedLoginRequests.set(id,{finish});child.send({type:"shared-login",id,value:{password}},error=>{if(error)finish({ok:false});});
  });
  password=undefined;
  if(!value||value.ok!==true)return{ok:false};
  issued=true;
  if(Object.keys(value).sort().join(",")!=="cookies,ok,role"||!sharedLoginSender(event,source,sourceRole))throw Error();
  const records=cookiesForRole(value.cookies,value.role,ready.origins[value.role]);
  const target=roleWindow(value.role,null);if(!target||target.isDestroyed())throw Error();
  for(const record of records){if(!sharedLoginSender(event,source,sourceRole)||target.isDestroyed())throw Error();await target.webContents.session.cookies.set(record);}
  if(!sharedLoginSender(event,source,sourceRole)||target.isDestroyed())throw Error();
  await target.loadURL(ready.origins[value.role]+(value.role==="ADMIN"?"/admin/dashboard":"/pos"));
  if(shutdownStarted||target.isDestroyed()||(source!==target&&!sharedLoginSender(event,source,sourceRole)))throw Error();
  if(source!==target&&!source.isDestroyed())source.destroy();
  target.show();target.focus();return{ok:true};
 }catch{if(issued)void close();return{ok:false};}
 finally{password=undefined;sharedLoginBusy=false;}
});

const markerRequests=new Map(),markerBusy=new Map();let markerTotal=0;
ipcMain.handle("shop-pos:operation-keys",async(event,command)=>{
 const denied={ok:false};let role,markerStage="ADMISSION";
 try{
  if(!ready||shutdownStarted||recoveryBusy||!child?.connected||!command||typeof command!=="object"||Array.isArray(command)||JSON.stringify(command).length>1600||event.senderFrame!==event.sender.mainFrame){diagnostic("OPERATION_KEYS_DENIED_"+markerStage);return denied;}
  markerStage="SENDER";role=[...roleWindows].find(([,w])=>!w.isDestroyed()&&w.webContents===event.sender)?.[0];
  if(!role||event.senderFrame.url!==event.sender.getURL()||new URL(event.senderFrame.url).origin!==ready.origins[role]||roleOrigins.get(event.sender.id)!==ready.origins[role]){diagnostic("OPERATION_KEYS_DENIED_"+markerStage);return denied;}
  if(markerTotal>=16||(markerBusy.get(event.sender.id)??0)>=8){diagnostic("OPERATION_KEYS_DENIED_BUSY");return denied;}
  const contentsId=event.sender.id;markerBusy.set(contentsId,(markerBusy.get(contentsId)??0)+1);markerTotal++;let reserved=true,backendPending=false;
  const release=()=>{if(!reserved)return;reserved=false;markerTotal--;const pending=(markerBusy.get(contentsId)??1)-1;if(pending)markerBusy.set(contentsId,pending);else markerBusy.delete(contentsId);};
  try{
   markerStage="COOKIES";const cookies=await event.sender.session.cookies.get({url:ready.origins[role]});
   const selected=cookies.filter(c=>c.secure&&c.httpOnly&&c.path==="/"&&(!c.expirationDate||c.expirationDate>Date.now()/1000));
   if(!selected.length||selected.length>8||new Set(selected.map(c=>c.name)).size!==selected.length){diagnostic("OPERATION_KEYS_DENIED_COOKIES");return denied;}
   const cookie=selected.map(c=>c.name+"="+c.value).join("; ");if(cookie.length>4096||/[\r\n\x00]/.test(cookie)||shutdownStarted||recoveryBusy)return denied;
   markerStage="BACKEND";const id=randomUUID();return await new Promise(resolve=>{
    // An ACK timeout is uncertain: retain the reservation until the original backend reply.
    const timer=setTimeout(()=>{diagnostic("OPERATION_KEYS_TIMEOUT");resolve(denied);},20000);
    markerRequests.set(id,{finish:value=>{clearTimeout(timer);markerRequests.delete(id);release();if(value?.ok!==true)diagnostic("OPERATION_KEYS_DENIED_BACKEND");resolve(value?.ok===true?value:denied);}});
    backendPending=true;try{child.send({type:"operation-keys",id,value:{role,cookie,command}},error=>{if(error)markerRequests.get(id)?.finish(denied);});}catch{markerRequests.get(id)?.finish(denied);}
   });
  }finally{if(!backendPending)release();}
 }catch{diagnostic("OPERATION_KEYS_EXCEPTION_"+markerStage);return denied;}
});
function validReady(value){
 if(!value||value.productionActivation!==false||!value.origins||Object.keys(value.origins).sort().join(",")!=="ADMIN,SALESPERSON"||typeof value.certificate!=="string"||typeof value.trustAnchor!=="string"||value.certificate.length>16384||value.trustAnchor.length>16384)return false;
 try{const admin=new URL(value.origins.ADMIN),staff=new URL(value.origins.SALESPERSON);return admin.protocol==="https:"&&staff.protocol==="https:"&&admin.hostname==="localhost"&&staff.hostname==="127.0.0.1"&&admin.port!==""&&admin.port===staff.port&&admin.origin===value.origins.ADMIN&&staff.origin===value.origins.SALESPERSON&&new X509Certificate(value.certificate).verify(new X509Certificate(value.trustAnchor).publicKey);}catch{return false;}
}
const reportedFailures=new Set();
function unavailable(error){
 setupValues=undefined;const kind=shutdownStarted?"SHUTDOWN":"STARTUP";if(reportedFailures.has(kind))return;reportedFailures.add(kind);
 // A backend that could not start reports a spawn error (for example EPERM when security software blocks it);
 // otherwise the last stage it reached before failing identifies where it stopped.
 const stage=typeof error?.stage==="string"?error.stage:kind==="SHUTDOWN"?"SHUTDOWN":String(error?.syscall??"").startsWith("spawn")?"BACKEND_SPAWN":lastBackendStage?"BACKEND_"+lastBackendStage:"BACKEND",detail=error?.detail||(typeof error?.code==="string"?error.code:"");
 void dialog.showMessageBox({type:"error",title:productTitle(),message:shutdownStarted?"Safe shutdown could not be confirmed. Data and ownership are retained. Keep the application open for recovery review.":safeErrorMessage(),detail:failureReference(stage,detail)}).then(()=>{if(kind==="STARTUP")return close();for(const window of roleWindows.values())if(!window.isDestroyed())window.show();});
}
async function close(){
 diagnostic("CLOSE_REQUESTED");
 if(shutdownStarted)return;shutdownStarted=true;setupValues=undefined;
 cloudAdmin.close();
 cloudCounter.close();
 for(const window of roleWindows.values())if(!window.isDestroyed())window.hide();
 if(child?.connected){diagnostic("NODE_STOP_SENT");child.send({type:"stop"},error=>{if(error){quitting=true;app.quit();}});return;}
 quitting=true;app.quit();
}
app.on("before-quit",event=>{if(!quitting){event.preventDefault();void close();}});
app.on("window-all-closed",()=>{if(!initializing&&!startupWindow&&!setupWindow&&!pendingSetup&&!ownerWindow)void close();});
app.on("second-instance",()=>{if(cloudCounter.focus()||cloudAdmin.focus())return;for(const window of roleWindows.values()){window.show();window.focus();break;}});
app.on("web-contents-created",(_event,contents)=>{contents.on("will-attach-webview",event=>event.preventDefault());});
function installerGuard(){return new Promise((resolve,reject)=>{
 // Same one-process "-ExecutionPolicy RemoteSigned" as protectData(); see the note there.
 const guard=spawn(path.join(process.env.SystemRoot,"System32/WindowsPowerShell/v1.0/powershell.exe"),["-NoLogo","-NoProfile","-NonInteractive","-ExecutionPolicy","RemoteSigned","-File",path.join(__dirname,"lifecycle.ps1")],{windowsHide:true,stdio:["pipe","pipe","pipe"]});
 let message="",ready=false,errorText="";const timer=setTimeout(()=>{guard.kill();reject(startupError("INSTALL_GUARD","timed out after 60 seconds"));},60000);
 guard.stdout.on("data",value=>{message+=value.toString();if(message==="READY\r\n"||message==="READY\n"){ready=true;clearTimeout(timer);resolve();}else if(message.length>32){guard.kill();reject(startupError("INSTALL_GUARD","unexpected helper output"));}});
 guard.stderr.on("data",value=>{if(!ready){errorText+=value.toString();reject(startupError("INSTALL_GUARD",errorText));}else void close();});guard.once("error",error=>reject(startupError("INSTALL_GUARD",error?.code||error?.message)));guard.once("exit",code=>{if(!ready)reject(startupError("INSTALL_GUARD","helper exited with code "+code+(errorText?" "+errorText:"")));else if(!quitting)void close();});guard.stdin.end(JSON.stringify({parentId:process.pid}));
});}
async function boot(){
 const allowedArguments=new Set(["--disposable-harness","--force-renderer-accessibility"]);
 if(process.platform!=="win32"||process.arch!=="x64"||process.argv.slice(1).some(v=>!allowedArguments.has(v))||process.argv.includes("--force-renderer-accessibility")&&!process.argv.includes("--disposable-harness"))throw Error();
 const harness=process.argv.includes("--disposable-harness");
 const installation=resolveInstalledDataRoot(process.argv.slice(1),process.env,{version:app.getVersion(),executablePath:app.getPath("exe"),appDataPath:app.getPath("appData")});
 shopMode=installation.mode==="production";evaluationMode=installation.mode==="evaluation";if(shopMode||evaluationMode)app.setName("Shop POS");
 // Shop 1.0.0 uses the reviewed desktop runtime and its own durable data root.
 // The payload activation flag stays false until a signed release trust anchor exists.
 if(installation.mode!=="test"&&installation.mode!=="evaluation"&&installation.mode!=="production")throw Error("Production runtime admission unavailable.");
 const dataRoot=installation.dataRoot;
 if(!harness)prepareNormalDataRootParent(dataRoot,installation.mode);
 protectData(dataRoot);if(harness)diagnosticPath=path.join(dataRoot,"desktop-harness-lifecycle.log");app.setPath("userData",path.join(dataRoot,"browser"));
 if(!app.requestSingleInstanceLock()){quitting=true;app.quit();return;}
 // Admit and verify in parallel with Electron initialization, never with installer replacement.
 // Promise.all attaches both rejection handlers immediately; neither failure can start a backend.
 await Promise.all([
  app.whenReady().then(()=>{if(!shutdownStarted&&!quitting)showStartupWindow();}),
  installerGuard().then(()=>{if(!shutdownStarted&&!quitting)return verifyPayload(root);})
 ]);if(shutdownStarted||quitting)return;
 const ownerSignIn={label:"Owner sign-in…",click:()=>cloudAdmin.open()};
 const exitItem={label:"Exit",click:()=>void close()};
 if(shopMode&&!fs.existsSync(path.join(dataRoot,"desktop-test.json"))){
  counterStore=createCloudCounterStore(dataRoot);
  const {registration,cashierEnrollment}=counterStore.load();
  const sharedCounter={label:"Cashier sign-in",click:()=>cloudCounter.open()};
  const useCloudMenu=()=>Menu.setApplicationMenu(Menu.buildFromTemplate([{label:"Shop POS",submenu:[ownerSignIn,sharedCounter,exitItem]}]));
  if(registration||cashierEnrollment){
   useCloudMenu();
   if(registration?.enrolled||cashierEnrollment)cloudCounter.open();else cloudAdmin.open();
   closeStartupWindow();initializing=false;return;
  }
  const choice=await dialog.showMessageBox(startupWindow,{type:"question",title:"Shop POS",message:"Open Shop POS",buttons:["Owner sign-in","Cashier sign-in","Set up local counter","Cancel"],defaultId:0,cancelId:3,noLink:true});
  if(shutdownStarted||quitting)return;
  if(choice.response===0||choice.response===1){
   useCloudMenu();
   if(choice.response===0)cloudAdmin.open();else cloudCounter.open();
   closeStartupWindow();initializing=false;return;
  }
  if(choice.response!==2){void close();return;}
  counterStore=undefined;
 }
 Menu.setApplicationMenu(Menu.buildFromTemplate([{label:shopMode||evaluationMode?"Shop POS":"Shop POS TEST",submenu:[{label:"Salesperson",click:()=>roleWindow("SALESPERSON")},{label:"Admin",click:()=>roleWindow("ADMIN")},...(shopMode?[ownerSignIn]:[]),{label:shopMode?"Recover protected archive...":"Recover disposable TEST archive...",click:()=>void chooseRecovery()},{type:"separator"},exitItem]}]));
 const environment={...process.env,NODE_ENV:"test",NEXT_TELEMETRY_DISABLED:"1"};for(const key of Object.keys(environment))if(/^(?:NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_V8_COVERAGE|ELECTRON_RUN_AS_NODE|ELECTRON_EXTRA_LAUNCH_ARGS)$/i.test(key))delete environment[key];
 environment.PATH=path.join(root,"runtime")+path.delimiter+(environment.PATH??"");
 child=spawn(path.join(root,"runtime/node.exe"),[path.join(payload,"server/desktop/test-entry.js")],{env:environment,cwd:dataRoot,windowsHide:true,stdio:["ignore","ignore","ignore","ipc"]});
 child.on("message",message=>{
  if(!message||typeof message!=="object")return;
  if(message.type==="confirm-enrollment"){try{setup(message);}catch{unavailable();}}
  else if(message.type==="read-passwords"){const values=setupValues;setupValues=undefined;child.send({type:"reply",id:message.id,value:values});}
  else if(message.type==="backup-handoff-password"){try{ownerForm({mode:"BACKUP_HANDOFF",id:message.id,generation:message.value?.generation});}catch{unavailable();}}
  else if(message.type==="recovery-review"){try{const r=message.value;if(!r||r.productionActivation!==false||!["INTENT","COMMITTED"].includes(r.kind))throw Error();recoveryBusy=true;ownerForm({mode:r.kind==="COMMITTED"?"RECOVERY_REVIEW":"QUARANTINE",id:message.id,description:(shopMode?"Interrupted shop operation ":"Interrupted TEST operation ")+r.operationId+"; state "+r.kind+"; target file identity "+r.destinationFileIdentity+"; source state "+r.sourceStateDigest+". No automatic replay or promotion."});}catch{unavailable();}}
  else if(["confirm-protected-restore","confirm-writer-selection","confirm-quarantine"].includes(message.type))void ownerConfirmation(message).catch(unavailable);
  else if(message.type==="recovery-completed"){if(message.value?.status==="TEST_RECOVERY_SELECTED_BACKUP_CONFIGURED"&&message.value.productionActivation===false&&!recoveryCompleted){recoveryCompleted=true;void dialog.showMessageBox({type:"info",title:shopMode?"Shop POS recovery":"Shop POS TEST recovery",message:shopMode?"The selected shop database is ready and a new backup folder is configured. Original data was kept. Close this application, restart, and sign in with the same passwords.":"Exact TEST writer selected and new backup namespace configured. Original data retained. Close this application, restart and log in with the inherited passwords. Production remains disabled."}).then(()=>close());}else unavailable();}
  else if(message.type==="shared-login-result"&&typeof message.id==="string"){sharedLoginRequests.get(message.id)?.finish(message.value);}
  else if(message.type==="operation-keys-result"&&typeof message.id==="string"){const pending=markerRequests.get(message.id);if(pending)pending.finish(message.value);else diagnostic("OPERATION_KEYS_RESULT_LATE");}
  else if(message.type==="ready"){recoveryBusy=false;if(!validReady(message.value)){unavailable();return;}if(shutdownStarted)return;ready=message.value;initializing=false;roleWindow("SALESPERSON");}
  else if(message.type==="lifecycle"&&["STOP_RECEIVED","STARTUP_DRAINED","RUNTIME_CLOSED","TRANSPORT","BACKUPS","AUTHORIZATION","FRAMEWORK","OWNERSHIP","DRAINED","HTTP_STOPPED","HTTP_AUTH_PENDING","HTTP_BUSINESS_PENDING","HTTP_PAGE_PENDING","HTTP_HEALTH_PENDING","HTTP_HANDLERS_DRAINED","HTTP_SOCKETS_CLOSED","HTTP_LISTENER_CLOSED"].includes(message.value)){diagnostic(message.value);}
  else if(message.type==="startup-stage"&&typeof message.value==="string"&&Number.isSafeInteger(message.elapsedMs)){diagnostic("STARTUP_STAGE "+message.value.slice(0,40)+" +"+message.elapsedMs+"ms");}
  else if(message.type==="stopped"){diagnostic("NODE_STOPPED");quitting=true;app.quit();}
  else if(message.type==="fatal"){diagnostic("NODE_FATAL");unavailable({stage:"BACKEND_FATAL",detail:lastBackendStage?"after "+lastBackendStage:""});}
 });
 child.once("error",unavailable);
 child.once("exit",(code,signal)=>{for(const pending of sharedLoginRequests.values())pending.finish({ok:false});for(const pending of markerRequests.values())pending.finish({ok:false});diagnostic("NODE_EXIT");child=undefined;ready=undefined;if(!shutdownStarted)unavailable({stage:"BACKEND_EXIT",detail:"code="+code+" signal="+signal+(lastBackendStage?" after "+lastBackendStage:"")});for(const window of roleWindows.values())if(!window.isDestroyed())window.destroy();if(shutdownStarted){quitting=true;app.quit();}});
 child.send({type:"start",dataRoot,applicationDirectory:path.join(payload,"app")});
}
void boot().catch(async error=>{
 try{const stage=typeof error?.stage==="string"?error.stage:"STARTUP",reference=failureReference(stage,error?.detail||error?.message);await app.whenReady();await dialog.showMessageBox({type:"error",title:productTitle(),message:safeErrorMessage(),detail:reference});}
 catch{/* App never became ready; fail closed without a second crash. */}
 quitting=true;app.quit();
});
