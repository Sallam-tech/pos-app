"use client";
import Link from "next/link";
import {useEffect,useState} from "react";
import {Button} from "@/components/ui/button";
import {Card} from "@/components/ui/card";
import {Field} from "@/components/ui/field";
import {Input} from "@/components/ui/input";
import {Dialog} from "@/components/ui/dialog";
import {inventoryRead,money,paisa,whole,useInventoryMutation,type AdminProduct,type MutationResult} from "@/lib/inventory/client";
import {ProductArchiveDialog} from "./product-archive-dialog";
type Props={product:AdminProduct;onSaved:(v:MutationResult)=>void};
function MetadataForm({product:p,onSaved}:Props){
 const [name,setName]=useState(p.name),[category,setCategory]=useState(p.category??""),[threshold,setThreshold]=useState(p.lowStockThreshold),[barcode,setBarcode]=useState(p.barcode??""),[reason,setReason]=useState(""),[error,setError]=useState(""),m=useInventoryMutation(onSaved);
 function save(event: React.FormEvent) {
  event.preventDefault();
  setError("");
  const nextName = name.trim(), nextCategory = category.trim() || null, nextBarcode = barcode.trim() || null;
  const nextThreshold = (threshold.trim() || "0").replace(/^0+(?=\d)/, "");
  if (!nextName || !reason.trim()) { setError("Enter a product name and the reason for the change."); return; }
  if (nextBarcode && !/^[\x21-\x7e]{1,128}$/.test(nextBarcode)) {
   setError("Use a barcode without spaces, or leave it blank."); return;
  }
  try { whole(nextThreshold); }
  catch { setError("Enter a whole number for the low stock alert."); return; }
  const changes = {
   ...(nextName !== p.name ? {name:nextName} : {}),
   ...(nextCategory !== p.category ? {category:nextCategory} : {}),
   ...(nextBarcode !== p.barcode ? {barcode:nextBarcode} : {}),
   ...(nextThreshold !== p.lowStockThreshold ? {lowStockThreshold:nextThreshold} : {}),
  };
  if (!Object.keys(changes).length) { setError("Change at least one product detail."); return; }
  void m.submit("/api/admin/products/"+p.id+"/edit",{
   productId:p.id, expectedProductVersion:p.productVersion, reason:reason.trim(), ...changes,
  });
 }
 return <Card className="p-5 sm:p-6"><form aria-label="Edit saved product" data-unsaved-changes={!!reason||name!==p.name||category!==(p.category??"")||threshold!==p.lowStockThreshold||barcode!==(p.barcode??"")} className="grid gap-4" onSubmit={save}>
 <fieldset disabled={m.busy||m.uncertain||p.archivedAtMs!==null} className="grid min-w-0 gap-4"><legend className="sr-only">Product details</legend>
 <Field id="product-edit-name" label="Product Name *"><Input id="product-edit-name" value={name} maxLength={120} autoComplete="off" onChange={e=>setName(e.target.value)}/></Field>
 <div className="grid gap-4 sm:grid-cols-2"><Field id="product-edit-category" label="Category"><Input id="product-edit-category" value={category} maxLength={80} autoComplete="off" onChange={e=>setCategory(e.target.value)}/></Field><Field id="product-edit-threshold" label="Low Stock Alert" hint="Leave blank for 0."><Input id="product-edit-threshold" value={threshold} inputMode="numeric" autoComplete="off" onChange={e=>setThreshold(e.target.value)}/></Field></div>
 <details className="optional-details"><summary>More Details</summary><p className="my-3 text-sm">Product Code: {p.code} · Unit: {p.unit}{p.sizeLabel?" · "+p.sizeLabel:""}</p><Field id="product-edit-barcode" label="Barcode identifier (optional)"><Input id="product-edit-barcode" value={barcode} maxLength={128} autoComplete="off" onChange={e=>setBarcode(e.target.value)}/></Field></details>
 <Field id="product-edit-reason" label="Reason for Change *"><Input id="product-edit-reason" value={reason} maxLength={160} autoComplete="off" onChange={e=>setReason(e.target.value)}/></Field><Button type="submit" loading={m.busy}>Save Product Details</Button></fieldset>{(error||m.error)&&<p role="alert" className="text-sm text-danger">{error||m.error}</p>}</form></Card>;
}
function PriceForm({product:p,onSaved,buying=false}:Props&{buying?:boolean}){
 const [value,setValue]=useState(""),[reason,setReason]=useState(""),[confirmed,setConfirmed]=useState(false),[error,setError]=useState(""),m=useInventoryMutation(onSaved),kind=buying?"Buying":"Selling";
 return <details className="summary-panel"><summary className="cursor-pointer p-4 font-semibold">Update {kind} Price</summary><form className="grid gap-4 border-t p-5" aria-label={"Update "+kind.toLowerCase()+" price"} data-unsaved-changes={!!value||!!reason} onSubmit={e=>{e.preventDefault();setError("");try{const next=paisa(whole(value));if(!reason.trim()||buying&&!confirmed||!buying&&BigInt(next)<BigInt(p.buyingPricePaisa))throw Error();void m.submit("/api/admin/products/"+p.id+(buying?"/reprice":"/selling-price"),{productId:p.id,expectedProductVersion:p.productVersion,reason,...(buying?{expectedBalanceVersion:p.balanceVersion,buyingPricePaisa:next,confirmAllRemaining:true}:{sellingPricePaisa:next})});}catch{setError("Enter a positive whole-PKR price, reason and required confirmation. Selling price must cover current buying price.");}}}>
 <p>Current {kind} Price: <strong>{money(buying?p.buyingPricePaisa:p.sellingPricePaisa)}</strong>{buying?" · Remaining Stock: "+p.quantity+" "+p.unit:""}</p>
 <fieldset disabled={m.busy||m.uncertain||!buying&&p.archivedAtMs!==null} className="grid gap-4"><legend className="sr-only">{kind} price change</legend><Field id={buying?"product-new-buying":"product-new-selling"} label={"New "+kind+" Price (Rs.) *"}><Input id={buying?"product-new-buying":"product-new-selling"} value={value} inputMode="numeric" autoComplete="off" onChange={e=>{setValue(e.target.value);setConfirmed(false);}}/></Field>
 <Field id={buying?"product-buying-reason":"product-selling-reason"} label="Reason *"><Input id={buying?"product-buying-reason":"product-selling-reason"} value={reason} maxLength={160} autoComplete="off" onChange={e=>setReason(e.target.value)}/></Field>
 {buying&&<label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>I confirm the new buying price applies to all remaining inventory. Historical sold costs stay unchanged.</label>}<Button type="submit">Update {kind} Price</Button></fieldset>{(error||m.error)&&<p role="alert" className="text-sm text-danger">{error||m.error}</p>}</form></details>;
}
function StockCorrection({product:p,onSaved}:Props){
 const [target,setTarget]=useState(""),[reason,setReason]=useState(""),[review,setReview]=useState(false),[error,setError]=useState(""),m=useInventoryMutation(onSaved),difference=/^(0|[1-9][0-9]{0,11})$/.test(target)?(BigInt(target)-BigInt(p.quantity)).toString():null;
 return <details id="stock-correction" className="summary-panel"><summary className="cursor-pointer p-4 font-semibold">Correct Stock</summary><form className="grid gap-4 border-t p-5" aria-label="Correct saved stock" data-unsaved-changes={!!target||!!reason} onSubmit={e=>{e.preventDefault();setError("");try{whole(target);if(!reason.trim()||difference==="0"||difference===null)throw Error();setReview(true);}catch{setError("Enter an actual whole-unit count and reason; unchanged stock needs no correction.");}}}>
 <p>Current Available Quantity: <strong>{p.quantity} {p.unit}</strong></p><p className="text-sm text-muted-foreground">This corrects stock; it does not record a purchase, expense or cash movement.</p>
 <fieldset disabled={m.busy||m.uncertain} className="grid gap-4"><legend className="sr-only">Stock correction</legend><Field id="correction-quantity" label="Correct Quantity *"><Input id="correction-quantity" value={target} inputMode="numeric" autoComplete="off" onChange={e=>{setTarget(e.target.value);setReview(false);}}/></Field><Field id="correction-reason" label="Reason for Correction *"><Input id="correction-reason" value={reason} maxLength={160} autoComplete="off" onChange={e=>{setReason(e.target.value);setReview(false);}}/></Field><p>Difference: <output>{difference??"—"}</output></p><Button type="submit">Review Stock Correction</Button></fieldset>{(error||m.error)&&<p role="alert" className="text-sm text-danger">{error||m.error}</p>}
 <Dialog open={review} onOpenChange={setReview} title="Confirm Stock Correction" description={p.name+": "+p.quantity+" → "+target+" "+p.unit+". Reason: "+reason}><div className="flex gap-3"><Button disabled={m.busy||m.uncertain} onClick={()=>{setReview(false);void m.submit("/api/admin/products/"+p.id+"/adjust",{productId:p.id,expectedProductVersion:p.productVersion,expectedBalanceVersion:p.balanceVersion,targetQuantity:target,reason});}}>Confirm Stock Correction</Button><Button variant="outline" onClick={()=>setReview(false)}>Cancel</Button></div></Dialog></form></details>;
}
function StatusForm({product:p,onSaved}:Props){
 const [reason,setReason]=useState(""),[review,setReview]=useState(false),[archiving,setArchiving]=useState(false),m=useInventoryMutation(onSaved),stopped=p.archivedAtMs!==null;
 return <Card className="p-5"><h2 className="section-title">Product Status</h2><p className="mt-2">{stopped?"Archived":p.sellingActive?"Active":"Stopped"} · Stock: {p.quantity} {p.unit}</p>{p.priceNeedsReview&&<p className="mt-2 text-sm text-warning">Selling price needs review against the current buying price.</p>}
 <fieldset disabled={m.busy||m.uncertain||stopped} className="mt-4 grid gap-3"><legend className="sr-only">Selling status</legend><Field id="product-status-reason" label="Reason *"><Input id="product-status-reason" value={reason} maxLength={160} autoComplete="off" onChange={e=>setReason(e.target.value)}/></Field><div className="flex flex-wrap gap-3"><Button disabled={!reason.trim()||!p.sellingActive&&p.priceNeedsReview} variant="outline" onClick={()=>setReview(true)}>{p.sellingActive?"Stop Selling":"Resume Selling"}</Button><Button variant="outline" onClick={()=>setArchiving(true)}>Delete Item</Button></div></fieldset>
 {stopped&&<p className="mt-3 text-sm text-muted-foreground">Stock and history are retained. Stock corrections and explicit buying-price changes remain available.</p>}{m.error&&<p role="alert">{m.error}</p>}
 <Dialog open={review} onOpenChange={setReview} title={p.sellingActive?"Stop Selling":"Resume Selling"} description={p.name+". "+reason}><div className="flex gap-3"><Button disabled={m.busy||m.uncertain} onClick={()=>{setReview(false);void m.submit("/api/admin/products/"+p.id+"/status",{productId:p.id,expectedProductVersion:p.productVersion,reason:reason.trim(),sellingActive:!p.sellingActive});}}>Confirm Product Status</Button><Button variant="outline" onClick={()=>setReview(false)}>Cancel</Button></div></Dialog>
 {archiving&&<ProductArchiveDialog product={p} onClose={()=>setArchiving(false)} onSaved={result=>{setArchiving(false);onSaved(result);}}/>}</Card>;
}
function History({id}:{id:string}){
 const [kind,setKind]=useState<"events"|"movements">("events"),[cursor,setCursor]=useState(""),[state,setState]=useState<{key:string;items?:Record<string,unknown>[];nextCursor?:string|null;error?:boolean}>({key:""}),key=kind+cursor;
 useEffect(()=>{const c=new AbortController();void inventoryRead<{items:Record<string,unknown>[];nextCursor:string|null}>("/api/admin/products/"+id+"/"+kind+(cursor?"?cursor="+encodeURIComponent(cursor):""),c.signal).then(v=>setState({key,...v}),()=>{if(!c.signal.aborted)setState({key,error:true});});return()=>c.abort();},[id,kind,cursor,key]);
 return <details className="summary-panel"><summary className="cursor-pointer p-4 font-semibold">Saved Product History</summary><div className="grid gap-3 border-t p-4"><div className="flex flex-wrap gap-2">{(["events","movements"] as const).map(v=><Button key={v} size="sm" variant={kind===v?"default":"outline"} onClick={()=>{setKind(v);setCursor("");}}>{v==="events"?"Product Changes":"Stock Movements"}</Button>)}</div>{state.key!==key?<p role="status">Loading history...</p>:state.error?<p role="alert">History unavailable.</p>:<>{state.items?.map((v,i)=><article className="rounded border p-3 text-sm" key={String(v.operationId)+i}><strong>{String(v.kind)}</strong><p>{String(v.reason)} · {new Date(Number(v.recordedAtMs)).toLocaleString("en-PK",{timeZone:"Asia/Karachi"})}</p>{kind==="movements"&&<p>{String(v.beforeQuantity)} → {String(v.afterQuantity)} (change {String(v.deltaQuantity)}), buying price {money(String(v.buyingPricePaisa))}</p>}</article>)}{!state.items?.length&&<p>No saved changes in this view.</p>}<div className="flex gap-2">{cursor&&<Button variant="outline" onClick={()=>setCursor("")}>First history page</Button>}{state.nextCursor&&<Button variant="outline" onClick={()=>setCursor(state.nextCursor!)}>More History</Button>}</div></>}</div></details>;
}
export function TestProductEditor({id}:{id:string}){
 const [revision,setRevision]=useState(0),[state,setState]=useState<{key:string;product?:AdminProduct;error?:boolean}>({key:""}),[notice,setNotice]=useState(""),key=id+":"+revision;
 useEffect(()=>{const c=new AbortController();const signal=AbortSignal.any([c.signal,AbortSignal.timeout(15000)]);void inventoryRead<AdminProduct>("/api/admin/products/"+id,signal).then(product=>{if(!c.signal.aborted)setState({key,product});},()=>{if(!c.signal.aborted)setState({key,error:true});});return()=>c.abort();},[id,key]);
 if(state.key!==key)return <p role="status">Loading saved product...</p>;if(state.error||!state.product)return <p role="alert">Product unavailable. <Button variant="outline" onClick={()=>setRevision(x=>x+1)}>Retry</Button> <Link href="/admin/products">Back to Products</Link></p>;const p=state.product,props={product:p,onSaved:(v:MutationResult)=>{setNotice(v.product.archivedAtMs===null?"Saved "+v.product.name+".":"Archived "+v.product.name+".");setRevision(x=>x+1);}};
 return <section aria-label="Saved product controls" className="grid gap-5">{notice&&<p role="status" className="rounded border p-3 text-sm">{notice}</p>}<MetadataForm key={key} {...props}/><PriceForm key={key+"buying"} {...props} buying/><PriceForm key={key+"selling"} {...props}/><StockCorrection key={key+"stock"} {...props}/><StatusForm key={key+"status"} {...props}/><History key={key+"history"} id={id}/></section>;
}
