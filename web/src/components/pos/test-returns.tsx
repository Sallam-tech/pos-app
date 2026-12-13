"use client";

import {useEffect,useEffectEvent,useRef,useState} from "react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Card,CardTitle} from "@/components/ui/card";
import {Field} from "@/components/ui/field";
import {cashToday} from "@/lib/cash/client";
import {displayMoney} from "@/lib/sales/client";
import {armRefund,readMarker,sameMarker,type RecoveryMarker} from "@/lib/returns/recovery-store";
import {acceptOutcome,returnsFetch,claim,check,acknowledge,changed,type ReturnRole} from "@/lib/returns/client";
import {TestReturnsAdmin} from "@/components/admin/test-returns-admin";
import {InvoiceReference} from "./invoice-reference";
import {ReturnSearchResults,wholeBillSelection,type ReturnSearchInvoice,type ReturnSelection} from "./return-search-results";

type Invoice=ReturnSearchInvoice;
type RefundInput={invoiceId:string;lines:{saleLineId:string;quantity:string}[]};
type Quote={invoiceNumber:string;totalPaisa:string;lines:{saleLineId:string;name:string;quantity:string;refundPaisa:string}[]};
type Outcome={state:string;key:string;context:string;kind?:string;quote?:Quote;cashDate?:string;expiresAtMs?:string;refund?:{id:string;totalPaisa:string;cashDate:string}};
type Payout={date:string;expiresAt:number};
const terminal=(outcome:Outcome|null)=>outcome?.state==="COMMITTED"||outcome?.state==="CANCELLED";

