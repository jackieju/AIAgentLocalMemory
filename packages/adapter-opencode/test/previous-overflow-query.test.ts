import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import {
  PREVIOUS_OVERFLOW_SQL,
  normalizeOutcomeRow,
  classifyPreviousOverflow,
  type RawOutcomeRow,
  type PreviousOverflow,
} from "../src/overflow-classifier";

// Exercises the SHIPPED query (PREVIOUS_OVERFLOW_SQL) against an in-memory SQLite mirror of
// opencode.message, so the observable-outcome filter and placeholder-skip are verified on the
// exact SQL the adapter runs — not a copy. The schema matches opencode.db's `message` table.
let db: Database;
const SID = "ses_test";
let seq = 0;

function insert(data: Record<string, unknown>, sid = SID): string {
  const id = `msg_${seq.toString().padStart(4, "0")}`;
  db.query(
    "INSERT INTO opencode.message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)",
  ).run(id, sid, seq, seq, JSON.stringify(data));
  seq++;
  return id;
}

function runQuery(sid = SID): PreviousOverflow {
  const row = db.query(PREVIOUS_OVERFLOW_SQL).get(sid) as RawOutcomeRow | undefined;
  return classifyPreviousOverflow(normalizeOutcomeRow(row));
}

beforeEach(() => {
  seq = 0;
  db = new Database(":memory:");
  db.exec("ATTACH DATABASE ':memory:' AS opencode");
  db.exec(
    "CREATE TABLE opencode.message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)",
  );
});

afterEach(() => db.close());

describe("PREVIOUS_OVERFLOW_SQL — observable-outcome selection", () => {
  test("prior APIError overflow + newer in-flight placeholder → overflow (placeholder skipped)", () => {
    const overflowId = insert({
      role: "assistant",
      error: { name: "APIError", data: { message: '{"message":"Input is too long."}' } },
    });
    // The running turn's placeholder: assistant row, no error, no completion → must be skipped.
    insert({ role: "assistant" });
    const out = runQuery();
    expect(out?.overflowed).toBe(true);
    if (out?.overflowed) expect(out.observedOnTurnId).toBe(overflowId);
  });

  test("clean completion is the latest observable outcome → reset", () => {
    insert({
      role: "assistant",
      error: { name: "APIError", data: { message: '{"message":"Input is too long."}' } },
    });
    insert({ role: "assistant", finish: "tool-calls", time: { completed: 1796168488847 } });
    insert({ role: "assistant" }); // newer in-flight placeholder, skipped
    expect(runQuery()).toEqual({ overflowed: false });
  });

  test("unrelated completed error is the latest observable outcome → undefined (not skipped backward)", () => {
    insert({
      role: "assistant",
      error: { name: "ContextOverflowError", data: { responseBody: "prompt is too long: 6409026 tokens > 1000000 maximum" } },
    });
    // A newer, unrelated error. The query must NOT step back to the older overflow.
    insert({
      role: "assistant",
      error: { name: "APIError", data: { message: "Bad Gateway: Network error" } },
      time: { completed: 1796168500000 },
    });
    expect(runQuery()).toBeUndefined();
  });

  test("no compaction gate: overflow is reported with no __neuralCompactionAuto global set", () => {
    expect(Reflect.has(globalThis, "__neuralCompactionAuto")).toBe(false);
    insert({
      role: "assistant",
      error: { name: "APIError", data: { responseBody: "prompt is too long: 250123 tokens > 200000 maximum" } },
    });
    const out = runQuery();
    expect(out?.overflowed).toBe(true);
    if (out?.overflowed) {
      expect(out.tokensUsed).toBe(250123);
      expect(out.tokensLimit).toBe(200000);
    }
  });

  test("only an in-flight placeholder exists (no observable outcome) → undefined", () => {
    insert({ role: "assistant" });
    expect(runQuery()).toBeUndefined();
  });

  test("session isolation: another session's overflow is not observed", () => {
    insert({ role: "assistant", error: { name: "APIError", data: { message: "Input is too long." } } }, "ses_other");
    insert({ role: "assistant", finish: "stop", time: { completed: 1796168488847 } }, SID);
    expect(runQuery(SID)).toEqual({ overflowed: false });
  });
});
