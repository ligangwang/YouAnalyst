import {eodWorkOnce} from '../../src/lib/predictions/eod-work-scope';
import { test } from "node:test";
import assert from "node:assert/strict";
import { targetDateFromRunStatus } from "../../src/lib/predictions/service";
import { pubsubFirestore } from "../helpers/pubsub-firestore";
import { eodQueueInput, isScheduledMarketHoliday, queueEodMaintenance, processEodMaintenance, type EodRequest, type EodCompanyRunRequest } from "../../src/lib/predictions/eod-pubsub";
import { processEodCompanyMessage } from "../../src/lib/predictions/eod-company-queue";
import type { DailyEodMaintenanceInput, DailyEodMaintenanceResult } from "../../src/lib/predictions/eod-prices";

test("A-share holiday skips scheduler admission before reading or publishing", async () => {
  const fixture = pubsubFirestore();
  const input = { market: "CN_A" as const, runDate: "2027-01-01", limit: 500 };
  const actual = await queueEodMaintenance(input, fixture.db, async () => assert.fail("Holiday work must not publish"));
  assert.deepEqual(actual, { queued: false, skipped: "MARKET_CLOSED", market: "CN_A", runDate: input.runDate });
  assert.deepEqual(fixture.reads, []);
  assert.deepEqual(fixture.writes, []);
  assert.equal(isScheduledMarketHoliday({ ...input, trigger: "admin" }), false);
  assert.equal(isScheduledMarketHoliday({ ...input, rollForward: true }), false);
  assert.equal(isScheduledMarketHoliday({ ...input, runDate: "2027-01-04" }), false);
  assert.equal(isScheduledMarketHoliday({ ...input, runDate: "2027-02-12" }), true);
});
const input = { market: "US" as const, runDate: "2026-01-02" };
const result = (more = false, cursor = "b") => ({ runDate: input.runDate, hasMoreCandidatePredictions: more, nextPredictionId: cursor,
  priceLoad: { failed: 0 }, marking: { missingPrice: 0 }, dailySnapshots: { skippedUsers: 0 } }) as DailyEodMaintenanceResult;
async function fixture() {
  const f = pubsubFirestore();
  let message!: EodRequest;
  await queueEodMaintenance(input, f.db, async value => { assert.equal(value.version, 1); message = value; });
  return { ...f, message, ref: `eod_runs/_request_${message.batchId}` };
}
test("publication failures preserve the original request and confirmed retries reuse it", async () => {
  const f = pubsubFirestore();
  const sent: EodRequest[] = [];
  await assert.rejects(queueEodMaintenance(input, f.db, async r => { assert.equal(r.version, 1); sent.push(r); throw Error("ambiguous publish"); }));
  await queueEodMaintenance(input, f.db, async r => { assert.equal(r.version, 1); sent.push(r); });
  assert.deepEqual(sent[0], sent[1]);
  await queueEodMaintenance({ ...input, runDate: "2026-01-03" }, f.db, async () => {});
});

test("scheduled U.S. full-day closures skip Firestore and publication", async () => {
  const f = pubsubFirestore();
  const closed = { ...input, runDate: "2026-07-03" };
  for (const scheduledBatch of ["1630", "2000"] as const) {
    const outcome = await queueEodMaintenance({ ...closed, scheduledBatch }, f.db, async () => {
      assert.fail("Holiday request must not publish");
    });
    assert.deepEqual(outcome, { queued: false, skipped: "MARKET_CLOSED", ...closed });
  }
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.writes, []);
  assert.equal(isScheduledMarketHoliday({ ...eodQueueInput(closed), scheduledBatch: "2000", runDate: "2026-11-27" }), false);
  for (const request of [
    { ...closed, trigger: "admin" as const },
    { ...closed, market: "CN_A" as const },
    { ...closed, scheduledBatch: "1630" as const, tickers: ["AMD"] },
  ]) {
    assert.equal((await queueEodMaintenance(request, f.db, async () => {})).queued, true);
  }
});

