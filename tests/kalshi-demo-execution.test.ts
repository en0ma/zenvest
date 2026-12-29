import test from "node:test";
import assert from "node:assert/strict";
import {demoRuntimeAllowed,demoReservation,demoReceiptState,normalizeLimitPrice,type DemoBinding} from "../src/lib/kalshi-demo-execution.ts";
const now=new Date("2026-12-29T12:00:00Z");
const binding:DemoBinding={subaccount:1,apiKeyIdHash:"hash",eventTag:"series",marketTicker:"market",
 verifiedAt:new Date(now.getTime()-1000),marketClosesAt:new Date(now.getTime()+60000),
 collateralUsdMicros:10_000_000n,maxOrderUsdMicros:5_000_000n,feeReservePerContractUsdMicros:100_000n};
const req={event_id:"market",trade_size:5,order_type:"buy" as const,limit_price:"0.5000",side:"yes" as const};
const prior={status:"DEMO_ACKNOWLEDGED",demoSubaccount:1,demoApiKeyIdHash:"hash",reservedUsdMicros:3_000_000n,
 eventId:"market",orderType:"buy",side:"yes",venueFilledHundredths:250n};
const reserve=(b=binding,fingerprint:string|null="hash",request:Parameters<typeof demoReservation>[3]=req,orders:Parameters<typeof demoReservation>[4]=[])=>demoReservation(b,fingerprint,"series",request,orders,now);
test("only local development/test and preview can submit isolated demo orders",()=>{
 assert.equal(demoRuntimeAllowed({VERCEL_ENV:"preview",NODE_ENV:"production"}),true);
 assert.equal(demoRuntimeAllowed({NODE_ENV:"development"}),true);
 assert.equal(demoRuntimeAllowed({NODE_ENV:"test"}),true);
 for(const env of [{},{NODE_ENV:"production"},{VERCEL_ENV:"production",NODE_ENV:"development"},{VERCEL_ENV:"development",NODE_ENV:"production"}])assert.equal(demoRuntimeAllowed(env),false);
 assert.equal(normalizeLimitPrice("0.5"),"0.5000");
 assert.equal(normalizeLimitPrice(undefined),null);
});
test("only a matching, fresh, unexpired, independently bound demo market can reserve",()=>{
 assert.deepEqual(reserve(),{ok:true,hold:3_000_000n});
 for(const b of [{...binding,subaccount:0},{...binding,eventTag:"other"},{...binding,marketTicker:"other"},
  {...binding,verifiedAt:new Date(now.getTime()+1)},{...binding,verifiedAt:new Date(now.getTime()-300001)},
  {...binding,marketClosesAt:now}])assert.deepEqual(reserve(b),{ok:false,reason:"DEMO_BINDING_NOT_READY"});
 assert.equal(reserve(binding,null).ok,false);
 assert.equal(reserve(binding,"different").ok,false);
});
test("holds bound demo collateral, fee budget and signed inventory; never recycle proceeds",()=>{
 assert.deepEqual(reserve(binding,"hash",req,[prior]),{ok:true,hold:3_000_000n});
 assert.deepEqual(reserve({...binding,collateralUsdMicros:5_000_000n},"hash",req,[prior]),{ok:false,reason:"DEMO_COLLATERAL_LIMIT"});
 assert.equal(reserve({...binding,maxOrderUsdMicros:1n}).ok,false);
 const sell={...req,trade_size:2,order_type:"sell" as const};
 assert.deepEqual(reserve(binding,"hash",sell,[prior]),{ok:true,hold:200_000n});
 assert.equal(reserve(binding,"hash",{...sell,trade_size:3},[prior]).ok,false);
 assert.equal(reserve(binding,"hash",{...sell,side:"no"},[prior]).ok,false);
 for(const order of [{...prior,status:"REVIEW"},{...prior,status:"SUBMITTING"},{...prior,demoSubaccount:2},
  {...prior,demoApiKeyIdHash:"other"},{...prior,venueFilledHundredths:null}])
  assert.deepEqual(reserve(binding,"hash",req,[order]),{ok:false,reason:"DEMO_RECONCILIATION_REQUIRED"});
});
test("receipt is demo only, holds partial fills and refuses incomplete or out-of-limit evidence",()=>{
 const receipt={orderId:"order",clientOrderId:"intent",fillCount:"2.50",remainingCount:"0.00",
  averageYesFillPrice:"0.4500",averageOutcomeFillPrice:"0.4500",averageFeePaid:"0.0100",timestampMs:1};
 const status=(r=receipt,request:Parameters<typeof demoReceiptState>[1]=req)=>demoReceiptState(r,request,100_000n);
 assert.deepEqual(status(),{filled:250n,status:"DEMO_ACKNOWLEDGED",release:false});
 assert.deepEqual(status({...receipt,fillCount:"0.00",averageFeePaid:null,averageOutcomeFillPrice:null} as unknown as typeof receipt),
  {filled:0n,status:"DEMO_ACKNOWLEDGED",release:true});
 for(const r of [{...receipt,remainingCount:"1.00"},{...receipt,averageOutcomeFillPrice:"0.5001"},{...receipt,averageFeePaid:"0.1001"},
  {...receipt,averageFeePaid:null},{...receipt,averageOutcomeFillPrice:null}])
  assert.equal(status(r as unknown as typeof receipt).status,"REVIEW");
 assert.equal(status(receipt,{...req,order_type:"sell"}).status,"REVIEW");
});
