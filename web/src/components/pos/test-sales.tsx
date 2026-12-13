"use client";

import {useEffect,useEffectEvent,useLayoutEffect,useRef,useState} from "react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Field} from "@/components/ui/field";
import {cashToday} from "@/lib/cash/client";
import {salesFetch,displayMoney,quote,prepareCashSale,submitCashSale,submitSale,restoreSale,acknowledgeSale,type CatalogProduct} from "@/lib/sales/client";
import {readMarker,type RecoveryMarker} from "@/lib/sales/recovery-store";
import type {Receipt} from "@/server/sales/service";
import type {RevisedReceipt} from "@/server/invoices/model";
import {InvoiceReference} from "./invoice-reference";
import {RevisedSaleReceipt} from "./test-revised-receipt";
import {TestSaleReceipt} from "./test-sale-receipt";

type Item = {product:CatalogProduct;quantity:string;price:string;discount:string};
type Admission = Awaited<ReturnType<typeof prepareCashSale>> & {day:string};
type RetainedSale = {expectedChargePaisa:string;labels:{name:string;quantity:string;totalPaisa:string}[]};
const maxPaisa = BigInt("9223372036854775807"), maxQuantity = BigInt("999999999999");
const wholeQuantity = /^[1-9][0-9]{0,11}$/;
const quantityId = (id:string) => "sale-quantity-" + id;
const optionId = (id:string) => "sale-option-" + id;
const saleChannel = "pos-test-sales-changes";

function notifySaleChange() {
 if (typeof BroadcastChannel === "undefined") return;
 const channel = new BroadcastChannel(saleChannel);
 channel.postMessage("changed");
 channel.close();
}