test("US scheduled deliveries publish directly with distinct identities and reuse the saved protocol on retries", async () => {
  const f = pubsubFirestore();
  const messages: EodCompanyRunRequest[] = [];
  for (const scheduledBatch of ["1630", "2000"] as const) {
    const enqueue = async () => queueEodMaintenance({ ...input, scheduledBatch }, f.db, async message => {
      assert.equal(message.version, 2);
      messages.push(message);
    });
    await enqueue();
    const message = messages.at(-1)!;
    const ref = `eod_runs/_request_${message.batchId}`;
    assert.deepEqual(f.rows.get(ref)?.request, message);
    assert.equal(message.input.scheduledBatch, scheduledBatch);
    assert.equal(message.input.loadPrices, undefined);
    assert.equal(message.input.markPredictions, undefined);
    await enqueue();
    assert.deepEqual(messages.pop(), message);
    f.rows.get(ref)!.completed = true;
    await queueEodMaintenance({ ...input, scheduledBatch }, f.db, async r => {
      assert.deepEqual(r, message);
      const outcome = await processEodCompanyMessage(r, f.db, f.log, async () => assert.fail("Completed batch should not publish"));
      assert.ok("duplicate" in outcome && outcome.duplicate);
    });
  }
  assert.notEqual(messages[0].batchId, messages[1].batchId);
  for (const extra of [{scheduledBatch: "1200"}, {scheduledBatch: "1630", market: "CN_A"}, {scheduledBatch: "1630", rollForward: true}])
    assert.throws(() => eodQueueInput({...input, ...extra} as DailyEodMaintenanceInput), /Invalid/);
});
test("a scheduled retry resumes a saved v1 request or its already-upgraded ledger", async () => {
  const f = pubsubFirestore(), scheduled = { ...input, scheduledBatch: "1630" as const };
  let current!: EodCompanyRunRequest;
  await queueEodMaintenance(scheduled, f.db, async request => {
    assert.equal(request.version, 2);
    current = request;
  });
  const ledger = `eod_runs/_request_${current.batchId}`;
  const dispatch = [...f.rows.keys()].find(key => key.startsWith("eod_runs/_dispatch_"))!;
  const legacy: EodRequest = { ...current, type: "eod.maintenance.requested", version: 1 };
  f.rows.get(ledger)!.request = legacy;
  f.rows.get(dispatch)!.activeRequest = legacy;
  await queueEodMaintenance(scheduled, f.db, async request => assert.deepEqual(request, legacy));
  f.rows.get(ledger)!.request = current;
  await queueEodMaintenance(scheduled, f.db, async request => assert.deepEqual(request, current));
  assert.deepEqual(f.rows.get(dispatch)!.activeRequest, current);
});
test("worker checkpoints every page, deduplicates completed delivery, and does not reset completed scheduler requests", async () => {
  const f = await fixture(), calls: DailyEodMaintenanceInput[] = [];
  const run = async (i: DailyEodMaintenanceInput = {}) => { assert.equal(i.skipHistoryBackfill,undefined);calls.push(i); return result(calls.length === 1); };
  await processEodMaintenance(f.message, f.db, f.log, { run });
  assert.deepEqual(calls.map(c => c.afterPredictionId), [undefined, "b"]);
  assert.equal(f.rows.get(f.ref)?.completed, true);
  assert.ok([...f.rows.entries()].filter(([key]) => key.startsWith("eod_runs/_dispatch_")).every(([, value]) => value.activeRequest === null));
  assert.equal((await processEodMaintenance(f.message, f.db, f.log, { run })).duplicate, true);
  await queueEodMaintenance(input, f.db, async () => {});
  assert.ok([...f.rows.entries()].filter(([key]) => key.startsWith("eod_runs/_dispatch_")).every(([, value]) => value.activeRequest === null));
  assert.equal(calls.length, 2);
});
test("failure retries the unfinished page without repeating checkpointed pages", async () => {
  const f = await fixture(); let calls = 0;
  await assert.rejects(processEodMaintenance(f.message, f.db, f.log, { run: async () => {
    calls++; if (calls === 2) throw Error("provider timeout"); return result(true);
  } }), /provider timeout/);
  assert.equal(f.rows.get(f.ref)?.cursor, "b");
  await processEodMaintenance(f.message, f.db, f.log, { run: async i => { assert.equal(i?.afterPredictionId, "b"); return result(); } });
  assert.equal(f.rows.get(f.ref)?.completed, true);
});
test("partial provider/score results do not advance progress or acknowledge completion", async () => {
  for (const partial of [ { ...result(), priceLoad: { failed: 1 } }, { ...result(), fx: { failed: 1 } }, { ...result(), marking: { missingPrice: 1 } } ]) {
    const f = await fixture();
    await assert.rejects(processEodMaintenance(f.message, f.db, f.log, { run: async () => partial as DailyEodMaintenanceResult }), /incomplete/);
    assert.equal(f.rows.get(f.ref)?.pages, 0);
    assert.notEqual(f.rows.get(f.ref)?.completed, true);
  }
});

