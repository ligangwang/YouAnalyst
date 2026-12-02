import assert from "node:assert/strict";
import { test } from "node:test";
import { writeUserDailyScoreSnapshots } from "../../src/lib/predictions/eod-prices";

test("daily scores reuse the as-of query for today's marks", async () => {
  const tradingDate = "2026-12-02";
  const makeMark = (predictionId: string, date: string, scoreChange: number) => {
    const data: Record<string, unknown> = {
      predictionId, date, score: 20, scoreChange, markReturnValue: 0.1, status: "OPEN",
    };
    return { data: () => data, get: (field: string) => data[field] };
  };
  const history = [
    makeMark("old-only", "2026-12-01", 100),
    makeMark("updated", "2026-12-01", 80),
    makeMark("updated", tradingDate, 3),
    makeMark("new", tradingDate, -2),
  ];
  const markQueries: unknown[][] = [];
  const db = {
    collection(name: string) {
      const filters: unknown[][] = [];
      const query = {
        doc: (id: string) => ({ id, get: async () => ({ exists: name === "users", get: () => undefined }) }),
        where(...filter: unknown[]) { filters.push(filter); return query; },
        orderBy: () => query,
        limit: () => query,
        async get() {
          if (name === "prediction_daily_marks") {
            markQueries.push(...filters);
            return { docs: history };
          }
          return { empty: true, docs: [] };
        },
      };
      return query;
    },
  } as unknown as FirebaseFirestore.Firestore;
  const scores: FirebaseFirestore.DocumentData[] = [];
  const result = await writeUserDailyScoreSnapshots(db, ["u1"], tradingDate, `${tradingDate}T22:00:00Z`, undefined,
    (_id, score) => scores.push(score));

  assert.deepEqual(markQueries, [["userId", "==", "u1"], ["date", "<=", tradingDate]]);
  assert.deepEqual(result, { userScores: 1, skippedUsers: 0 });
  assert.equal(scores[0].totalPredictions, 3);
  assert.equal(scores[0].dailyMarkedPredictions, 2);
  assert.equal(scores[0].bestPredictionId, "updated");
  assert.equal(scores[0].worstPredictionId, "new");
});
