import {digest} from '../../src/lib/fundamentals/pubsub';
import {memoryControl} from '../helpers/worker-control';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {pubsubFirestore} from '../helpers/pubsub-firestore';
import {queueEodMaintenance,processEodMaintenance} from '../../src/lib/predictions/eod-pubsub';
import {parseEodMessage,processEodCompanyMessage,type EodMessage} from '../../src/lib/predictions/eod-company-queue';
import type {DailyEodMaintenanceResult,EodCompanyExecution,EodPrice} from '../../src/lib/predictions/eod-prices';
import {companyWorkRequest,type CompanyWorkRequest} from '../../src/lib/company-work-queue';
import {queueMarketCapRefresh,processMarketCapMessage,parseMarketCapMessage,type MarketCapMessage} from '../../src/lib/fundamentals/market-cap-queue';

test('holiday bulk retries retire only their own expired state and keep previous prices', async () => {
  const f=pubsubFirestore();
  const message={version:2 as const,type:'eod.company-run.requested' as const,batchId:'holiday-batch',
    requestedAt:'2026-07-03T21:30:00Z',input:{market:'US' as const,runDate:'2026-07-03',scheduledBatch:'1630' as const,
      limit:50,rollForwardBatchSize:5}};
  const parent='eod_runs/_request_holiday-batch', pipeline='eod_runs/_company_pipeline';
  const previous={runDate:'2026-07-02',status:'COMPLETED'};
  const dispatch='eod_runs/_dispatch_'+digest(message.input);
  f.rows.set(parent,{request:message,batchVersion:2,companyIds:['US:AMD'],dispatchCursor:1,
    leaseExpiresAtMs:Date.now()+60000});
  f.rows.set(pipeline,{activeRequest:message});
  f.rows.set(dispatch,{activeRequest:message});
  f.rows.set('eod_runs/_latest_US',previous);
  const deliver=()=>processEodCompanyMessage(message,f.db,f.log,async()=>assert.fail('Holiday retry must not publish'));
  await assert.rejects(deliver(),/still active/);
  assert.deepEqual(f.writes,[]);
  f.rows.get(parent)!.leaseExpiresAtMs=0;
  await deliver();
  assert.equal(f.rows.get(parent)?.status,'SKIPPED');
  assert.deepEqual(f.rows.get(parent)?.companyIds,['US:AMD']);
  assert.equal(f.rows.get(parent)?.dispatchCursor,1);
  assert.equal(f.rows.get(dispatch)?.activeRequest,null);
  assert.equal(f.rows.get(pipeline)?.activeRequest,null);
  f.rows.set(pipeline,{activeRequest:{batchId:'another-run'},leaseExpiresAtMs:Date.now()+60000});
  assert.deepEqual(f.rows.get('eod_runs/_latest_US'),previous);
  const writes=f.writes.length;
  assert.deepEqual(await deliver(),{batchId:'holiday-batch',skipped:'MARKET_CLOSED'});
  assert.equal(f.writes.length,writes);
  assert.equal((f.rows.get(pipeline)?.activeRequest as {batchId:string}).batchId,'another-run');
});

test('A-share holiday retry honors its market lease and retires the existing batch', async () => {
  const fixture = pubsubFirestore();
  const message = {
    version: 2 as const,
    type: 'eod.company-run.requested' as const,
    batchId: 'china-holiday',
    requestedAt: '2027-01-01T13:00:00Z',
    input: {market: 'CN_A' as const, runDate: '2027-01-01', limit: 50, rollForwardBatchSize: 5},
  };
  const parent = 'eod_runs/_request_china-holiday';
  fixture.rows.set(parent, {request: message, batchVersion: 2, dispatchCursor: 0});
  fixture.rows.set('eod_runs/_queue_CN_A', {leaseExpiresAtMs: Date.now() + 60_000});
  const deliver = () => processEodCompanyMessage(message, fixture.db, fixture.log, async () => assert.fail('Holiday work must not publish'));
  await assert.rejects(deliver(), /still active/);
  assert.deepEqual(fixture.writes, []);
  fixture.rows.get('eod_runs/_queue_CN_A')!.leaseExpiresAtMs = 0;
  fixture.rows.set('eod_runs/_queue_US', {leaseExpiresAtMs: Date.now() + 60_000});
  assert.deepEqual(await deliver(), {batchId: message.batchId, skipped: 'MARKET_CLOSED'});
  assert.equal(fixture.rows.get(parent)?.status, 'SKIPPED');
});

