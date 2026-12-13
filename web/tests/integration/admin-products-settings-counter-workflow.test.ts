import {createHash,randomUUID,X509Certificate} from "node:crypto";
import {chromium,type Browser,type BrowserContext,type Page} from "playwright";
import {afterAll,beforeAll,expect,it} from "vitest";
import {ready,seed,passwords} from "../helpers/admin-products-settings-ready";
import {login,material,wire} from "../helpers/inventory-http-fixture";
import {startLocalRuntime,type LocalRuntime,type LocalRuntimeConfiguration} from "../../src/server/hosting/runtime";
import type {AdminProduct} from "../../src/server/inventory/contracts";
import type {Role} from "../../src/server/auth/types";

let runtime:LocalRuntime,config:LocalRuntimeConfiguration,browser:Browser,cookies:Record<Role,string[]>,inventoryContext:string;
const poll=(check:()=>unknown|Promise<unknown>)=>expect.poll(check,{timeout:20000});
const call=(url:string,role:Role="ADMIN",body?:unknown,headers:Record<string,string>={})=>wire(config,url,role,cookies[role],body,{headers});
const authHeaders=()=>({"x-inventory-context":inventoryContext});

beforeAll(async()=>{
 await seed();
 const fixture=await ready();config=fixture.runtime;await fixture.g.close();
 runtime=await startLocalRuntime(config);
 cookies={ADMIN:await login(config),SALESPERSON:await login(config,"SALESPERSON")};
 inventoryContext=JSON.parse((await call("/api/admin/inventory/recovery-context")).body).context;
 const leaf=new X509Certificate(material.certificate);
 const pin=createHash("sha256").update(leaf.publicKey.export({type:"spki",format:"der"})).digest("base64");
 browser=await chromium.launch({headless:true,args:["--ignore-certificate-errors-spki-list="+pin]});
},120000);
afterAll(async()=>{await browser?.close();await runtime?.close();});

async function pageFor(context:BrowserContext,role:Role,pathname:string){
 const origin=config.authorization.origins[role];
 await context.addCookies(cookies[role].map(cookie=>{
  const pair=cookie.split(";",1)[0],index=pair.indexOf("=");
  return {url:origin,name:pair.slice(0,index),value:pair.slice(index+1),httpOnly:true,secure:true,sameSite:"Strict"};
 }));
 const page=await context.newPage();
 expect((await page.goto(origin+pathname))?.status()).toBe(200);
 return page;
}
async function createProduct(name:string):Promise<AdminProduct>{
 const response=await call("/api/admin/products","ADMIN",{
  requestKey:randomUUID(),name,unit:"PACK",buyingPricePaisa:"10000",sellingPricePaisa:"20000",
  sellingActive:true,openingQuantity:"5",lowStockThreshold:"2",
 },authHeaders());
 expect(response.status).toBe(200);
 return JSON.parse(response.body).product;
}

