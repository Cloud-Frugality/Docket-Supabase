import { internalError, jsonResponse } from "../_shared/http.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { selectForIds } from "../_shared/paging.ts";
import { MAX_CARD_NEWS, parseSince, parseToday } from "../_shared/boards.ts";
import { BOARD_COLUMNS, withLevels, type BoardContext, type Row } from "./context.ts";

// What is new for the caller on their boards, for the app to raise as Windows notifications.

const rows = (value: unknown): Row[] => (Array.isArray(value) ? value as Row[] : []);

/**
 * GET ?action=card_news&since=<nowUtc of the last read>&today=<YYYY-MM-DD, the caller's day>: across every
 * board the caller can see now, whatever its team. `items` is what happened since `since`, newest first, at
 * most 50: they were put on a card (assigned), a comment mentions them (mentioned) or a checklist item was
 * given to them (check_assigned), never by themselves. byDisplayName is null where who did it was not kept.
 * `due` is the cards they are on that are due up to the day after `today` and not in a Done column, soonest
 * first, at most 50. Archived cards and boards are left out. Without a `since`, or with one that is not a
 * time, items is empty; `nowUtc` is the database's time, to send as the next `since`. Without a `today` the
 * server's own day (UTC) is used. Read from the caller's own rows, so it is light, and it is not logged.
 */
export async function readCardNews(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient, callerId } = ctx;
  const since = parseSince(params.get("since"));
  const today = parseToday(params.get("today"), new Date().toISOString().slice(0, 10));
  try {
    const { data, error } = await serviceClient.rpc("board_card_news", { p_user: callerId, p_since: since, p_today: today });
    if (error) throw error;
    const news = (data ?? {}) as Row;
    const found = { items: rows(news.items), due: rows(news.due) };
    // The database gives what is theirs; whether they still see each board is settled here, as every read's is.
    const boardIds = [...new Set([...found.items, ...found.due].map((r) => String(r.board_id)))];
    const boards = await selectForIds(boardIds, (chunk) => serviceClient.from("boards").select(BOARD_COLUMNS).in("id", chunk).order("id"));
    if (boards.error) throw boards.error;
    const seen = new Set((await withLevels(ctx, boards.data as Row[])).filter((b) => b.level !== "none").map((b) => b.id));
    const items = found.items.filter((r) => seen.has(String(r.board_id))).slice(0, MAX_CARD_NEWS);
    const due = found.due.filter((r) => seen.has(String(r.board_id))).slice(0, MAX_CARD_NEWS);
    const names = await buildDisplayNameMap(serviceClient, items.map((r) => r.actor).filter((id): id is string => typeof id === "string"));
    const card = (r: Row) => ({
      cardId: String(r.card_id), boardId: String(r.board_id), teamId: String(r.team_id),
      title: String(r.title), number: Number(r.number), code: String(r.code), boardName: String(r.board_name),
    });
    return jsonResponse({
      items: items.map((r) => ({
        kind: String(r.kind),
        ...card(r),
        byDisplayName: typeof r.actor === "string" ? (names.get(r.actor) ?? "Unknown") : null,
        atUtc: r.happened_at,
      })),
      due: due.map((r) => ({ ...card(r), dueDate: r.due_date })),
      // With a Z, not +00:00: a plus sign in a query string reads as a space unless the app escapes it.
      nowUtc: String(news.now ?? new Date().toISOString()).replace(/\+00:00$/, "Z"),
    }, request);
  } catch (error) {
    return internalError(request, error, "card news");
  }
}
