import { type BoardContext } from "./context.ts";
import {
  addCheckItem, addComment, archiveCard, copyCard, createCard, deleteCard, deleteComment, markCommentsRead, moveCard, moveCardToBoard, orderCheckItems,
  readArchivedCards, readBoardPeople, readCard, readCardComments, readMyCards, readSearchCards, removeCheckItem, resolveComment, updateCard,
  updateCheckItem, updateComment,
} from "./cards.ts";
import { readCardNews } from "./news.ts";
import { attachFiles, detachFile, readCardsForFile } from "./files.ts";
import {
  archiveBoard, createBoard, deleteBoard, deleteBoardTemplate, readBoard, readBoardAccess, readBoards, readBoardTemplates, renameBoardTemplate,
  saveBoardAccess, saveBoardColumns, saveBoardFields, saveBoardLabels, saveBoardTemplate, saveColumnFields, saveColumnTimes, updateBoard,
} from "./setup.ts";

// Boards: every read and every change, by name. Apart from the entry (index.ts), so the access tests can
// run a handler as the function does, with a caller of their choosing.

// Each read, by its `action`.
export const READS: Record<string, (ctx: BoardContext, params: URLSearchParams) => Promise<Response>> = {
  boards: readBoards,
  board: readBoard,
  card: readCard,
  card_comments: readCardComments,
  my_cards: readMyCards,
  search_cards: readSearchCards,
  archived_cards: readArchivedCards,
  board_access: readBoardAccess,
  board_people: readBoardPeople,
  card_news: readCardNews,
  board_templates: readBoardTemplates,
  cards_for_file: readCardsForFile,
};

// The reads that give many cards at once take a token from the caller's read bucket, as a search of the
// file list does: someone working by hand never empties it, a script pulling everything does.
export const HEAVY_READS: readonly string[] = ["board", "my_cards", "search_cards", "archived_cards"];

// One table binds each change to its handler; each handler checks the caller's level on the board.
export const MUTATIONS: Record<string, (ctx: BoardContext) => Promise<Response>> = {
  create_board: createBoard,
  update_board: updateBoard,
  archive_board: archiveBoard,
  delete_board: deleteBoard,
  save_board_columns: saveBoardColumns,
  save_board_labels: saveBoardLabels,
  save_board_fields: saveBoardFields,
  save_column_fields: saveColumnFields,
  save_column_times: saveColumnTimes,
  save_board_access: saveBoardAccess,
  save_board_template: saveBoardTemplate,
  rename_board_template: renameBoardTemplate,
  delete_board_template: deleteBoardTemplate,
  create_card: createCard,
  update_card: updateCard,
  move_card: moveCard,
  archive_card: archiveCard,
  copy_card: copyCard,
  move_card_to_board: moveCardToBoard,
  delete_card: deleteCard,
  add_check_item: addCheckItem,
  update_check_item: updateCheckItem,
  remove_check_item: removeCheckItem,
  order_check_items: orderCheckItems,
  add_comment: addComment,
  update_comment: updateComment,
  resolve_comment: resolveComment,
  delete_comment: deleteComment,
  mark_comments_read: markCommentsRead,
  attach_files: attachFiles,
  detach_file: detachFile,
};
