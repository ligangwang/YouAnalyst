import {completeMarketEodRun} from './latest-eod-run';
import { randomUUID } from "node:crypto";
import {withEodWorkScope} from './eod-work-scope';
import type { Firestore } from "firebase-admin/firestore";
import { getAdminFirestore } from "../firebase/admin";
import { digest } from "../fundamentals/pubsub";
import { publishJobMessage } from "../job-pubsub";
import { acquireMaintenanceLease, releaseMaintenanceLease } from "../maintenance-lease";
import type { MaintenanceLog } from "../maintenance-log";
import { marketDate, predictionInstrument } from "./instrument";
import { readRollForwardDates, runDailyEodMaintenance, type DailyEodMaintenanceInput } from "./eod-prices";

type Input = Omit<DailyEodMaintenanceInput, "afterPredictionId" | "dryRun" | "skipHistoryBackfill"> & { market: "US" | "CN_A"; runDate: string };
export type EodRequest = { version: 1; type: "eod.maintenance.requested"; batchId: string; requestedAt: string; input: Input };
export type EodCompanyRunRequest = Omit<EodRequest, "version" | "type"> & {
  version: 2; type: "eod.company-run.requested";
};
type DispatchRequest = EodRequest | EodCompanyRunRequest;
type Ledger = { request: EodRequest; dates?: string[]; nextRunDate?: string | null; dateIndex?: number; cursor?: string | null; completed?: boolean; pages?: number };
const stateRef = (db: Firestore, market: string) => db.collection("eod_runs").doc(`_queue_${market}`);
const dispatchRef = (db: Firestore, input: Input) => db.collection("eod_runs").doc(`_dispatch_${digest(input)}`);
const ledgerRef = (db: Firestore, id: string) => db.collection("eod_runs").doc(`_request_${id}`);
const busy = () => Object.assign(Error("EOD maintenance is already queued or running for this market"), { code: "EOD_ALREADY_RUNNING" });
const invalid = () => Object.assign(Error("Invalid EOD request"), { code: "INVALID_EOD_REQUEST" });

// Full-day closures published by NYSE through 2028. Early closes still have a bar.
const US_MARKET_CLOSURES = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
  "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
  "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
  "2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19",
  "2028-07-04", "2028-09-04", "2028-11-23", "2028-12-25",
]);

// Weekday full-day closures published by the Shanghai and Shenzhen exchanges.
// https://english.sse.com.cn/news/newsrelease/c/c_20261231_10842936.shtml
// https://www.szse.cn/www/English/services/trading/calendar/
const CN_A_MARKET_CLOSURES = new Set([
  "2027-01-01", "2027-02-05", "2027-02-08", "2027-02-09", "2027-02-10",
  "2027-02-11", "2027-02-12", "2027-04-05", "2027-05-03", "2027-05-04",
  "2027-05-05", "2027-06-09", "2027-09-15", "2027-10-01", "2027-10-04",
  "2027-10-05", "2027-10-06", "2027-10-07",
]);

export function isScheduledMarketHoliday(input: Input): boolean {
  if (input.tickers?.length || input.recompute || input.loadPrices === false || input.rollForward || input.trigger) return false;
  // The existing China scheduler sends a daily request without a U.S. batch slot.
  return input.market === "CN_A"
    ? CN_A_MARKET_CLOSURES.has(input.runDate)
    : input.scheduledBatch !== undefined && US_MARKET_CLOSURES.has(input.runDate);
}