export function TestReturns({role}:{role:ReturnRole}){
 const [query,setQuery]=useState(""), [invoices,setInvoices]=useState<Invoice[]>([]), [cursor,setCursor]=useState<string|null>(null);
 const [searched,setSearched]=useState<string|null>(null), [searching,setSearching]=useState(false);
 const searchAbort=useRef<AbortController|null>(null);
 const [invoice,setInvoice]=useState<Invoice|null>(null), [selection,setSelection]=useState<ReturnSelection>({});
 const [estimate,setEstimate]=useState<{key:string;quote?:Quote}>({key:""});
 const [marker,setMarker]=useState<RecoveryMarker|null>(null), [outcome,setOutcome]=useState<Outcome|null>(null);
 const [ready,setReady]=useState(false), [busy,setBusy]=useState(false), [error,setError]=useState(""), [password,setPassword]=useState("");
 const [payout,setPayout]=useState<Payout|null>(null), [time,setTime]=useState(0), [currentDay,setCurrentDay]=useState(cashToday);
 const [ownedKey,setOwnedKey]=useState<string|null>(null);
 const running=useRef(false), owned=useRef<{key:string;input:RefundInput}|null>(null), detail=useRef<HTMLElement>(null);
 const ownedHere=!!marker&&ownedKey===marker.key;

 const lines=Object.entries(selection).map(([saleLineId,quantity])=>({saleLineId,quantity}));
 const invalid=lines.some(line=>{
  const original=invoice?.lines.find(item=>item.saleLineId===line.saleLineId);
  return !original||!/^[1-9][0-9]{0,11}$/.test(line.quantity)||BigInt(line.quantity)>BigInt(original.remainingQuantity);
 });
 const quoteKey=invoice?.paymentRecorded&&lines.length&&!invalid&&!marker?JSON.stringify({invoiceId:invoice.invoiceId,lines}):"";
 const quote=estimate.key===quoteKey?estimate.quote:undefined;
 const shown=outcome?.quote??quote;
 const expired=payout!==null&&(payout.expiresAt<=time||payout.date!==currentDay);

 useEffect(()=>{
  if(!quoteKey)return;
  const abort=new AbortController();
  const timer=setTimeout(()=>{
   void returnsFetch("/api/returns/quote",JSON.parse(quoteKey),undefined,false,abort.signal)
    .then(value=>{if(!abort.signal.aborted)setEstimate({key:quoteKey,quote:value});},
     ()=>{if(!abort.signal.aborted)setEstimate({key:quoteKey});});
  },150);
  return()=>{clearTimeout(timer);abort.abort();};
 },[quoteKey]);
 useEffect(()=>()=>searchAbort.current?.abort(),[]);
 useEffect(()=>{
  if(!payout)return;
  const timer=setInterval(()=>{setTime(Date.now());setCurrentDay(cashToday());},1000);
  return()=>clearInterval(timer);
 },[payout]);

 function update(result:{marker:RecoveryMarker;result:Outcome}){
  setMarker(result.marker);
  setOutcome(result.result);
  if(terminal(result.result))setPayout(null);
 }
 async function refresh(){
  const current=await readMarker();
  setMarker(current);
  setReady(true);
  if(!current){
   if(owned.current||marker){owned.current=null;setOwnedKey(null);setOutcome(null);setPayout(null);setInvoice(null);setSelection({});setInvoices([]);setCursor(null);setSearched(null);}
   return;
  }
  update(await check(current,role));
 }
 async function checkOriginal(quiet=false){
  if(running.current||payout&&!expired)return;
  running.current=true;
  if(!quiet){setBusy(true);setError("");}
  try{await refresh();}
  catch{
   if(!quiet||!marker){setReady(false);setError("Could not check refund recovery. Check the original request before handling cash.");}
  }finally{running.current=false;if(!quiet)setBusy(false);}
 }
 const onCheck=useEffectEvent(()=>void checkOriginal(true));
 useEffect(()=>{
  let active=true;
  void Promise.resolve().then(()=>{if(active)onCheck();});
  const channel=typeof BroadcastChannel==="undefined"?null:new BroadcastChannel("pos-test-returns-changes");
  if(channel)channel.onmessage=()=>onCheck();
  return()=>{active=false;channel?.close();};
 },[]);
 const waiting=ownedHere&&outcome?.state==="AWAITING_APPROVAL";
 useEffect(()=>{
  if(!waiting)return;
  const whenVisible=()=>{if(document.visibilityState==="visible"&&document.hasFocus())onCheck();};
  const timer=setInterval(whenVisible,4000);
  window.addEventListener("focus",whenVisible);
  return()=>{clearInterval(timer);window.removeEventListener("focus",whenVisible);};
 },[waiting]);

 async function search(next?:string){
  searchAbort.current?.abort();
  const abort=new AbortController();
  searchAbort.current=abort;
  const filter=next?searched??"":query.trim();
  setSearching(true);setError("");
  if(!next){setInvoice(null);setSelection({});setInvoices([]);setCursor(null);setSearched(null);}
  try{
   const params=new URLSearchParams({query:filter,limit:"12",...(next?{cursor:next}:{})});
   const page=await returnsFetch("/api/returns/invoices?"+params,undefined,undefined,false,abort.signal);
   if(abort.signal.aborted)return;
   setInvoices(old=>next?[...old,...page.items]:page.items);setCursor(page.nextCursor);setSearched(filter);
  }catch{if(!abort.signal.aborted)setError("Could not load the original bills. Try Search again.");}
  finally{if(!abort.signal.aborted)setSearching(false);}
 }
 function choose(chosen:Invoice,picked:ReturnSelection){
  setInvoice(chosen);setSelection(picked);setError("");
  requestAnimationFrame(()=>detail.current?.scrollIntoView?.({block:"start"}));
 }

 async function prepare(){
  const retry=marker?.state==="PENDING"&&ownedHere&&outcome?.state==="UNKNOWN";
  if(running.current||!ready||(!retry&&(marker||!quote))||role==="ADMIN"&&!password)return;
  running.current=true;
  setBusy(true);setError("");
  const secret=password;setPassword("");
  try{
   const input=retry?owned.current!.input:JSON.parse(quoteKey) as RefundInput;
   const original=retry?marker:await claim("REFUND");
   owned.current={key:original.key,input};
   setOwnedKey(original.key);
   setMarker(original);
   const payload={requestKey:original.key,context:original.context,input};
   const result=await returnsFetch(role==="ADMIN"?"/api/admin/returns":"/api/pos/returns/requests",
    role==="ADMIN"?{...payload,action:"PREPARE",password:secret}:payload);
   update(await acceptOutcome(original,result));
  }catch{
   setError("Could not confirm authorization. Check the original request before handling cash.");
   try{await refresh();}catch{/* Preserve the original key for recovery. */}
  }finally{running.current=false;setBusy(false);changed();}
 }
 async function beginRefund(){
  if(running.current||!marker||!ownedHere||marker.state!=="PENDING"||outcome?.state!=="APPROVED")return;
  running.current=true;
  setBusy(true);setError("");
  try{
   const fresh: {marker:RecoveryMarker;result:Outcome}=await check(marker,role);
   update(fresh);
   const expiresAt=Number(fresh.result.expiresAtMs), date=fresh.result.cashDate;
   if(fresh.result.state!=="APPROVED"||!date||date!==cashToday()||!Number.isSafeInteger(expiresAt)||expiresAt<=Date.now())throw Error();
   setMarker(await armRefund(fresh.marker));
   setTime(Date.now());
   setCurrentDay(cashToday());
   setPayout({date,expiresAt});
  }catch{
   setError("The refund approval could not be confirmed. Check the original request before handing over cash.");
   try{await refresh();}catch{/* Preserve the original key for recovery. */}
  }finally{running.current=false;setBusy(false);}
 }
 async function execute(){
  if(running.current||!marker||marker.state!=="ATTEMPTED"||!payout||expired)return;
  if(payout.date!==cashToday()||payout.expiresAt<=Date.now()){setTime(Date.now());setCurrentDay(cashToday());return;}
  running.current=true;
  setBusy(true);setError("");setPayout(null);
  try{
   if(!sameMarker(await readMarker(),marker))throw Error();
   const payload={confirmation:"CASH_HANDED_OVER",cashDate:payout.date};
   const result=await returnsFetch(role==="ADMIN"?"/api/admin/returns":"/api/pos/returns/"+marker.key+"/execute",
    role==="ADMIN"?{...payload,action:"EXECUTE",requestKey:marker.key}:payload);
   const saved=await acceptOutcome(marker,result);
   if(saved.result.state!=="COMMITTED")throw Error();
   update(saved);
  }catch{
   setError("Could not confirm the saved refund. Ask an Admin to reconcile the original payout.");
   try{await refresh();}catch{/* Preserve the original key for recovery. */}
  }finally{running.current=false;setBusy(false);changed();}
 }
 async function done(){
  if(!marker||running.current)return;
  running.current=true;setBusy(true);setError("");
  try{
   await acknowledge(marker,role);
   owned.current=null;
   setOwnedKey(null);
   setMarker(null);setOutcome(null);setPayout(null);setInvoice(null);setSelection({});setInvoices([]);setCursor(null);setSearched(null);
  }catch{setError("Could not close the refund. Try Done again to check the original result.");}
  finally{running.current=false;setBusy(false);}
 }

 const preparingAgain=ownedHere&&marker?.state==="PENDING"&&outcome?.state==="UNKNOWN";
 const recovering=!!marker&&!terminal(outcome)&&!payout&&(!ownedHere||marker.state==="ATTEMPTED"||outcome?.state==="AWAITING_RECONCILIATION");
 const authorize=(!marker&&!!quote)||preparingAgain;
 const canBegin=ownedHere&&marker?.state==="PENDING"&&outcome?.state==="APPROVED";
 return <div className="mx-auto grid max-w-4xl gap-5">
  {error&&<p role="alert" className="rounded-md border border-danger p-3 text-sm">{error}</p>}
  {!ready&&error&&!marker&&<Button variant="outline" loading={busy} onClick={()=>void checkOriginal()}>Retry refund recovery</Button>}
  {!marker&&<Card><fieldset disabled={!ready||busy} className="space-y-4">
   <CardTitle>Find the Bill</CardTitle>
   <form onSubmit={event=>{event.preventDefault();void search();}} className="flex gap-3">
    <Input aria-label="Find original invoice or product" type="search" value={query} maxLength={120} onChange={event=>setQuery(event.target.value)} placeholder="Bill number, product name, code, customer, phone or date"/>
    <Button type="submit" variant="outline" loading={searching}>Search</Button>
   </form>
   {searching&&<p role="status" className="text-sm">Looking up bills...</p>}
   <ReturnSearchResults invoices={invoices} onChoose={choose}/>
   {searched!==null&&!invoices.length&&!searching&&<p role="status" className="text-sm">{searched?"No bills match “"+searched+"”.":"No bills found."}</p>}
   {cursor&&<Button variant="outline" disabled={searching} onClick={()=>void search(cursor)}>Show more bills</Button>}
   {invoice&&<section ref={detail} aria-label="Selected bill" className="scroll-mt-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><div className="font-bold"><InvoiceReference value={invoice.invoiceNumber}/></div>
     {invoice.paymentRecorded&&<Button variant="outline" onClick={()=>setSelection(wholeBillSelection(invoice))}>Select all remaining</Button>}
    </div>
    {invoice.paymentRecorded?<div className="overflow-x-auto"><table className="w-full text-sm">
     <thead><tr>{["Select","Product","Return Qty","Paid Each"].map(label=><th key={label} className="p-2 text-left">{label}</th>)}</tr></thead>
     <tbody>{invoice.lines.map(line=><tr key={line.saleLineId}>
      <td><input type="checkbox" aria-label={"Select "+line.name} disabled={line.remainingQuantity==="0"} checked={selection[line.saleLineId]!==undefined} onChange={event=>{
       const checked=event.target.checked;
       setSelection(old=>{const next={...old};if(checked)next[line.saleLineId]="1";else delete next[line.saleLineId];return next;});
      }}/></td>
      <td>{line.name}<small className="block text-muted-foreground">Can return {line.remainingQuantity} of {line.quantity}</small></td>
      <td><Input aria-label={"Return Quantity — "+line.name} inputMode="numeric" maxLength={12}
       disabled={selection[line.saleLineId]===undefined} value={selection[line.saleLineId]??""}
       onChange={event=>setSelection({...selection,[line.saleLineId]:event.target.value})}/></td>
      <td>{displayMoney(line.unitPayablePaisa)}</td>
     </tr>)}</tbody>
    </table></div>:<p role="status" className="mt-3 text-sm">This bill has no recorded payment. A cash refund requires proof of the original payment.</p>}
    {invalid&&<p role="status" className="mt-3 text-sm">Enter a whole quantity within each item’s remaining return limit.</p>}
    {quoteKey&&estimate.key!==quoteKey&&<p role="status" className="mt-3 text-sm">Checking the refund total...</p>}
    {quoteKey&&estimate.key===quoteKey&&!quote&&<p role="alert" className="mt-3 text-sm">Refund unavailable. Check the original payment and remaining quantities.</p>}
   </section>}
  </fieldset></Card>}

  {(shown||marker)&&<Card className="space-y-3">
   <CardTitle>{marker?.kind==="DISPOSITION"?(outcome?.state==="COMMITTED"?"Inspection saved":"Returned-item inspection")
    :outcome?.state==="COMMITTED"?"Refund saved":"Cash Refund"}</CardTitle>
   {shown&&!terminal(outcome)&&<>
    <InvoiceReference value={shown.invoiceNumber}/>
    {shown.lines.map(line=><p key={line.saleLineId}>{line.name} × {line.quantity}: {displayMoney(line.refundPaisa)}</p>)}
    <p className="font-bold">Total refund: {displayMoney(shown.totalPaisa)}</p>
   </>}
   {authorize&&<>
    {role==="ADMIN"&&<Field label="Admin password" id="return-admin-password">
     <Input id="return-admin-password" type="password" autoComplete="off" value={password} onChange={event=>setPassword(event.target.value)}/>
    </Field>}
    <Button disabled={!ready||role==="ADMIN"&&!password} loading={busy} onClick={()=>void prepare()}>
     {preparingAgain?"Retry original authorization":role==="ADMIN"?"Authorize refund":"Request Admin approval"}
    </Button>
   </>}
   {waiting&&<p role="status">{role==="SALESPERSON"?"Waiting for Admin approval. Open Admin from the Shop POS menu and keep this window open.":"Waiting for approval of the original refund."}</p>}
   {canBegin&&<><p role="status">Admin approved this refund.</p><Button loading={busy} onClick={()=>void beginRefund()}>Start cash refund</Button></>}
   {payout&&!expired&&shown&&<>
    <p role="status">Give the customer {displayMoney(shown.totalPaisa)} in cash, then save the refund.</p>
    <Button loading={busy} onClick={()=>void execute()}>Cash Refunded · Save</Button>
   </>}
   {expired&&<p role="alert">Approval expired or the shop date changed. Ask an Admin to reconcile this payout before handling cash again.</p>}
   {recovering&&<p role="status">Admin needs to verify the original request before any cash is paid.</p>}
   {marker&&!terminal(outcome)&&(!payout||expired)&&<Button variant="outline" loading={busy} onClick={()=>void checkOriginal()}>Check refund status</Button>}
   {marker&&!terminal(outcome)&&<details><summary className="cursor-pointer text-sm">Recovery details for Admin</summary>
    <p className="break-all text-xs">Operation {marker.key}<br/>Context {marker.context}</p>
   </details>}
   {outcome?.state==="COMMITTED"&&outcome.refund&&<div aria-label="Saved refund">
    <p>Refunded {displayMoney(outcome.refund.totalPaisa)} on {outcome.refund.cashDate}.</p>
    <p>Returned items are awaiting inspection.</p>
   </div>}
   {outcome?.state==="CANCELLED"&&<p role="status">Admin cancelled the original request.</p>}
   {terminal(outcome)&&<Button loading={busy} onClick={()=>void done()}>Done</Button>}
  </Card>}
  {role==="ADMIN"&&<TestReturnsAdmin blocked={!!marker} onChanged={()=>void checkOriginal(true)}/>}
 </div>;
}
