import type {KalshiOrderReceipt} from "./kalshi-trade-client.ts";

/** Production remains hard-disabled until custody, live ledgers and release approval exist. */
export function demoRuntimeAllowed(env:Partial<Record<"VERCEL_ENV"|"NODE_ENV",string>>=process.env){
 return env.VERCEL_ENV==="preview"||(!env.VERCEL_ENV&&["development","test"].includes(env.NODE_ENV??""));
}

export type DemoBinding={
 subaccount:number;apiKeyIdHash:string;eventTag:string;marketTicker:string;
 marketClosesAt:Date;verifiedAt:Date;collateralUsdMicros:bigint;maxOrderUsdMicros:bigint;
 feeReservePerContractUsdMicros:bigint;
};
type PriorOrder={status:string;demoSubaccount:number|null;demoApiKeyIdHash:string|null;reservedUsdMicros:bigint;
 eventId:string;side:string;orderType:string;venueFilledHundredths:bigint|null};
type Request={event_id:string;trade_size:number;order_type:"buy"|"sell";limit_price:string;side:"yes"|"no"};
export function normalizeLimitPrice(value:string|undefined):string|null{
 return value===undefined?null:value.padEnd(6,"0");
}
export function demoReservation(binding:DemoBinding, fingerprint:string|null, strategyTag:string, request:Request, prior:PriorOrder[], now:Date){
 if(!fingerprint||binding.apiKeyIdHash!==fingerprint||binding.subaccount<=0||
    binding.eventTag!==strategyTag||binding.marketTicker!==request.event_id||
    binding.verifiedAt.getTime()>now.getTime()||now.getTime()-binding.verifiedAt.getTime()>300000||
    binding.marketClosesAt.getTime()<=now.getTime())return {ok:false,reason:"DEMO_BINDING_NOT_READY"} as const;
 if(prior.some(p=>p.status!=="DEMO_ACKNOWLEDGED"||p.demoSubaccount!==binding.subaccount||p.demoApiKeyIdHash!==binding.apiKeyIdHash||p.venueFilledHundredths===null))
  return {ok:false,reason:"DEMO_RECONCILIATION_REQUIRED"} as const;
 const reserved=prior.reduce((sum,p)=>sum+p.reservedUsdMicros,0n);
 const qty=BigInt(request.trade_size);
 const price=BigInt(request.limit_price.slice(2))*100n;
 const feeHold=qty*binding.feeReservePerContractUsdMicros;
 // Demo reservations are USD, not USDC. Proceeds are never recycled here.
 const hold=feeHold+(request.order_type==="buy"?qty*price:0n);
 if(hold<=0n||hold>binding.maxOrderUsdMicros||reserved+hold>binding.collateralUsdMicros)
  return {ok:false,reason:"DEMO_COLLATERAL_LIMIT"} as const;
 if(request.order_type==="sell"){
  const net=prior.filter(p=>p.eventId===request.event_id).reduce((sum,p)=>{
   const bid=(p.orderType==="buy")===(p.side==="yes");
   return sum+(bid?1n:-1n)*(p.venueFilledHundredths??0n);
  },0n);
  if((request.side==="yes"?net:-net)<qty*100n)return {ok:false,reason:"DEMO_INVENTORY_LIMIT"} as const;
 }
 return {ok:true,hold} as const;
}

export function demoReceiptState(receipt:KalshiOrderReceipt,request:Request,feeReservePerContractUsdMicros:bigint){
 const filled=BigInt(receipt.fillCount.replace(".",""));
 const price=receipt.averageOutcomeFillPrice;
 const limit=BigInt(request.limit_price.slice(2));
 const average=price===null?null:BigInt(price.replace(".",""));
 const fee=receipt.averageFeePaid===null?null:BigInt(receipt.averageFeePaid.replace(".",""))*100n;
 const inconsistent=receipt.remainingCount!=="0.00"||
  (filled>0n&&(average===null||fee===null||fee>feeReservePerContractUsdMicros||
   (request.order_type==="buy"?average>limit:average<limit)));
 return {status:inconsistent?"REVIEW":"DEMO_ACKNOWLEDGED",filled,
  // Only a complete zero-fill acknowledgement releases this demo-only hold.
  release:!inconsistent&&filled===0n} as const;
}
