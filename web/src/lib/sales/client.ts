"use client";
import type {Receipt,SaleLineInput} from "@/server/sales/service";
import {readMarker,claimMarker,armMarker,confirmMarker,acknowledgeMarker,sameMarker,type RecoveryMarker} from "./recovery-store";
export type CatalogProduct={id:string;code:string;name:string;sizeLabel:string|null;unit:string;sellingPricePaisa:string};
function salesRequest(path:string,body?:unknown,context?:string,signal?:AbortSignal){
 const timeout=AbortSignal.timeout(15000);
 return fetch(path,{method:body===undefined?"GET":"POST",credentials:"same-origin",cache:"no-store",redirect:"error",headers:{...(body===undefined?{}:{"Content-Type":"application/json"}),...(context?{"X-Sales-Context":context}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:signal?AbortSignal.any([signal,timeout]):timeout});
}
export async function salesFetch(path:string,body?:unknown,context?:string,signal?:AbortSignal){
 const response=await salesRequest(path,body,context,signal);
 if(!response.ok)throw Error("Sale unconfirmed or unavailable.");return response.json();
}
export const displayMoney=(paisa:string)=>"Rs. "+(BigInt(paisa)/BigInt(100)).toString().replace(/\B(?=(\d{3})+(?!\d))/g,",");
export const decimalMoney=(paisa:string)=>{const n=BigInt(paisa);return (n/BigInt(100)).toString()+"."+(n%BigInt(100)).toString().padStart(2,"0");};
export function quote(price:string,q:string,d:string){
 if(!/^[1-9][0-9]{0,11}$/.test(price)||!/^[1-9][0-9]{0,11}$/.test(q)||!/^(?:[0-9]|[1-9][0-9]|100)$/.test(d))return null;
 const numerator=BigInt(price)*(BigInt(100)-BigInt(d)),rounded=numerator/BigInt(100)+(numerator%BigInt(100)>=BigInt(50)?BigInt(1):BigInt(0));
 const total=rounded*BigInt(q)*BigInt(100);return total>BigInt(0)&&total<=BigInt("9223372036854775807")?total.toString():null;
}
export async function terminal(marker:RecoveryMarker){
 const data=await salesFetch("/api/pos/sale-operations/"+marker.key,undefined,marker.context);
 if(data.context!==marker.context||data.requestKey!==marker.key||!["COMMITTED","CANCELLED"].includes(data.state))throw Error("Operation remains UNKNOWN.");
 if(data.state==="COMMITTED"&&(!data.receipt||typeof data.receipt.id!=="string"))throw Error();
 return data as {state:"COMMITTED";receipt:Receipt}|{state:"CANCELLED"};
}
export async function restoreSale(marker:RecoveryMarker){
 const data=await terminal(marker),confirmed=marker.state==="CONFIRMED"?marker:await confirmMarker(marker);
 return {marker:confirmed,outcome:data};
}
async function commitSale(marker:RecoveryMarker,command:unknown){
 const response=await salesRequest("/api/pos/sales",command);
 if(!response.ok||response.headers.get("X-Sales-Request-Key")!==marker.key||response.headers.get("X-Sales-Context")!==marker.context)throw Error("Sale save unconfirmed.");
 const receipt=await response.json() as Receipt;
 if(!receipt||typeof receipt.id!=="string"||typeof receipt.number!=="string"||typeof receipt.totalPaisa!=="string"||!Array.isArray(receipt.lines))throw Error("Invoice unavailable.");
 const confirmed=await confirmMarker(marker);
 return {marker:confirmed,outcome:{state:"COMMITTED" as const,receipt}};
}
export async function submitSale(lines:SaleLineInput[],cashPaisa:string|null,customerName:string,customerPhone:string){
 const context=(await salesFetch("/api/pos/sales/context")).context;if(typeof context!=="string"||!/^[0-9a-f]{64}$/.test(context))throw Error();
 const marker=await claimMarker({v:1,context,key:crypto.randomUUID(),kind:"SALE",state:"PENDING"});
 return commitSale(marker,{requestKey:marker.key,context,lines,cashPaisa,customerName,customerPhone});
}
export async function acknowledgeSale(expected:RecoveryMarker,invoiceId?:string){
 const current=await readMarker();if(!sameMarker(current,expected)||expected.state!=="CONFIRMED")throw Error();
 const fresh=await terminal(expected);if(fresh.state==="COMMITTED"&&fresh.receipt.id!==invoiceId)throw Error();
 await acknowledgeMarker(expected);
}

export async function prepareCashSale(lines:SaleLineInput[],cashPaisa:string,customerName:string,customerPhone:string){
 const context=(await salesFetch("/api/pos/sales/context")).context;const marker=await claimMarker({v:1,context,key:crypto.randomUUID(),kind:"SALE",state:"PENDING"});const command={requestKey:marker.key,context,lines,cashPaisa,customerName,customerPhone};
 const response=await fetch("/api/counter-cash/admissions",{method:"POST",credentials:"same-origin",cache:"no-store",redirect:"error",headers:{"Content-Type":"application/json"},body:JSON.stringify({kind:"SALE",key:marker.key,input:command}),signal:AbortSignal.timeout(60000)});if(!response.ok)throw Error("Physical cash admission unavailable. Retain the original key; do not collect cash.");const admission=await response.json();if(admission.key!==marker.key||admission.admitted!==true)throw Error();const armed=await armMarker(marker);return {marker:armed,command};
}
export async function submitCashSale(expected:RecoveryMarker,command:{requestKey:string;context:string;lines:SaleLineInput[];cashPaisa:string;customerName:string;customerPhone:string},cashDate:string,actualTenderPaisa:string){
 const current=await readMarker();if(expected.state!=="ATTEMPTED"||!sameMarker(current,expected)||command.requestKey!==expected.key||command.context!==expected.context)throw Error("Original sale changed.");
 return commitSale(expected,{...command,cashDate,cashPaisa:actualTenderPaisa});
}