export function eodQueueInput(value: DailyEodMaintenanceInput): Input {
  const market = value.market ?? "US", runDate = value.runDate ?? marketDate(market);
  const date = new Date(`${runDate}T00:00:00Z`);
  if (!["US", "CN_A"].includes(market) || !/^\d{4}-\d{2}-\d{2}$/.test(runDate)
    || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== runDate || runDate > marketDate(market)
    || value.dryRun || value.afterPredictionId !== undefined) throw invalid();
  for (const key of ["loadPrices", "markPredictions", "rollForward", "recompute"] as const)
    if (value[key] !== undefined && typeof value[key] !== "boolean") throw invalid();
  for (const key of ["limit", "rollForwardBatchSize"] as const)
    if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || value[key]! < 1)) throw invalid();
  if (value.tickers !== undefined && (!Array.isArray(value.tickers) || value.tickers.length > 500
    || value.tickers.some(ticker => typeof ticker !== "string" || predictionInstrument(ticker)?.market !== market))) throw invalid();
  if (value.trigger !== undefined && value.trigger !== "admin") throw invalid();
  if (value.scheduledBatch !== undefined && (market !== "US" || !["1630", "2000"].includes(value.scheduledBatch) || value.rollForward || value.trigger)) throw invalid();
  if (value.requestedBy !== undefined && (typeof value.requestedBy !== "string" || !value.requestedBy || value.requestedBy.length > 128)) throw invalid();
  return JSON.parse(JSON.stringify({ market, runDate, limit: Math.min(value.limit ?? 50, 50),
    tickers: value.tickers, loadPrices: value.loadPrices, markPredictions: value.markPredictions,
    rollForward: value.rollForward, rollForwardBatchSize: Math.min(value.rollForwardBatchSize ?? 5, 20),
    recompute: value.recompute, trigger: value.trigger, requestedBy: value.requestedBy, scheduledBatch: value.scheduledBatch }));
}
export function parseEodRequest(value: unknown): EodRequest {
  const v = value as Partial<EodRequest> | null;
  if (!v || v.version !== 1 || v.type !== "eod.maintenance.requested" || typeof v.batchId !== "string"
    || !/^[a-zA-Z0-9_-]{1,100}$/.test(v.batchId) || typeof v.requestedAt !== "string" || !Number.isFinite(Date.parse(v.requestedAt))
    || !v.input || !v.input.runDate || !v.input.market) throw invalid();
  return { version: 1, type: v.type, batchId: v.batchId, requestedAt: v.requestedAt, input: eodQueueInput(v.input) };
}

export function parseEodDispatchRequest(value: unknown): DispatchRequest {
  const request = value as Partial<EodCompanyRunRequest> | null;
  if (request?.type !== "eod.company-run.requested") return parseEodRequest(value);
  if (request.version !== 2) throw invalid();
  const legacy = parseEodRequest({ ...request, version: 1, type: "eod.maintenance.requested" });
  return { ...legacy, version: 2, type: "eod.company-run.requested" };
}

export async function queueEodMaintenance(value: DailyEodMaintenanceInput = {}, db?: Firestore,
  publish: (request: DispatchRequest) => Promise<unknown> = request => publishJobMessage(process.env.EOD_REQUEST_TOPIC || "eod-maintenance-requests", request), now = Date.now()) {
  const input = eodQueueInput(value);
  if (isScheduledMarketHoliday(input)) {
    return { queued: false as const, skipped: "MARKET_CLOSED" as const, market: input.market, runDate: input.runDate };
  }
  const firestore = db ?? getAdminFirestore();
  // Scheduler retries after an ambiguous HTTP response reuse the same daily request.
  const batchId = input.trigger === "admin" ? randomUUID() : digest(input);
  // Schedule directly on the current protocol. A redelivered legacy upgrade
  // can otherwise publish a second continuation for the same active run.
  const requestedAt = new Date(now).toISOString();
  const proposed = parseEodDispatchRequest(input.scheduledBatch
    ? { version: 2, type: "eod.company-run.requested", batchId, requestedAt, input }
    : { version: 1, type: "eod.maintenance.requested", batchId, requestedAt, input });
  const state = dispatchRef(firestore, input);
  const request = await firestore.runTransaction(async tx => {
    const data = (await tx.get(state)).data();
    const existing = (await tx.get(ledgerRef(firestore, batchId))).data() as { request: DispatchRequest; completed?: boolean } | undefined;
    // Freeze the EOD cutoff atomically with acceptance, not when a delayed worker starts.
    const cutoff = firestore.collection("eod_runs").doc(`${input.market}_${input.runDate}`);
    const priorCutoff = (await tx.get(cutoff)).data();
    let request = existing?.request ?? proposed;
    if (data?.activeRequest) {
      const active = parseEodDispatchRequest(data.activeRequest);
      if (digest(active.input) !== digest(input)) throw busy();
      request = existing?.request.batchId === active.batchId ? existing.request : active;
    } else if (!existing) tx.create(ledgerRef(firestore, batchId), { request });
    if (!existing?.completed) tx.set(state, { activeRequest: request }, { merge: true });
    if (!priorCutoff?.status) tx.set(cutoff, { market: input.market, runDate: input.runDate,
      status: "QUEUED", queuedAt: request.requestedAt }, { merge: true });
    return request;
  });
  await publish(request);
  return { queued: true as const, runId: request.batchId, market: input.market, runDate: input.runDate };
}

export async function processEodMaintenance(value: unknown, db: Firestore, log: MaintenanceLog,
  dependencies: { run?: typeof runDailyEodMaintenance; dates?: typeof readRollForwardDates; deadline?: number } = {}) {
  return withEodWorkScope(() => processEodDelivery(value, db, log, dependencies));
}