test('historical replay orders dates and finishes each company barrier before advancing',async()=>{
  const f=pubsubFirestore();
  Object.assign(f.db,{getAll:(...refs:FirebaseFirestore.DocumentReference[])=>Promise.all(refs.map(ref=>ref.get()))});
  const messages:EodMessage[]=[],publish=async(message:EodMessage)=>{messages.push(message);};
  await queueEodMaintenance({market:'US',runDate:'2026-01-02',rollForward:true},f.db,publish);
  const original=messages.shift()!;
  await processEodCompanyMessage(original,f.db,f.log,publish);
  Object.assign(f.rows.get(`eod_runs/_request_${original.batchId}`)!,{dates:['2026-01-02','2026-01-05'],dateIndex:0});
  const work:string[]=[],scores:string[]=[];
  const deps={plan:async(input:{skipHistoryBackfill?:boolean})=>{assert.equal(input.skipHistoryBackfill,true);return ['US:AMD','US:MSFT'];},prepare:async()=>({}),
    run:async(input:{runDate?:string;tickers?:string[];skipHistoryBackfill?:boolean}={})=>{
      assert.equal(input.skipHistoryBackfill,true);assert.equal(input.tickers?.length,1);
      work.push(`${input.runDate}:${input.tickers![0]}`);
      return {priceLoad:{failed:0},marking:{missingPrice:0},hasMoreCandidatePredictions:false} as DailyEodMaintenanceResult;
    },finalize:async(input:{runDate?:string})=>{assert.equal(work.filter(item=>item.startsWith(input.runDate!)).length,2);scores.push(input.runDate!);return null;}};
  for(let i=0;messages.length;i++){
    assert.ok(i<60);const message=messages.shift()!;
    try{await processEodCompanyMessage(message,f.db,f.log,publish,deps);}
    catch(error){assert.match(String(error),/waiting for company receipts/);messages.push(message);}
  }
  assert.deepEqual(scores,['2026-01-02','2026-01-05']);
  assert.deepEqual(work,['2026-01-02:AMD','2026-01-02:MSFT','2026-01-05:AMD','2026-01-05:MSFT']);
  assert.equal(f.rows.get(`eod_runs/_request_${original.batchId}`)?.completed,true);
});

test('daily EOD routes one company and its prepared price per task, then finalizes portfolios behind receipts',async()=>{
  const f=pubsubFirestore();
  Object.assign(f.db,{getAll:(...refs:FirebaseFirestore.DocumentReference[])=>Promise.all(refs.map(ref=>ref.get()))});
  const published:EodMessage[]=[];const publish=async(message:EodMessage)=>{published.push(message);};
  await queueEodMaintenance({market:'CN_A',runDate:'2026-01-02'},f.db,publish);
  const original=published[0];assert.equal(original.type,'eod.maintenance.requested');
  let root:EodMessage=original;
  const executions:EodCompanyExecution[]=[],scopes:string[][]=[];
  let scores=0,fail=true;
  const deps={
    plan:async()=>['XSHG:600000','XSHE:000001'],
    prepare:async()=>({'XSHG:600000':{price:{ticker:'XSHG:600000'} as EodPrice},'XSHE:000001':{}}),
    run:async(input:{tickers?:string[]}={},execution?:EodCompanyExecution)=>{
      assert.ok(execution,'company stage defers portfolio scores');executions.push(execution);scopes.push(input.tickers!);
      return {priceLoad:{failed:fail&&input.tickers?.[0]==='XSHE:000001'?1:0},marking:{missingPrice:0},hasMoreCandidatePredictions:false} as DailyEodMaintenanceResult;
    },
    finalize:async()=>{scores++;return null;},
  };
  const deliver=(message:EodMessage)=>processEodCompanyMessage(message,f.db,f.log,publish,deps);
  await deliver(original);
  root=published.at(-1)!;
  assert.equal(root.type,'eod.company-run.requested');
  await assert.rejects(processEodMaintenance(original as Parameters<typeof processEodMaintenance>[0],f.db,f.log),/Unknown or conflicting EOD request/);
  await deliver(root);
  const tasks=published.filter((message):message is CompanyWorkRequest=>message.type==='company.work.requested').sort((a,b)=>a.companyId==='XSHG:600000'?-1:b.companyId==='XSHG:600000'?1:0);
  assert.equal(tasks.length,2);
  await deliver(tasks[0]);await assert.rejects(deliver(tasks[1]),/incomplete/);
  await assert.rejects(deliver(root),/waiting for company receipts/);assert.equal(scores,0);
  assert.notEqual(f.rows.get('eod_runs/CN_A_2026-01-02')?.status,'COMPLETED');
  assert.equal(f.rows.get('eod_runs/_latest_CN_A'),undefined);
  fail=false;await deliver(tasks[1]);await deliver(root);
  assert.equal(scores,1);
  assert.equal(f.rows.get('eod_runs/CN_A_2026-01-02')?.status,'COMPLETED');
  assert.equal(f.rows.get('eod_runs/_latest_CN_A')?.runDate,'2026-01-02');
  assert.ok([...f.rows].filter(([path])=>path.startsWith('eod_runs/_dispatch_')).every(([,data])=>data.activeRequest===null));
  assert.deepEqual(scopes,[['XSHG:600000'],['XSHE:000001'],['XSHE:000001']]);
  assert.equal(executions[0].price?.ticker,'XSHG:600000');
  assert.equal(executions[1].price,undefined,'missing bulk row is repaired inside only its company task');
  assert.throws(()=>parseEodMessage(companyWorkRequest('us-market-cap',{batchId:'a',requestedAt:'2026-01-01'},'US:AMD')),/Invalid/);
});