test('partial corporate actions retain the EOD page for retry after normal price processing',async()=>{
  for(const actions of [{requested:1,backfilled:0,updated:0,skipped:0,deferred:0,events:0,failures:[{ticker:'NVDA',reason:'Unavailable'}]},
    {requested:1,backfilled:0,updated:0,skipped:0,deferred:1,events:0,failures:[]}]){
    const f=await fixture();
    await assert.rejects(processEodMaintenance(f.message,f.db,f.log,{run:async()=>({...result(),corporateActions:actions})}),/incomplete/);
    assert.equal(f.rows.get(f.ref)?.pages,0);assert.notEqual(f.rows.get(f.ref)?.completed,true);
    await processEodMaintenance(f.message,f.db,f.log,{run:async()=>result()});
    assert.equal(f.rows.get(f.ref)?.completed,true);
  }
});
test("failed checkpoint replays a page; expired delivery budgets and active leases do not execute", async () => {
  const f = await fixture();
  f.reject((path, data) => path === f.ref && data.pages === 1);
  await assert.rejects(processEodMaintenance(f.message, f.db, f.log, { run: async () => result() }), /transaction failed/);
  assert.equal(f.rows.get(f.ref)?.pages, 0);
  f.reject(() => false);
  const run = async () => { throw Error("must not run"); };
  await assert.rejects(processEodMaintenance(f.message, f.db, f.log, { run, deadline: 0 }), /another delivery/);
  f.rows.set("eod_runs/_queue_US", { ...f.rows.get("eod_runs/_queue_US"), leaseExpiresAtMs: Date.now() + 100000, leaseOwner: "another" });
  await assert.rejects(processEodMaintenance(f.message, f.db, f.log, { run }), /already queued/);
});
test("roll-forward snapshots ordered dates once and restarts the cursor per date", async () => {
  const f = pubsubFirestore(); let message!: EodRequest;
  await queueEodMaintenance({ ...input, rollForward: true, rollForwardBatchSize: 2 }, f.db, async r => { assert.equal(r.version, 1); message = r; });
  const dates: string[] = [];
  const output = await processEodMaintenance(message, f.db, f.log, { dates: async () => ["2026-01-02", "2026-01-05", "2026-01-06"],
    run: async i => { dates.push(i!.runDate!); assert.equal(i?.rollForward, false);assert.equal(i?.skipHistoryBackfill,true); assert.equal(i?.afterPredictionId, undefined); return result(); } });
  assert.deepEqual(dates, ["2026-01-02", "2026-01-05"]);
  assert.equal(output.nextRunDate, "2026-01-06");
});
test("untrusted payloads cannot inject a cursor, a preview, a mismatched ticker, or invalid date", async () => {
  assert.equal('skipHistoryBackfill' in eodQueueInput({...input,skipHistoryBackfill:true}),false);
  for (const extra of [{ runDate: "2026-02-30" }, { afterPredictionId: "skip" }, { dryRun: true }, { tickers: ["XSHG:600000"] }, { limit: -1 }])
    assert.throws(() => eodQueueInput({ ...input, ...extra }), /Invalid/);
  const f = await fixture();
  await assert.rejects(processEodMaintenance({ ...f.message, input: { ...f.message.input, recompute: true } }, f.db, f.log), /conflicting/);
});

test("queue acceptance freezes the cutoff even before delivery and does not overwrite a completed run", async () => {
  const f = await fixture();
  assert.equal(f.rows.get("eod_runs/US_2026-01-02")?.status, "QUEUED");
  assert.equal(targetDateFromRunStatus("2026-01-02", f.rows.get("eod_runs/US_2026-01-02")?.status), "2026-01-03");
  assert.equal(targetDateFromRunStatus("2026-01-02", undefined), "2026-01-02");
  f.rows.set("eod_runs/US_2026-01-02", { status: "COMPLETED", priceLoad: { loaded: 4 } });
  await queueEodMaintenance(input, f.db, async () => {});
  assert.deepEqual(f.rows.get("eod_runs/US_2026-01-02"), { status: "COMPLETED", priceLoad: { loaded: 4 } });
});


test("worker reuses setup between pages but retries re-read after partial failure",async()=>{
 const f=await fixture();let pages=0,reads=0,fail=true;
 const run=async()=>{
  await eodWorkOnce('setup',async()=>++reads);
  pages++;
  if(pages===2&&fail)throw Error('retry page');
  return result(pages===1);
 };
 await assert.rejects(processEodMaintenance(f.message,f.db,f.log,{run}),/retry page/);
 assert.equal(reads,1);
 fail=false;
 await processEodMaintenance(f.message,f.db,f.log,{run});
 assert.equal(reads,2);
});

test('legacy latest-date publication failure retries the final checkpoint atomically',async()=>{
 const f=await fixture();let fail=true;
 f.reject(path=>path==='eod_runs/_latest_US'&&fail);
 const run=async()=>({...result(),latestTradingDate:input.runDate});
 await assert.rejects(processEodMaintenance(f.message,f.db,f.log,{run}),/transaction failed/);
 assert.equal(f.rows.get('eod_runs/_latest_US'),undefined);
 assert.equal(f.rows.get(f.ref)?.dateIndex,0);
 fail=false;await processEodMaintenance(f.message,f.db,f.log,{run});
 assert.equal(f.rows.get('eod_runs/_latest_US')?.runDate,input.runDate);
 assert.equal(f.rows.get(f.ref)?.completed,true);
});