async function processEodDelivery(value: unknown, db: Firestore, log: MaintenanceLog,
  dependencies: { run?: typeof runDailyEodMaintenance; dates?: typeof readRollForwardDates; deadline?: number }) {
  const request = parseEodRequest(value), state = stateRef(db, request.input.market), ref = ledgerRef(db, request.batchId);
  if (!await acquireMaintenanceLease(state, log.runId)) throw busy();
  try {
    let ledger = (await ref.get()).data() as Ledger | undefined;
    if (!ledger || digest(ledger.request) !== digest(request)) throw Error("Unknown or conflicting EOD request");
    if (ledger.completed) return { duplicate: true, batchId: request.batchId };
    if (!ledger.dates) {
      const count = request.input.rollForwardBatchSize!;
      const available = request.input.rollForward
        ? await (dependencies.dates ?? readRollForwardDates)(db, request.input.runDate, count + 1) : [request.input.runDate];
      ledger = { ...ledger, dates: available.slice(0, count), nextRunDate: available[count] ?? null, dateIndex: 0, cursor: null, pages: 0 };
      await ref.set(ledger);
    }
    const deadline = dependencies.deadline ?? Date.now() + 7 * 60_000;
    while (ledger.dateIndex! < ledger.dates!.length) {
      if (Date.now() > deadline - 60_000) throw Error("EOD needs another delivery to finish remaining pages");
      const result = await (dependencies.run ?? runDailyEodMaintenance)({ ...request.input,
        ...(request.input.rollForward ? {skipHistoryBackfill:true} : {}),
        runDate: ledger.dates![ledger.dateIndex!], rollForward: false, afterPredictionId: ledger.cursor ?? undefined });
      if (result.priceLoad.failed || result.fx?.failed || result.marking.missingPrice || result.corporateActions?.failures.length || result.corporateActions?.deferred) {
        log.emit("WARNING", "page_incomplete", { batchId: request.batchId, market: request.input.market,
          runDate: result.runDate, priceLoad: { failed: result.priceLoad.failed, failures: result.priceLoad.failures },
          fx: result.fx ?? null, marking: result.marking, corporateActions:result.corporateActions??null });
        throw Error("EOD has incomplete prices, scores or corporate actions; retry this page before advancing");
      }
      if (result.hasMoreCandidatePredictions && (!result.nextPredictionId || result.nextPredictionId === ledger.cursor)) throw Error("EOD cursor did not advance");
      const next: Ledger = { ...ledger, dateIndex: ledger.dateIndex! + (result.hasMoreCandidatePredictions ? 0 : 1),
        cursor: result.hasMoreCandidatePredictions ? result.nextPredictionId! : null, pages: ledger.pages! + 1 };
      await db.runTransaction(async tx => {
        const lease = (await tx.get(state)).data();
        const saved = (await tx.get(ref)).data() as Ledger;
        if (lease?.leaseOwner !== log.runId || Number(lease.leaseExpiresAtMs) <= Date.now() || saved.pages !== ledger!.pages) throw Error("EOD checkpoint lease/progress changed");
        if(!result.hasMoreCandidatePredictions&&!request.input.tickers?.length&&request.input.loadPrices!==false&&!request.input.recompute&&result.latestTradingDate===result.runDate)
          await completeMarketEodRun(db,request.input.market,result.runDate,'COMPLETED',null,true,tx);
        tx.set(ref, next);
      });
      ledger = next;
      log.emit("INFO", "page_completed", { batchId: request.batchId, market: request.input.market, runDate: result.runDate,
        pages: ledger.pages, hasMoreCandidatePredictions: result.hasMoreCandidatePredictions });
    }
    await db.runTransaction(async tx => {
      const lease = (await tx.get(state)).data();
      const dispatch = dispatchRef(db, request.input);
      const active = (await tx.get(dispatch)).data()?.activeRequest;
      if (lease?.leaseOwner !== log.runId || Number(lease.leaseExpiresAtMs) <= Date.now() || active?.batchId !== request.batchId) throw Error("EOD completion requires retry");
      tx.update(ref, { completed: true, completedAt: new Date().toISOString() });
      tx.set(dispatch, { activeRequest: null }, { merge: true });
    });
    return { batchId: request.batchId, market: request.input.market, pages: ledger.pages, dates: ledger.dates, nextRunDate: ledger.nextRunDate };
  } finally { await releaseMaintenanceLease(state, log.runId); }
}