it("edits from Products, fences a stale edit and archives with stock retained",async()=>{
 const product=await createProduct("Counter product to edit"),context=await browser.newContext();
 try{
  const page=await pageFor(context,"ADMIN","/admin/products");
  const search=page.getByRole("searchbox",{name:"Find product by name or code"});
  await search.fill(product.name);
  const card=page.getByRole("article",{name:product.name,exact:true});
  await card.getByText("5 PACK available",{exact:true}).waitFor();
  await card.getByRole("link",{name:"Edit "+product.name}).click();
  await page.locator("#product-edit-name").fill("  Counter edited product  ");
  await page.locator("#product-edit-threshold").fill("");
  await page.locator("#product-edit-reason").fill(" Correct the supplier label ");
  await page.getByRole("button",{name:"Save Product Details",exact:true}).click();
  await page.getByRole("status").filter({hasText:"Saved Counter edited product."}).waitFor();
  await poll(()=>page.locator("#product-edit-threshold").inputValue()).toBe("0");
  await poll(()=>page.getByRole("button",{name:"Save Product Details",exact:true}).isEnabled()).toBe(true);

  const requestKey=randomUUID(),stale=await call("/api/admin/products/"+product.id+"/edit","ADMIN",{
   requestKey,productId:product.id,expectedProductVersion:product.productVersion,name:"Stale edit",reason:"A previous version",
  },authHeaders());
  expect(stale.status).toBe(409);
  expect(JSON.parse(stale.body)).toMatchObject({outcome:"CANCELLED",requestKey});
  const recovery=await call("/api/admin/inventory/operations/"+requestKey+"/recovery","ADMIN",undefined,
   {...authHeaders(),"x-inventory-operation":"EDIT"});
  expect(JSON.parse(recovery.body)).toEqual({outcome:"CANCELLED"});

  await page.goto(config.authorization.origins.ADMIN+"/admin/products");
  await search.fill("Counter edited product");
  await page.getByRole("button",{name:"Delete Counter edited product",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Delete Item from Products?"});
  await dialog.getByLabel("Reason for Removal").fill("Discontinue item");
  await dialog.getByRole("button",{name:"Archive Item",exact:true}).click();
  await page.getByRole("status").filter({hasText:"Archived Counter edited product."}).waitFor();
  await poll(()=>page.getByRole("article",{name:"Counter edited product",exact:true}).count()).toBe(0);
  await page.getByLabel("Product Status").selectOption("ARCHIVED");
  await page.getByRole("article",{name:"Counter edited product",exact:true}).getByText("5 PACK available",{exact:true}).waitFor();
  expect(JSON.parse((await call("/api/pos/products?query=Counter%20edited","SALESPERSON")).body).items).toEqual([]);
 }finally{await context.close();}
});

async function addItem(page:Page,name:string,quantity:string,index:number){
 const search=page.getByRole("combobox",{name:"Find Product"});
 await search.fill(name);
 await page.getByRole("option").filter({hasText:name}).waitFor();
 await search.press("Enter");
 const input=page.getByLabel(name+" quantity, item "+index,{exact:true});
 await poll(()=>input.evaluate(node=>node===document.activeElement)).toBe(true);
 await input.fill(quantity);
 await input.press("Enter");
 await poll(()=>search.evaluate(node=>node===document.activeElement)).toBe(true);
}

it("checks out by keyboard, opens the saved receipt immediately, and refunds one item from a name search",async()=>{
 const product=await createProduct("Counter pack alpha");
 await createProduct("Counter pack beta");
 const [staff,admin]=await Promise.all([browser.newContext(),browser.newContext()]);
 try{
  const sale=await pageFor(staff,"SALESPERSON","/pos");
  await addItem(sale,"Counter pack alpha","2",1);
  await addItem(sale,"Counter pack beta","1",2);
  expect(await sale.getByTestId("sale-total").textContent()).toBe("Rs. 600");
  const catalog=await call("/api/pos/products?query=Counter%20pack","SALESPERSON");
  expect(catalog.body).not.toMatch(/quantity|buyingPrice|profit|stock/i);
  await sale.getByRole("button",{name:"Create Invoice",exact:true}).click();
  await sale.getByLabel("Cash Received (PKR)",{exact:true}).fill("1000");
  const saved=sale.waitForResponse(response=>new URL(response.url()).pathname==="/api/pos/sales"&&response.request().method()==="POST");
  await sale.route("**/api/pos/sale-operations/**",route=>route.abort());
  await sale.getByRole("button",{name:"Cash Received · Save Invoice",exact:true}).click();
  const response=await saved;
  expect(response.status()).toBe(200);
  const invoice=await response.json();
  expect(invoice.payment).toMatchObject({receivedPaisa:"60000",tenderedPaisa:"100000",changePaisa:"40000"});
  const receipt=sale.getByRole("dialog",{name:"Saved Invoice"});
  await receipt.getByRole("button",{name:"Print",exact:true}).waitFor();
  expect(await receipt.getByTestId("saved-sale-total").textContent()).toBe("Rs. 600");
  await sale.emulateMedia({media:"print"});
  expect((await sale.pdf({format:"A4"})).subarray(0,4).toString()).toBe("%PDF");
  await sale.emulateMedia({media:"screen"});
  await sale.unroute("**/api/pos/sale-operations/**");
  await receipt.getByRole("button",{name:"Done",exact:true}).click();
  await poll(()=>sale.getByRole("combobox",{name:"Find Product"}).isEnabled()).toBe(true);

  await sale.goto(config.authorization.origins.SALESPERSON+"/pos/returns");
  await sale.getByLabel("Find original invoice or product").fill("Counter pack alpha");
  await sale.getByRole("button",{name:"Search",exact:true}).click();
  await sale.getByRole("button",{name:/Return this item .*Counter pack alpha/}).click();
  await sale.getByText("Total refund: Rs. 200",{exact:true}).waitFor();
  await sale.getByRole("button",{name:"Request Admin approval",exact:true}).click();
  await sale.getByRole("status").filter({hasText:"Waiting for Admin approval"}).waitFor();
  const approval=await pageFor(admin,"ADMIN","/admin/returns");
  await approval.locator("#return-authority-password").fill(passwords.ADMIN);
  await approval.getByRole("button",{name:"Approve refund",exact:true}).click();
  await approval.getByRole("status").filter({hasText:"Refund approved."}).waitFor();
  if(!await sale.getByRole("button",{name:"Start cash refund",exact:true}).isVisible()){
   await sale.getByRole("button",{name:"Check refund status",exact:true}).click();
  }
  await sale.getByRole("button",{name:"Start cash refund",exact:true}).click();
  await sale.getByRole("button",{name:"Cash Refunded · Save",exact:true}).click();
  expect(await sale.getByLabel("Saved refund",{exact:true}).textContent()).toContain("Refunded Rs. 200");
  expect(JSON.parse((await call("/api/admin/products/"+product.id)).body).quantity).toBe("3");
  const returnList=await call("/api/returns/invoices?query="+encodeURIComponent(invoice.number),"SALESPERSON");
  expect(JSON.parse(returnList.body).items[0].lines.find((line:{name:string})=>line.name==="Counter pack alpha").remainingQuantity).toBe("1");
  await sale.getByRole("button",{name:"Done",exact:true}).click();
  await sale.getByRole("button",{name:"Search",exact:true}).waitFor();
 }finally{await Promise.all([staff.close(),admin.close()]);}
});

it("recovers the same paid invoice after the browser loses the commit response",async()=>{
 const product=await createProduct("Counter recovery pack"),context=await browser.newContext();
 try{
  const sale=await pageFor(context,"SALESPERSON","/pos");
  await addItem(sale,product.name,"1",1);
  await sale.getByRole("button",{name:"Create Invoice",exact:true}).click();
  let originalKey="",savedId="",postCount=0;
  await sale.route("**/api/pos/sale-operations/**",route=>route.abort());
  await sale.route("**/api/pos/sales",async route=>{
   if(route.request().method()!=="POST"){await route.continue();return;}
   postCount++;
   const payload=route.request().postDataJSON();
   const reply=await call("/api/pos/sales","SALESPERSON",payload);
   originalKey=payload.requestKey;
   if(reply.status===200)savedId=JSON.parse(reply.body).id;
   await route.abort();
  });
  await sale.getByRole("button",{name:"Cash Received · Save Invoice",exact:true}).click();
  await sale.getByRole("alert").filter({hasText:"original sale still needs verification"}).waitFor();
  expect(savedId).toMatch(/^[0-9a-f-]{36}$/);
  expect(originalKey).toMatch(/^[0-9a-f-]{36}$/);
  expect(await sale.getByRole("button",{name:"Create Invoice",exact:true}).isDisabled()).toBe(true);
  await sale.unroute("**/api/pos/sale-operations/**");
  await sale.getByRole("button",{name:"Check original sale",exact:true}).click();
  await sale.getByRole("dialog",{name:"Saved Invoice"}).getByText("Invoice: "+savedId,{exact:false}).waitFor();
  await sale.getByRole("button",{name:"Done",exact:true}).click();
  await poll(()=>sale.getByRole("combobox",{name:"Find Product"}).isEnabled()).toBe(true);
  expect(postCount).toBe(1);
  expect(JSON.parse((await call("/api/admin/products/"+product.id)).body).quantity).toBe("4");
 }finally{await context.close();}
});