test('US market caps queue individual companies, reuse publication identities and exclude active SEC refreshes',async()=>{
  const f=pubsubFirestore();
  Object.assign(f.db,{getAll:(...refs:FirebaseFirestore.DocumentReference[])=>Promise.all(refs.map(ref=>ref.get()))});
  const published:MarketCapMessage[]=[],symbols:string[][]=[];
  const publish=async(message:MarketCapMessage)=>{published.push(message);};
  const one=await queueMarketCapRefresh(f.db,'execution-1',['AMD','MSFT'],'unused',publish);
  const two=await queueMarketCapRefresh(f.db,'execution-1',['MSFT','AMD'],'unused',publish);
  assert.equal(one.batchId,two.batchId);
  const root=published[0];
  const refresh=async(_db:unknown,_log:unknown,tickers:string[])=>{symbols.push(tickers);return {processed:1,failed:0};};
  const deliver=(message:MarketCapMessage)=>processMarketCapMessage(message,f.db,f.log,publish,refresh,memoryControl(f.rows,"sec-control"));
  await deliver(root);
  const tasks=published.filter((message):message is CompanyWorkRequest=>message.type==='company.work.requested');
  f.rows.set('sec-control',{leaseOwner:'sec',leaseExpiresAtMs:Date.now()+60_000});
  await assert.rejects(deliver(tasks[0]),/Fundamentals refresh is active/);
  assert.deepEqual(symbols,[]);
  f.rows.delete('sec-control');
  await deliver(tasks[0]);await deliver(tasks[0]);await deliver(tasks[1]);await deliver(root);
  assert.deepEqual(symbols,[['AMD'],['MSFT']]);
  assert.equal(f.rows.get(`company_fundamentals/_marketcap_${one.batchId}`)?.completed,true);
  assert.throws(()=>parseMarketCapMessage({...root,type:'unknown'}),/Invalid/);
});

test('an interrupted protocol upgrade republishes the same new request without running legacy company work',async()=>{
  const f=pubsubFirestore(),messages:EodMessage[]=[];
  await queueEodMaintenance({market:'US',runDate:'2026-01-02'},f.db,async message=>{messages.push(message);});
  const original=messages[0];
  f.rows.set('eod_runs/_queue_US',{leaseOwner:'old-revision',leaseExpiresAtMs:Date.now()+60_000});
  await assert.rejects(processEodCompanyMessage(original,f.db,f.log,async()=>{}),/Legacy EOD delivery is still active/);
  assert.equal((f.rows.get(`eod_runs/_request_${original.batchId}`)?.request as {version:number}).version,1);
  f.rows.delete('eod_runs/_queue_US');
  await assert.rejects(processEodCompanyMessage(original,f.db,f.log,async()=>{throw Error('publish failed');}),/publish failed/);
  const saved=f.rows.get(`eod_runs/_request_${original.batchId}`)?.request;
  assert.equal((saved as {version:number}).version,2);
  await processEodCompanyMessage(original,f.db,f.log,async message=>{messages.push(message);});
  assert.deepEqual(messages.at(-1),saved);
  assert.equal(f.rows.get(`eod_runs/_request_${original.batchId}`)?.companyIds,undefined);
});

test('enabled batching routes 100-company messages and retries failed companies only once',async()=>{
  const f=pubsubFirestore(),messages:EodMessage[]=[],attempts=new Map<string,number>();
  const publish=async(message:EodMessage)=>{messages.push(message);};
  await queueEodMaintenance({market:'US',runDate:'2026-01-02'},f.db,publish);
  let finalized=0;
  const deps={batching:true,pause:async()=>{},
    plan:async()=>Array.from({length:101},(_,i)=>'US:T'+i),
    prepare:async()=>({}),
    run:async(input:{tickers?:string[]}={})=>{
      const ticker=input.tickers![0],n=(attempts.get(ticker)??0)+1;attempts.set(ticker,n);
      return {priceLoad:{failed:ticker==='T0'&&n===1?1:0},marking:{missingPrice:0},hasMoreCandidatePredictions:false} as DailyEodMaintenanceResult;
    },
    finalize:async()=>{finalized++;return null;},
  };
  const batches:Extract<EodMessage,{type:'eod.company-batch.requested'}>[]=[];
  for(let i=0;messages.length;i++){
    assert.ok(i<30);const message=messages.shift()!;
    assert.notEqual(message.type,'company.work.requested');
    if(message.type==='eod.company-batch.requested')batches.push(message);
    await processEodCompanyMessage(message,f.db,f.log,publish,deps);
  }
  assert.deepEqual(batches.map(b=>[b.pass,b.companyIds.length]),[[0,100],[0,1],[1,1]]);
  assert.equal(attempts.get('T0'),2);assert.equal(finalized,1);
  assert.equal(f.rows.get('eod_runs/US_2026-01-02')?.status,'COMPLETED');
});
