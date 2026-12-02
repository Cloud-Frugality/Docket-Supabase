// What a file's history records. No database here; the client mirrors the
// labels in the Windows app.

export const DOCUMENT_EVENTS = [
  "uploaded",
  "version_added",
  "opened",
  "details_changed",
  "moved",
  "renamed",
  "copied",
  "submitted",
  "approval_recorded",
  "approved",
  "sent_back",
  "hold_set",
  "hold_lifted",
  "access_changed",
  "removed",
  "restored",
  "deleted",
  "retention_extended",
  "disposed",
  // Someone said they are editing it, and when they (or an admin) said they had finished.
  "checked_out",
  "checked_in",
  // A bulk upload whose content check found something; the detail says what.
  "refused",
] as const;
export type DocumentEvent = (typeof DOCUMENT_EVENTS)[number];

export const MAX_EVENT_DETAIL = 300;
