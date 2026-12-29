import {Prisma} from "@prisma/client";
import {randomUUID} from "node:crypto";
import {prisma} from "@/lib/db";
import {authorizeBotV1} from "@/lib/bot-v1-access";
import {canRecordBotTrade,canonicalEventSide,pricedEventTradeInput} from "@/lib/bot-strategy-api-schema";
import {getKalshiTradeClient,kalshiCredentialFingerprint,type KalshiOrderReceipt,type KalshiTradeClient} from "@/lib/kalshi-trade-client";
import {demoRuntimeAllowed,demoReservation,demoReceiptState,normalizeLimitPrice} from "@/lib/kalshi-demo-execution";
export const runtime="nodejs";
export const dynamic="force-dynamic";
type Context={params:Promise<{strategyId:string}>};

function resultBody(intent:{id:string;status:string;venueReceipt:Prisma.JsonValue|null},side:string,duplicate:boolean,blocker?:string){
 return {intent_id:intent.id,status:intent.status,executed:false,duplicate,canonical_side:side,
  ...(blocker?{execution_blocker:blocker}:{}),
  ...(intent.venueReceipt?{environment:"DEMO",demo_order:intent.venueReceipt,
    demo_executed:intent.status==="DEMO_ACKNOWLEDGED"&&
      Number((intent.venueReceipt as {fillCount?:string}).fillCount)>0}:{}),
  ...(intent.status==="REVIEW"||intent.status==="SUBMITTING"?{reconciliation_required:true}:{})};
}

/** Synchronous order path: durable claim, immediate provider submission, durable receipt.
 * Only isolated demo bindings are supported. Production remains hard-disabled;
 * accepted intents do not imply live execution or investor P&L. */
