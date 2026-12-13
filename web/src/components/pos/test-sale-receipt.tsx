"use client";
import type {Receipt} from "@/server/sales/service";
import {InvoicePaperHeader,InvoiceItemsTable} from "./invoice-presentation";
import {displayInvoiceNumber} from "./invoice-reference";
import {ReceiptPreview} from "@/components/demo/receipt-preview";
import {decimalMoney,displayMoney} from "@/lib/sales/client";
export function TestSaleReceipt({receipt,onDone,settling,actionError}:{receipt:Receipt;onDone:()=>void;settling?:boolean;actionError?:string}){
 const checkout=settling!==undefined;
 return <ReceiptPreview backLabel={checkout?"Finish this sale":"Close saved invoice"} open onOpenChange={open=>{if(!open&&!checkout)onDone();}}
  title="Saved Invoice" description="Print the invoice or select Done."
  onDone={onDone} stickyActions requireDone={checkout} donePending={settling} printDisabled={settling} developerCredit initialLayout={receipt.branding?.receiptLayout??"ordinary"}
  extraActions={actionError&&<p role="alert" className="basis-full text-sm text-danger">{actionError}</p>}>
  <article className="grid gap-4 bg-white text-black">
   <InvoicePaperHeader shopName={receipt.shopName} address={receipt.branding?.address} phone={receipt.branding?.phone} notice="NOT A TAX INVOICE"/>
   <p className="break-all text-xs">Invoice: {displayInvoiceNumber(receipt.number)}<br/>Date: {receipt.businessDate} / {new Date(Number(receipt.recordedAtMs)).toLocaleTimeString("en-PK",{timeZone:"Asia/Karachi"})}</p>
   {receipt.customerName&&<p>Customer: {receipt.customerName} {receipt.customerPhone}</p>}
   <InvoiceItemsTable caption="Saved invoice items" items={receipt.lines.map(l=>({product:{name:[l.name,l.sizeLabel,l.code].filter(Boolean).join(" / ")},quantity:l.quantity,unitPrice:decimalMoney(l.unitPricePaisa),total:decimalMoney(l.totalPaisa),discountPercent:l.discountPercent,discountAmount:decimalMoney((BigInt(l.unitPricePaisa)*BigInt(l.quantity)-BigInt(l.totalPaisa)).toString())}))}/>
   <dl className="invoice-summary"><div className="invoice-total"><dt>Total</dt><dd data-testid="saved-sale-total">{displayMoney(receipt.totalPaisa)}</dd></div>
    {receipt.payment?<><div><dt>Cash received</dt><dd>{displayMoney(receipt.payment.tenderedPaisa)}</dd></div><div><dt>Change</dt><dd>{displayMoney(receipt.payment.changePaisa)}</dd></div></>:<div><dt>Cash payment</dt><dd>UNRECORDED</dd></div>}
   </dl>
   {receipt.branding?.footer&&<p className="text-center">{receipt.branding.footer}</p>}
  </article>
 </ReceiptPreview>;
}
