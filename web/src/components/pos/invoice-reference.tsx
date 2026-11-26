// Display only. Stored invoice numbers keep their internal "TEST-" prefix (schema CHECK); people see the
// number without it. Search matches any part of the stored number, so typing what is shown still finds it.
export function displayInvoiceNumber(value:string) { return value.replace(/^TEST-/i,""); }
export function shortInvoiceReference(value:string) { return /^TEST-[0-9a-f-]{36}$/i.test(value)?value.slice(5,13).toUpperCase()+"..."+value.slice(-4).toUpperCase():displayInvoiceNumber(value); }
export function InvoiceReference({value}:{value:string}) {
 const compact=shortInvoiceReference(value),full=displayInvoiceNumber(value);
 return <details className="text-sm"><summary className="cursor-pointer whitespace-nowrap font-medium" title={full}>{compact}</summary><span className="mt-1 block break-all text-xs text-muted-foreground">Full invoice reference: {full}</span></details>;
}