export async function POST(request:Request,{params}:Context){
 const {strategyId}=await params;
 const access=await authorizeBotV1(request,strategyId);
 if(!access.ok)return access.response;
 const idempotency=request.headers.get("idempotency-key");
 if(!idempotency||!/^[A-Za-z0-9_-]{8,100}$/.test(idempotency))
  return Response.json({error:"Idempotency-Key header (8-100 safe characters) required"},{status:400,headers:access.headers});
 let body:unknown;
 try{body=await request.json()}catch{return Response.json({error:"Invalid JSON"},{status:400,headers:access.headers})}
 const parsed=pricedEventTradeInput.safeParse(body);
 if(!parsed.success)return Response.json({error:"Invalid Kalshi event trade payload"},{status:400,headers:access.headers});
 const side=canonicalEventSide(parsed.data.side),limitPrice=normalizeLimitPrice(parsed.data.limit_price);
 const fingerprint=demoRuntimeAllowed()?kalshiCredentialFingerprint():null;
 try{
  const result=await prisma.$transaction(async tx=>{
   await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${access.ownerId} FOR UPDATE`;
   await tx.$queryRaw`SELECT id FROM "strategies" WHERE id = ${strategyId} FOR UPDATE`;
   const bot=await tx.bot.findFirst({where:{ownerId:access.ownerId,strategyId},select:{id:true}});
   const key=await tx.botApiKey.findFirst({where:{id:access.keyId,ownerId:access.ownerId,revokedAt:null,
    owner:{isActive:true,emailVerifiedAt:{not:null},roles:{some:{role:{key:"bot"}}},twoFactor:{isNot:null}}}});
   if(!bot||!key)return "UNAUTHORIZED" as const;
   const s=await tx.strategy.findUnique({where:{id:strategyId},include:{botKalshiDemoBinding:true}});
   if(!s||s.publicKey!==request.headers.get("x-zenvest-strategy-pubkey"))return "UNAUTHORIZED" as const;
   const prev=await tx.botTradeIntent.findUnique({where:{strategyId_idempotencyKey:{strategyId,idempotencyKey:idempotency}}});
   if(prev){
    if(prev.orderType!==parsed.data.order_type||prev.tradeSize!==parsed.data.trade_size||
       prev.eventId!==parsed.data.event_id||prev.side!==side||prev.limitPrice!==limitPrice)return "IDEMPOTENCY_CONFLICT" as const;
    return {intent:prev,duplicate:true,client:null,blocker:undefined,feeReserve:0n};
   }
   if(!s.isActive||!s.isPublic||!canRecordBotTrade(s.status,s.marketType,s.venue,s.eventTag))return "NOT_AVAILABLE" as const;
   let blocker="LIVE_EXECUTION_NOT_ENABLED",client:KalshiTradeClient|null=null,hold=0n;
   const binding=s.botKalshiDemoBinding;
   if(!limitPrice)blocker="LIMIT_PRICE_REQUIRED_FOR_EXECUTION";
   else if(demoRuntimeAllowed()){
    blocker="DEMO_BINDING_NOT_READY";
    if(binding&&s.venueVerifiedAt&&s.custodyVerifiedAt&&s.kalshiWalletAddress&&s.blockRadarAddress&&s.blockRadarAddressId){
     const [funded,capitalPending,activeTrades,prior]=await Promise.all([
      tx.investorPosition.count({where:{strategyId,allocatedUsdcMicros:{not:0n}}}),
      tx.positionAllocation.count({where:{strategyId,status:{notIn:["COMPLETED","FAILED","CANCELLED"]}}}),
      tx.strategyTrade.count({where:{strategyId,OR:[{status:{not:"SETTLED"}},{isPnlCalculated:false}]}}),
      tx.botTradeIntent.findMany({where:{strategyId,clientOrderId:{not:null}},select:{status:true,demoSubaccount:true,demoApiKeyIdHash:true,reservedUsdMicros:true,eventId:true,side:true,orderType:true,venueFilledHundredths:true}})
     ]);
     if(funded||capitalPending||activeTrades)blocker="DEMO_REQUIRES_ISOLATED_STRATEGY";
     else{
      const risk=demoReservation(binding,fingerprint,s.eventTag!,{...parsed.data,side,limit_price:limitPrice},prior,new Date());
      if(!risk.ok)blocker=risk.reason;
      else{
       try{client=getKalshiTradeClient("demo",binding.subaccount);hold=risk.hold;}
       catch{blocker="KALSHI_CREDENTIALS_UNAVAILABLE";}
      }
     }
    }
   }
   const intent=await tx.botTradeIntent.create({data:{
    botId:bot.id,strategyId,keyId:access.keyId,idempotencyKey:idempotency,
    orderType:parsed.data.order_type,tradeSize:parsed.data.trade_size,eventId:parsed.data.event_id,
    side,limitPrice,appliedManagerProfitPct:s.managerProfitPercentage,appliedPlatformStrategyPct:s.platformStrategyPercentage,
    ...(client&&binding?{status:"SUBMITTING",clientOrderId:randomUUID(),demoSubaccount:binding.subaccount,demoApiKeyIdHash:binding.apiKeyIdHash,
     reservedUsdMicros:hold,submissionStartedAt:new Date()}:{})
   }});
   return {intent,duplicate:false,client,blocker:client?undefined:blocker,feeReserve:binding?.feeReservePerContractUsdMicros??0n};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
  if(result==="UNAUTHORIZED")return Response.json({error:"API key revoked or strategy not owned"},{status:401,headers:access.headers});
  if(result==="NOT_AVAILABLE")return Response.json({error:"Strategy cannot accept trade intents in its current state"},{status:409,headers:access.headers});
  if(result==="IDEMPOTENCY_CONFLICT")return Response.json({error:"Idempotency key reused with different trade details"},{status:409,headers:access.headers});
  if(!result.client)return Response.json(resultBody(result.intent,side,result.duplicate,result.blocker),
   {status:result.intent.status==="DEMO_ACKNOWLEDGED"?200:202,headers:access.headers});
  // The serializable DB transaction is committed before external HTTP. A crash
  // leaves SUBMITTING with its original client ID and hold; repeats never submit.
  const intent=result.intent;
  let receipt:KalshiOrderReceipt;
  try{
   receipt=await result.client.createOrder({ticker:intent.eventId,action:parsed.data.order_type,outcome:side,
    count:String(intent.tradeSize),outcomePrice:limitPrice!,clientOrderId:intent.clientOrderId!});
  }catch{
   await prisma.botTradeIntent.updateMany({where:{id:intent.id,status:"SUBMITTING"},data:{status:"REVIEW"}});
   return Response.json(resultBody({...intent,status:"REVIEW"},side,false),{status:202,headers:access.headers});
  }
  const outcome=demoReceiptState(receipt,{...parsed.data,side,limit_price:limitPrice!},result.feeReserve);
  const posted=await prisma.botTradeIntent.updateMany({where:{id:intent.id,status:"SUBMITTING"},data:{
   status:outcome.status,venueOrderId:receipt.orderId,venueFilledHundredths:outcome.filled,
   venueReceipt:{...receipt},submissionCompletedAt:new Date(),...(outcome.release?{reservedUsdMicros:0n}:{})
  }});
  if(posted.count!==1)throw Error("Demo acknowledgement persistence raced");
  return Response.json(resultBody({...intent,status:outcome.status,venueReceipt:{...receipt}},side,false),
   {status:outcome.status==="DEMO_ACKNOWLEDGED"?200:202,headers:access.headers});
 }catch(error){
  if(error instanceof Prisma.PrismaClientKnownRequestError&&["P2034","P2002"].includes(error.code))
   return Response.json({error:"Concurrent intent; inspect or retry with same Idempotency-Key only"},{status:409,headers:access.headers});
  console.error(JSON.stringify({component:"bot-kalshi-trade",errorType:error instanceof Error?error.name:"unknown",code:error instanceof Prisma.PrismaClientKnownRequestError?error.code:undefined}));
  return Response.json({error:"Trade request unavailable; inspect or retry with same Idempotency-Key only"},{status:503,headers:access.headers});
 }
}
