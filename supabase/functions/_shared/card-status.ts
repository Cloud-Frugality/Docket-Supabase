// A card's status after it moves to another stage. The database sets it in the same call as the move
// (public.card_status_after_move, migration 20270102000101); this is the same rule, for the log's line and
// the answer, and the app keeps its own copy (BoardRules.StatusAfterMove). No database here, so the tests run
// this file.

/** What a move needs to know of a stage: whether it is the Done one, and whether it is its board's first. */
export interface StageFacts {
  done: boolean;
  first: boolean;
}

/**
 * Reaching the Done stage makes a card completed; leaving it puts a completed card back to in_progress; leaving
 * the board's first stage for a later one makes a not_started card in_progress. blocked is never changed by a
 * move. For a card that moves to another stage; an unknown stage (null) changes nothing.
 */
export function statusAfterMove(status: string, from: StageFacts | null, to: StageFacts | null): string {
  if (!from || !to || status === "blocked") return status;
  if (to.done) return "completed";
  if (status === "completed" && from.done) return "in_progress";
  if (status === "not_started" && from.first && !to.first) return "in_progress";
  return status;
}

/** A board's stages as the database lists them, each with what a move needs to know of it, by id. */
export function stageFacts(columns: readonly { id: string; board_id: string; pos: number; done: boolean }[]): Map<string, StageFacts> {
  const firsts = new Map<string, { id: string; pos: number }>();
  for (const c of columns) {
    const best = firsts.get(c.board_id);
    // The lowest pos, then the lowest id, as the database orders them.
    if (!best || c.pos < best.pos || (c.pos === best.pos && c.id < best.id)) firsts.set(c.board_id, { id: c.id, pos: c.pos });
  }
  return new Map(columns.map((c) => [c.id, { done: c.done, first: firsts.get(c.board_id)?.id === c.id }]));
}

/** What a move did to a card's status, for the end of its line: "; status completed (was in_progress)", or nothing. */
export function statusMovedText(before: string, after: string): string {
  return before === after ? "" : `; status ${after} (was ${before})`;
}
