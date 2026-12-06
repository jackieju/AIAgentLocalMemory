// Classifies OpenCode's latest observable assistant outcome into core's host-agnostic
// getPreviousOverflow contract. Overflows mostly surface as ename="APIError" ("Input is too
// long" / "prompt is too long: N tokens > M"), not the rarer "ContextOverflowError"; matching
// only the latter mis-reported overflows as success and false-reset the 413 breaker.

// Latest OBSERVABLE assistant outcome: newest assistant row that carried an error OR recorded a
// completion timestamp. Skips the in-flight placeholder OpenCode writes for the running turn (no
// error, no completion) without stepping back across a real prior error. Shared verbatim with the
// in-memory regression tests so the query under test cannot drift from the one that ships.
export const PREVIOUS_OVERFLOW_SQL =
  `SELECT id,
          json_extract(data, '$.error.name') AS ename,
          CASE WHEN json_extract(data, '$.error') IS NULL THEN 0 ELSE 1 END AS hasError,
          json_extract(data, '$.finish') AS finish,
          json_extract(data, '$.time.completed') AS completed,
          substr(json_extract(data, '$.error.message'), 1, 16384) AS errorMessage,
          substr(json_extract(data, '$.error.data.message'), 1, 16384) AS errorDataMessage,
          substr(json_extract(data, '$.error.data.responseBody'), 1, 16384) AS responseBody
   FROM opencode.message
   WHERE session_id = ?
     AND json_extract(data, '$.role') = 'assistant'
     AND (json_extract(data, '$.error') IS NOT NULL OR json_extract(data, '$.time.completed') IS NOT NULL)
   ORDER BY time_created DESC, id DESC
   LIMIT 1`;

// Raw row shape returned by PREVIOUS_OVERFLOW_SQL (hasError is SQLite's 0/1 integer).
export interface RawOutcomeRow {
  id: string;
  ename: string | null;
  hasError: number;
  finish: string | null;
  completed: number | null;
  errorMessage: string | null;
  errorDataMessage: string | null;
  responseBody: string | null;
}

export function normalizeOutcomeRow(row: RawOutcomeRow | undefined | null): AssistantOutcomeRow | undefined {
  if (!row) return undefined;
  return { ...row, hasError: row.hasError === 1 };
}

// Neutral projection of the latest assistant message. Each field names its exact json_extract
// source so core stays host-agnostic.
export interface AssistantOutcomeRow {
  id: string;                      // message id → observedOnTurnId (core dedups one overflow across passes)
  ename: string | null;            // $.error.name
  hasError: boolean;               // $.error IS NOT NULL (covers errors with no `name`)
  finish: string | null;           // $.finish — terminal reason, null while in-flight
  completed: number | null;        // $.time.completed — null while in-flight
  errorMessage: string | null;     // $.error.message
  errorDataMessage: string | null; // $.error.data.message (hai proxy nests provider text here)
  responseBody: string | null;     // $.error.data.responseBody (raw upstream body; carries token figures)
}

/** Mirrors the core contract return type exactly (context-compressor.ts getPreviousOverflow). */
export type PreviousOverflow =
  | { overflowed: true; tokensUsed?: number; tokensLimit?: number; observedOnTurnId?: string }
  | { overflowed: false }
  | undefined;

// Provider/proxy-agnostic overflow signatures (substring match, case-insensitive). Derived from
// the real error corpus: Anthropic ("prompt is too long", "Input is too long."), OpenAI-style
// ("context_length_exceeded", "maximum context length"), and generic HTTP-413 phrasings. Bare
// "413" is intentionally NOT matched — it collides with arbitrary digits in unrelated bodies;
// the explicit HTTP-413 phrasings below cover the real cases without that false-positive risk.
const OVERFLOW_SIGNATURE =
  /input is too long|prompt is too long|context[ _-]?length[ _-]?exceeded|maximum context length|context window (?:exceeded|is too)|too many (?:input )?tokens|request (?:entity )?too large|payload too large|reduce the length of|exceeds? the (?:maximum )?context/i;

/**
 * Classify the previous assistant turn into the core breaker's three-state contract.
 *
 * Precedence is deliberate and evidence-driven:
 *   1. explicit overflow  → { overflowed: true }  (authoritative; a persisted overflow is a fact)
 *   2. any other error    → undefined             (host cannot vouch for success → never a reset)
 *   3. in-flight          → undefined             (no terminal finish/completed yet → cannot tell)
 *   4. clean completion   → { overflowed: false } (the ONLY reset signal, per the contract)
 */
export function classifyPreviousOverflow(row: AssistantOutcomeRow | undefined | null): PreviousOverflow {
  if (!row) return undefined;

  const hasError = row.hasError || row.ename != null;

  // (1) Explicit overflow — matched by OpenCode's normalized name OR by any provider/proxy
  // overflow signature anywhere in the error text. Authoritative regardless of compaction mode.
  const haystack = [row.ename, row.errorMessage, row.errorDataMessage, row.responseBody]
    .map((text) => (text ?? "").slice(0, 16384)).join("\n");
  if (row.ename === "ContextOverflowError" || (hasError && OVERFLOW_SIGNATURE.test(haystack))) {
    // Token figures (when present, e.g. "6409026 tokens > 1000000 maximum") let core shrink to a
    // provably-fitting budget; absent (e.g. bare "Input is too long.") core uses geometric shrink.
    let tokensUsed: number | undefined;
    let tokensLimit: number | undefined;
    // Bounded, paired figures avoid quadratic backtracking on malformed upstream bodies
    // and never mistake "maximum context length is N tokens" for tokens actually used.
    const figures = haystack.match(/(?<![\d,])(\d[\d,]{3,15})\s{0,64}tokens\s{0,64}>\s{0,64}(\d[\d,]{3,15})(?![\d,])/i);
    if (figures) {
      tokensUsed = parseInt(figures[1].replace(/,/g, ""), 10);
      tokensLimit = parseInt(figures[2].replace(/,/g, ""), 10);
    }
    return { overflowed: true, tokensUsed, tokensLimit, observedOnTurnId: row.id };
  }

  // (2) A DIFFERENT error (network, aborted, spending cap, invalid model, encrypted content,
  // UnknownError, …). The host CANNOT vouch the turn succeeded → undefined (NOT a reset).
  if (hasError) return undefined;

  // (3) In-flight / not yet finished: no error, but no terminal finish + completion timestamp.
  if (row.finish == null || row.finish === "" || row.completed == null) return undefined;

  // (4) Authoritative success: no error, terminal finish, completion timestamp present.
  return { overflowed: false };
}