export function TestSales({cashManaged=false}:{cashManaged?:boolean}) {
 const [items,setItems]=useState<Item[]>([]), [query,setQuery]=useState(""), [activeIndex,setActiveIndex]=useState(-1);
 const [catalog,setCatalog]=useState<{query:string;items?:CatalogProduct[]}>({query:""});
 const [customer,setCustomer]=useState(""), [phone,setPhone]=useState(""), [cash,setCash]=useState("");
 const [admitted,setAdmitted]=useState<Admission|null>(null), [today,setToday]=useState(cashToday), [verifiedDate,setVerifiedDate]=useState("");
 const [ready,setReady]=useState(false), [busy,setBusy]=useState(false), [checking,setChecking]=useState(false), [error,setError]=useState("");
 const [marker,setMarker]=useState<RecoveryMarker|null>(null), [receipt,setReceipt]=useState<Receipt|null>(null), [cancelled,setCancelled]=useState(false);
 const [retained,setRetained]=useState<RetainedSale|null>(null);
 const running=useRef(false), searchInput=useRef<HTMLInputElement>(null), cashHeading=useRef<HTMLHeadingElement>(null);
 const focusQuantity=useRef<string|null>(null), focusSearch=useRef(true);
 const search=query.trim(), options=search&&catalog.query===search?catalog.items:undefined, highlighted=options?.[activeIndex];

 const totals=items.map(item=>quote(item.price,item.quantity,item.discount));
 const rawSum=totals.every(total=>total!==null)?totals.reduce((sum,total)=>sum+BigInt(total!),BigInt(0)):null;
 const sum=rawSum!==null&&rawSum<=maxPaisa?rawSum:null;
 const valid=items.length>0&&sum!==null&&sum>BigInt(0);
 const tender=!cash.trim()?(cashManaged?sum:null):/^[1-9][0-9]{0,16}$/.test(cash.trim())?BigInt(cash.trim())*BigInt(100):null;
 const coversInvoice=tender!==null&&sum!==null&&tender>BigInt(0)&&tender<=maxPaisa&&tender>=sum;
 const changedDay=admitted!==null&&today!==admitted.day, cashDate=changedDay?verifiedDate:today;

 useEffect(()=>{
  if(!search)return;
  const abort=new AbortController();
  const timeout=setTimeout(()=>{
   void salesFetch("/api/pos/products?query="+encodeURIComponent(search),undefined,undefined,abort.signal)
    .then(data=>{if(!abort.signal.aborted)setCatalog({query:search,items:data.items});},
     ()=>{if(!abort.signal.aborted)setCatalog({query:search});});
  },100);
  return()=>{clearTimeout(timeout);abort.abort();};
 },[search]);
 useEffect(()=>{
  if(!admitted)return;
  const timer=setInterval(()=>setToday(cashToday()),1000);
  return()=>clearInterval(timer);
 },[admitted]);
 useLayoutEffect(()=>{
  if(focusQuantity.current){
   const input=document.getElementById(quantityId(focusQuantity.current));
   focusQuantity.current=null;
   if(input instanceof HTMLInputElement){input.focus();input.select();}
  }else if(focusSearch.current&&ready&&!busy&&!checking&&!marker){
   focusSearch.current=false;
   searchInput.current?.focus();
  }
 },[items,ready,busy,checking,marker]);
 useLayoutEffect(()=>{if(admitted)cashHeading.current?.focus();},[admitted]);
 useEffect(()=>{
  if(highlighted)document.getElementById(optionId(highlighted.id))?.scrollIntoView({block:"nearest"});
 },[highlighted]);

 async function refreshOriginal() {
  let original:RecoveryMarker|null;
  try{original=await readMarker();}
  catch{setReady(false);setError("Sale recovery is unavailable. Reopen the shop screen to check again.");return;}
  setMarker(original);
  setReady(true);
  setRetained(null);
  setCancelled(false);
  if(!original){
   if(marker){setReceipt(null);resetDraft();}
   return;
  }
  if(receipt&&marker?.key===original.key)return;
  if(receipt){setReceipt(null);resetDraft();}
  try{
   const result=await restoreSale(original);
   setMarker(result.marker);
   setCancelled(result.outcome.state==="CANCELLED");
   if(result.outcome.state==="COMMITTED")setReceipt(result.outcome.receipt);
   setError("");
  }catch{
   if(cashManaged)try{
    const result=await salesFetch("/api/counter-cash/admissions/"+original.key+"?kind=SALE");
    setRetained(result.retainedSale??null);
   }catch{/* Keep the original key even if the admission cannot be read. */}
   setError("The original sale still needs verification. Ask an Admin to check it before collecting cash again.");
  }
 }

 async function checkOriginal() {
  if(running.current||admitted)return;
  running.current=true;
  setChecking(true);
  setError("");
  try{await refreshOriginal();}
  finally{running.current=false;setChecking(false);}
 }

 const checkOnOpen=useEffectEvent(()=>{void checkOriginal();});
 useEffect(()=>{
  let active=true;
  void Promise.resolve().then(()=>{if(active)checkOnOpen();});
  if(typeof BroadcastChannel==="undefined")return()=>{active=false;};
  const channel=new BroadcastChannel(saleChannel);
  channel.onmessage=()=>checkOnOpen();
  return()=>{active=false;channel.close();};
 },[]);

 function resetDraft(){
  focusSearch.current=true;
  setItems([]);setQuery("");setActiveIndex(-1);setCustomer("");setPhone("");setCash("");setVerifiedDate("");
 }
 function add(product:CatalogProduct){
  const existing=items.some(item=>item.product.id===product.id);
  if(!existing&&items.length>=50){setError("An invoice can contain up to 50 products.");return;}
  focusQuantity.current=product.id;
  setItems(old=>existing?old.map(item=>{
   if(item.product.id!==product.id)return item;
   const quantity=wholeQuantity.test(item.quantity)&&BigInt(item.quantity)<maxQuantity?(BigInt(item.quantity)+BigInt(1)).toString():item.quantity;
   return {...item,quantity};
  }):[...old,{product,quantity:"1",price:(BigInt(product.sellingPricePaisa)/BigInt(100)).toString(),discount:"0"}]);
  setQuery("");setActiveIndex(-1);setError("");
 }
 function edit(id:string,field:"quantity"|"price"|"discount",value:string){
  setItems(old=>old.map(item=>item.product.id===id?{...item,[field]:value}:item));
 }
 async function createInvoice(withoutPayment=false){
  if(running.current||marker||!ready||!valid||admitted)return;
  if(!withoutPayment&&(cashManaged||cash.trim())&&!coversInvoice){setError("Enter a whole-PKR cash amount that covers the invoice total.");return;}
  running.current=true;
  setBusy(true);setError("");
  try{
   const lines=items.map(item=>({productId:item.product.id,quantity:item.quantity,unitPricePaisa:(BigInt(item.price)*BigInt(100)).toString(),discountPercent:item.discount}));
   if(cashManaged&&!withoutPayment){
    const day=cashToday(),value=await prepareCashSale(lines,tender!.toString(),customer.trim(),phone.trim());
    setToday(cashToday());setVerifiedDate("");setMarker(value.marker);setAdmitted({...value,day});
   }else{
    const saved=await submitSale(lines,withoutPayment?null:tender?.toString()??null,customer.trim(),phone.trim());
    setMarker(saved.marker);setReceipt(saved.outcome.receipt);
   }
  }catch{
   setError("Could not confirm the invoice. Check the original sale before starting another one.");
   await refreshOriginal();
  }finally{running.current=false;setBusy(false);notifySaleChange();}
 }
 async function saveCash(){
  if(running.current||!admitted||!coversInvoice||tender===null)return;
  const day=cashToday();
  if(day!==today){setToday(day);return;}
  if(!cashDate||cashDate<admitted.day||cashDate>day){setError("Select the verified date when you received the cash.");return;}
  running.current=true;
  setBusy(true);setError("");setAdmitted(null);
  try{
   const saved=await submitCashSale(admitted.marker,admitted.command,cashDate,tender.toString());
   setMarker(saved.marker);setReceipt(saved.outcome.receipt);
  }catch{
   setError("Could not confirm the saved invoice. Keep the original sale for verification.");
   await refreshOriginal();
  }finally{running.current=false;setBusy(false);notifySaleChange();}
 }
 async function done(){
  if(!marker||running.current)return;
  running.current=true;
  setBusy(true);setError("");
  try{
   await acknowledgeSale(marker,receipt?.id);
   setMarker(null);setReceipt(null);setCancelled(false);setRetained(null);resetDraft();notifySaleChange();
  }catch{setError("Could not close this invoice. Try Done again to check the saved sale.");}
  finally{running.current=false;setBusy(false);}
 }

 return <>
  {error&&!receipt&&<p role="alert" className="mb-3 rounded-md border border-danger p-3 text-sm">{error}</p>}
  {!ready&&!checking&&error&&<Button className="mb-3" variant="outline" onClick={()=>void checkOriginal()}>Retry sale recovery</Button>}
  {checking&&!marker&&<p role="status" className="mb-3 text-sm">Checking for an unfinished sale...</p>}
  {marker&&!admitted&&!receipt&&<section aria-label="Sale recovery" className="mb-4 grid gap-3 rounded-lg border p-4">
   <strong>{cancelled?"Admin confirmed cancellation":"Original sale awaiting verification"}</strong>
   <Button variant="outline" loading={checking} disabled={busy} onClick={()=>void checkOriginal()}>Check original sale</Button>
   {retained&&!cancelled&&<div>{retained.labels.map((line,index)=><p key={index}>{line.name} · {line.quantity} · {displayMoney(line.totalPaisa)}</p>)}<p>Total: {displayMoney(retained.expectedChargePaisa)}</p></div>}
   {cashManaged&&!cancelled&&<p className="text-sm">Admin can review this sale in Daily Closing under Resolve Original Cash Outcome.</p>}
   <details><summary className="cursor-pointer text-sm">Recovery details for Admin</summary><p className="break-all text-xs">Operation {marker.key}<br/>Context {marker.context}</p></details>
   {cancelled&&<Button loading={busy} disabled={checking} onClick={()=>void done()}>Continue to a new sale</Button>}
  </section>}
  <form aria-label="Make a sale" data-unsaved-changes={items.length>0} onSubmit={event=>event.preventDefault()} noValidate>
   <fieldset disabled={!ready||!!marker||busy||checking} className="grid min-w-0 gap-5 rounded-lg border bg-card p-4 sm:p-6">
    <Field id="test-sale-product" label="Find Product"><Input ref={searchInput} id="test-sale-product" role="combobox" aria-label="Find Product"
     aria-expanded={!!options?.length} aria-controls={options?.length?"test-sale-options":undefined} aria-autocomplete="list"
     aria-activedescendant={highlighted?optionId(highlighted.id):undefined} autoComplete="off" maxLength={120}
     value={query} onChange={event=>{setQuery(event.target.value);setActiveIndex(-1);}} onKeyDown={event=>{
      if(event.nativeEvent.isComposing)return;
      if(event.key==="Enter"){
       event.preventDefault();
       const typed=search.toLowerCase(),exact=options?.find(product=>product.code.toLowerCase()===typed||product.name.toLowerCase()===typed);
       const chosen=highlighted??exact??options?.[0];
       if(chosen)add(chosen);
      }else if(event.key==="Escape"&&query){event.preventDefault();setQuery("");setActiveIndex(-1);}
      else if(options?.length&&(event.key==="ArrowDown"||event.key==="ArrowUp")){
       event.preventDefault();
       setActiveIndex(index=>event.key==="ArrowDown"?(index+1)%options.length:index<=0?options.length-1:index-1);
      }
     }}/></Field>
    {search&&catalog.query!==search&&<p role="status" className="text-sm">Finding products...</p>}
    {search&&catalog.query===search&&!options&&<p role="status" className="text-sm">Search unavailable. Change the query to try again.</p>}
    {options?.length===0&&<p role="status" className="text-sm">No matching products.</p>}
    {!!options?.length&&<ul id="test-sale-options" role="listbox" aria-label="Matching products" className="max-h-56 overflow-y-auto">
     {options.map((product,index)=><li key={product.id} id={optionId(product.id)} role="option" aria-selected={index===activeIndex} className={index===activeIndex?"rounded-md bg-accent":undefined}>
      <Button variant="ghost" tabIndex={-1} className="w-full justify-start text-left" onClick={()=>add(product)}>{product.name} {product.sizeLabel} / {product.code}</Button>
     </li>)}
    </ul>}
    <section className="min-w-0 border-t pt-4"><h2 className="mb-3 text-base font-semibold">Current Items ({items.length})</h2>
     {!items.length?<p className="text-sm text-muted-foreground">Find a product to start this sale.</p>:<ul className="grid min-w-0 divide-y">{items.map((i,n)=><li key={i.product.id} className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_44px] items-start gap-3 py-3 first:pt-0 last:pb-0 md:grid-cols-[minmax(0,1fr)_88px_144px_104px_100px_44px]">
      <p className="col-span-2 break-words font-bold md:col-span-1 md:pt-8">{i.product.name} {i.product.sizeLabel}</p>
      <div className="col-start-1 row-start-2 min-w-0 md:col-start-auto md:row-start-auto"><Field id={"s-discount-"+n} label="Discount %"><Input id={"s-discount-"+n} aria-label={i.product.name+" discount (%), item "+(n+1)} inputMode="numeric" value={i.discount} onChange={e=>edit(i.product.id,"discount",e.target.value)}/></Field></div>
      <div className="col-span-2 col-start-2 row-start-2 min-w-0 md:col-span-1 md:col-start-auto md:row-start-auto"><Field id={quantityId(i.product.id)} label="Quantity"><div className="flex min-w-0 gap-1"><Button size="sm" variant="outline" className="w-11 px-0" aria-label={"Decrease "+i.product.name+" quantity, item "+(n+1)} disabled={!wholeQuantity.test(i.quantity)||BigInt(i.quantity)<=BigInt(1)} onClick={()=>edit(i.product.id,"quantity",(BigInt(i.quantity)-BigInt(1)).toString())}>-</Button><Input id={quantityId(i.product.id)} aria-label={i.product.name+" quantity, item "+(n+1)} inputMode="numeric" value={i.quantity} onChange={e=>edit(i.product.id,"quantity",e.target.value)} onKeyDown={e=>{
       if(e.key!=="Enter"||e.nativeEvent.isComposing)return;
       e.preventDefault();
       if(!wholeQuantity.test(i.quantity)){setError("Enter a positive whole quantity for "+i.product.name+".");return;}
       setError("");searchInput.current?.focus();
      }}/><Button size="sm" variant="outline" className="w-11 px-0" aria-label={"Increase "+i.product.name+" quantity, item "+(n+1)} disabled={!wholeQuantity.test(i.quantity)||BigInt(i.quantity)>=maxQuantity} onClick={()=>edit(i.product.id,"quantity",(BigInt(i.quantity)+BigInt(1)).toString())}>+</Button></div></Field></div>
      <div className="col-span-3 col-start-1 row-start-3 min-w-0 md:col-span-1 md:col-start-auto md:row-start-auto"><Field id={"s-price-"+n} label="Price (PKR)"><Input id={"s-price-"+n} aria-label={i.product.name+" price (PKR), item "+(n+1)} inputMode="numeric" value={i.price} onChange={e=>edit(i.product.id,"price",e.target.value)}/></Field></div>
      <p className="numeric col-span-3 row-start-4 break-all text-right font-bold md:col-span-1 md:row-start-auto md:pt-9">{totals[n]===null?"Invalid":displayMoney(totals[n]!)}</p><Button variant="ghost" className="sale-remove-button col-start-3 row-start-1 w-11 px-0 md:col-start-auto md:row-start-auto md:mt-7" aria-label={"Remove "+i.product.name} onClick={()=>setItems(old=>old.filter(x=>x!==i))}>×</Button>
     </li>)}</ul>}
    </section>
    <details className="optional-details"><summary>Customer (Optional)</summary><div className="grid gap-3 pb-2 pt-3 sm:grid-cols-2"><Field id="s-customer" label="Customer name (optional)"><Input id="s-customer" value={customer} maxLength={120} autoComplete="off" onChange={e=>setCustomer(e.target.value)}/></Field><Field id="s-phone" label="Customer phone (optional)"><Input id="s-phone" value={phone} maxLength={40} autoComplete="off" onChange={e=>setPhone(e.target.value)}/></Field></div></details>
    <div className="flex justify-between border-t pt-4"><strong>Total</strong><output data-testid="sale-total" className="numeric text-3xl font-bold">{sum===null?"Unavailable":displayMoney(sum.toString())}</output></div>
    {!cashManaged&&<Field id="s-cash" label="Cash Tendered (PKR)" hint="Optional.">
     <Input id="s-cash" inputMode="numeric" maxLength={17} autoComplete="off" value={cash} onChange={event=>setCash(event.target.value)}/>
    </Field>}
    {!admitted&&<div className="flex flex-wrap gap-3">
     <Button disabled={!valid} onClick={()=>void createInvoice()}>Create Invoice</Button>
     {cashManaged&&<Button variant="ghost" disabled={!valid} onClick={()=>void createInvoice(true)}>Save without payment</Button>}
     <Button variant="outline" onClick={()=>{resetDraft();setError("");}}>Cancel Sale</Button>
    </div>}
   </fieldset>
  </form>
  {busy&&!receipt&&<p role="status" className="mt-3 text-sm">Saving the original sale...</p>}
  {admitted&&<section aria-label="Receive cash" className="mt-4 grid gap-3 rounded-lg border bg-card p-4">
   <h2 className="font-semibold" tabIndex={-1} ref={cashHeading}>Receive cash</h2>
   <p>Collect {sum===null?"the invoice total":displayMoney(sum.toString())} for this invoice.</p>
   <Field id="s-actual-cash" label="Cash Received (PKR)" hint="Leave blank for exact cash.">
    <Input id="s-actual-cash" inputMode="numeric" maxLength={17} autoComplete="off" value={cash} onChange={event=>setCash(event.target.value)}/>
   </Field>
   <p>Change: {coversInvoice?displayMoney((tender!-sum!).toString()):"Enter enough cash to cover the total."}</p>
   {changedDay&&<Field id="sale-actual-cash-date" label="Actual Cash Date (Asia/Karachi)">
    <Input id="sale-actual-cash-date" type="date" min={admitted.day} max={today} value={verifiedDate} onChange={event=>setVerifiedDate(event.target.value)}/>
   </Field>}
   <div><Button disabled={busy||!coversInvoice||!cashDate} onClick={()=>void saveCash()}>Cash Received · Save Invoice</Button></div>
  </section>}
  {receipt&&<TestSaleReceipt receipt={receipt} settling={busy} actionError={error} onDone={()=>void done()}/>}
 </>;
}
export function TestSalesHistory({revisions=false}:{revisions?:boolean}){
 const [revised,setRevised]=useState<RevisedReceipt|null>(null),[originalChoice,setOriginalChoice]=useState<Receipt|null>(null);
 const[items,setItems]=useState<{id:string;number:string;recordedAtMs:string;totalPaisa:string;customerName:string}[]>([]),[error,setError]=useState(""),[receipt,setReceipt]=useState<Receipt|null>(null),[cursor,setCursor]=useState<string|null>(null),[query,setQuery]=useState("");
 const applied=useRef(""),generation=useRef(0);const[loading,setLoading]=useState(false);
 const [opening,setOpening]=useState<string|null>(null), invoiceRequest=useRef<AbortController|null>(null);
 useEffect(()=>()=>invoiceRequest.current?.abort(),[]);
 async function openInvoice(id:string){
  if(invoiceRequest.current)return;
  const request=new AbortController();invoiceRequest.current=request;setOpening(id);setError("");setOriginalChoice(null);
  try{
   if(revisions){
    const value=await salesFetch("/api/invoices/"+id+"/receipts",undefined,undefined,request.signal);
    if(request.signal.aborted)return;
    if(value.current){setOriginalChoice(value.original);setRevised(value.current);}else setReceipt(value.original);
   }else{
    const value=await salesFetch("/api/pos/sales/"+id,undefined,undefined,request.signal);
    if(!request.signal.aborted)setReceipt(value);
   }
  }catch{if(!request.signal.aborted)setError("Could not open the saved invoice. Select View Invoice to try again.");}
  finally{invoiceRequest.current=null;if(!request.signal.aborted)setOpening(null);}
 }
 const load=async(next?:string)=>{const filter=next?applied.current:query.trim(),ticket=++generation.current;setLoading(true);try{const params=new URLSearchParams();if(next)params.set("cursor",next);if(filter)params.set("query",filter);const r=await salesFetch("/api/pos/sales"+(params.size?"?"+params.toString():""));if(ticket!==generation.current)return;applied.current=filter;setError("");setItems(old=>next?[...old,...r.items]:r.items);setCursor(r.nextCursor);}catch{if(ticket===generation.current)setError("Saved invoices unavailable.");}finally{if(ticket===generation.current)setLoading(false);}};
 useEffect(()=>{let active=true;const ticket=++generation.current;void salesFetch("/api/pos/sales").then(r=>{if(active&&ticket===generation.current){setItems(r.items);setCursor(r.nextCursor);}}).catch(()=>{if(active&&ticket===generation.current)setError("Saved invoices unavailable.");});return()=>{active=false;};},[]);
 return <><form onSubmit={e=>{e.preventDefault();void load();}} className="mb-4 flex gap-3"><Input aria-label="Find saved invoice or product" placeholder="Search invoice or product" value={query} maxLength={120} onChange={e=>setQuery(e.target.value)}/><Button type="submit" variant="outline">Search</Button></form>{error&&<p role="alert">{error}</p>}{opening&&<p role="status">Opening invoice...</p>}<div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr>{["Invoice","Date / Time","Customer","Total","Action"].map(h=><th key={h} className="p-3 text-left">{h}</th>)}</tr></thead><tbody>{items.map(i=><tr key={i.id}><td className="max-w-48 p-3"><InvoiceReference value={i.number}/></td><td>{new Date(Number(i.recordedAtMs)).toLocaleString("en-PK",{timeZone:"Asia/Karachi"})}</td><td>{i.customerName||"Not recorded"}</td><td>{displayMoney(i.totalPaisa)}</td><td><Button variant="outline" size="sm" loading={opening===i.id} disabled={opening!==null} onClick={()=>void openInvoice(i.id)}>View Invoice</Button></td></tr>)}</tbody></table></div>{cursor&&<Button disabled={loading} onClick={()=>{void load(cursor);}}>More invoices</Button>}{originalChoice&&<Button variant="outline" onClick={()=>{setRevised(null);setReceipt(originalChoice);setOriginalChoice(null);}}>View Immutable Original</Button>}{revised&&<RevisedSaleReceipt receipt={revised} onDone={()=>setRevised(null)}/ >}{receipt&&<TestSaleReceipt receipt={receipt} onDone={()=>setReceipt(null)}/>}</>;
}
