import { createHash } from "node:crypto";
import { getGoogleAccessToken, HISTORICAL_SPREADSHEET_ID } from "../booking/google";
import { pepperNoteRevision, type PepperApproval } from "./pepperAuth";
import { HEADERS, fromRow, toRow, localTimestamp, validDate, type Note, type NoteDetails } from "./model";

const TAB = "Notes History";
const SHEETS_WRITE = "https://www.googleapis.com/auth/spreadsheets";
const SHEETS_READ = "https://www.googleapis.com/auth/spreadsheets.readonly";
export class CommandCenterError extends Error { constructor(message: string, public status = 503) { super(message); } }
export function spreadsheetId() {
  const id = process.env.COMMAND_CENTER_SPREADSHEET_ID?.trim();
  if (!id) throw new CommandCenterError("Command Center storage is not configured. Set COMMAND_CENTER_SPREADSHEET_ID.");
  if ([process.env.GOOGLE_SPREADSHEET_ID, process.env.GOOGLE_SHEETS_SPREADSHEET_ID, HISTORICAL_SPREADSHEET_ID].includes(id)) throw new CommandCenterError("Command Center must use a dedicated spreadsheet.");
  return id;
}
async function request(path: string, body?: object, id = spreadsheetId(), scope = SHEETS_WRITE) {
  const token = await getGoogleAccessToken([scope]);
  const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}${path}`, {
    method: body ? "POST" : "GET", cache: "no-store", signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new CommandCenterError("Command Center could not access Google Sheets. Check spreadsheet access and retry.");
  return response.json();
}
export async function readExistingPepperNotes(): Promise<Note[]> {
  const metadata = await request("?fields=sheets(properties(title,gridProperties(columnCount)))", undefined, spreadsheetId(), SHEETS_READ);
  const count = metadata.sheets?.find((sheet: { properties?: { title?: string } }) => sheet.properties?.title === TAB)?.properties?.gridProperties?.columnCount;
  if (!Number.isInteger(count) || count < 12) throw new CommandCenterError("Notes History is unavailable.");
  const last = String.fromCharCode(64 + Math.min(count, HEADERS.length));
  const result = await request(`/values/${encodeURIComponent(`'${TAB}'!A:${last}`)}`, undefined, spreadsheetId(), SHEETS_READ);
  const rows: string[][] = result.values || [];
  if (HEADERS.slice(0, 12).some((header, i) => rows[0]?.[i] !== header) ||
      HEADERS.some((header, i) => rows[0]?.[i] && rows[0][i] !== header)) {
    throw new CommandCenterError("Notes History headers do not match the required Command Center schema.");
  }
  return rows.slice(1).map(fromRow).filter(note => note.id);
}

function pepperAuditReceipt(sheetId: number, auditId: string | undefined) {
  if (!auditId) return [];
  const request = /^cc_pepper_(?:save|update|complete|cancel|complete_followup)_\d+_(\d+(?:i[1-3])?)_/.exec(auditId)?.[1];
  const ids = request ? [auditId, `cc_pepper_telegram_${request}`] : [auditId];
  return ids.map(id => ({ addNamedRange: { namedRange: {
    namedRangeId: id, name: id.replaceAll("-", "_"),
    range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 }
  } } }));
}

async function pepperAuditExists(auditId: string) {
  const result = await request("?fields=namedRanges(namedRangeId)", undefined, spreadsheetId(), SHEETS_READ);
  return Boolean(result.namedRanges?.some((range: { namedRangeId: string }) => range.namedRangeId === auditId));
}

export async function executePepperApproval(approval: PepperApproval) {
  const { action, approvalId, issuedAt, revision, telegramUpdateId, actionIndex } = approval;
  const request = actionIndex ? `${telegramUpdateId}i${actionIndex}` : String(telegramUpdateId);
  const auditId = `cc_pepper_${action.action.replaceAll("-", "_")}_${issuedAt}_${request}_${approvalId}`;
  const confirmed = async () => {
    const records = await readExistingPepperNotes();
    const saved = records.find(item => item.id === action.id);
    const noted = (text: string) => saved?.ownerUpdates?.split("\n\n").some(
      entry => entry.includes(`Pepper · ${auditId}`) && entry.includes(text));
    if (!saved || !(action.action === "save" ?
      saved.original === action.original && (!approval.createdBy || saved.createdBy === approval.createdBy) && Object.entries(action.details).every(([key, value]) => saved[key as keyof Note] === value) :
      action.action === "complete" ? saved.status === "Completed" && saved.completedAt && (!action.note || noted(action.note)) :
      action.action === "cancel" ? saved.status === "Cancelled" && saved.cancellationReason === action.reason :
      action.action === "complete-followup" ? saved.status === "Completed" && saved.completedAt && records.some(
        child => child.parentNoteId === saved.id && child.original === action.nextStep && child.followUpDate === action.followUpDate && (!approval.createdBy || child.createdBy === approval.createdBy)) :
      (action.changes.note === undefined || noted(action.changes.note)) &&
      (action.changes.priority === undefined || saved.priority === action.changes.priority) &&
      (action.changes.followUpDate === undefined || saved.followUpDate === action.changes.followUpDate))) {
      throw new CommandCenterError("The approved outcome could not be verified in Notes History.", 503);
    }
    return { approvalId, auditId, noteId: action.id, confirmedRevision: pepperNoteRevision(saved) };
  };
  if (await pepperAuditExists(auditId)) return confirmed();
  const note = (await readExistingPepperNotes()).find(item => item.id === action.id);
  // Immutable owner choices are checked against the current view before the
  // existing mutation. Completion/cancellation retain the same atomic receipt.
  if (action.action === "save" ? Boolean(note) : !note || note.completedAt ||
      ["Completed", "Cancelled"].includes(note.status) || pepperNoteRevision(note) !== revision) {
    if (await pepperAuditExists(auditId)) return confirmed();
    throw new CommandCenterError("The approved note state has changed.", 409);
  }
  const telegramReceipt = `cc_pepper_telegram_${request}`;
  if (await pepperAuditExists(telegramReceipt)) {
    throw new CommandCenterError("This Telegram update already authorized a different receipt.", 409);
  }
  try { switch (action.action) {
    case "save": await saveOriginal(action.id, action.original, action.details, auditId, approval.createdBy); break;
    case "complete": await completeNote(action.id, auditId, action.note); break;
    case "cancel": await cancelNote(action.id, action.reason, auditId); break;
    case "complete-followup": await completeWithFollowUp(action.id, action.nextStep, action.followUpDate, auditId, approval.createdBy); break;
    case "update": await amendPepperNote(action, revision!, auditId); break;
  } } catch (error) {
    if (await pepperAuditExists(auditId)) return confirmed();
    if (await pepperAuditExists(telegramReceipt)) throw new CommandCenterError("This Telegram update already authorized a different receipt.", 409);
    throw error;
  }
  if (!await pepperAuditExists(auditId)) throw new CommandCenterError("The approved write could not be reconciled.", 503);
  return confirmed();
}

async function amendPepperNote(action: Extract<PepperApproval["action"], { action: "update" }>, revision: string, auditId: string) {
  const { note, row } = await findNote(action.id);
  if (note.completedAt || ["Completed", "Cancelled"].includes(note.status) || pepperNoteRevision(note) !== revision) {
    if (await pepperAuditExists(auditId)) return;
    throw new CommandCenterError("Review the current note before approving again.", 409);
  }
  const tabId = await sheetId();
  const cell = (columnIndex: number, userEnteredValue: { stringValue: string } | { formulaValue: string }) => ({
    updateCells: { start: { sheetId: tabId, rowIndex: row - 1, columnIndex }, rows: [{ values: [{ userEnteredValue }] }], fields: "userEnteredValue" }
  });
  const { changes } = action;
  const requestList: object[] = [
    ...pepperAuditReceipt(tabId, auditId),
    ...pepperAuditReceipt(tabId, `cc_pepper_revision_${action.id}_${revision.slice(0, 32)}`)
  ];
  const entry = [`${localTimestamp()} · Pepper · ${auditId}`];
  if (changes.priority !== undefined) {
    requestList.push(cell(7, { stringValue: changes.priority }));
    entry.push(`Priority: ${note.priority || "(blank)"} → ${changes.priority}`);
  }
  if (changes.followUpDate !== undefined) {
    requestList.push(cell(8, { stringValue: changes.followUpDate ? "Yes" : "No" }), cell(9, { stringValue: changes.followUpDate }));
    requestList.push(cell(10, { formulaValue: `=IF(M${row}<>"","Cancelled",IF(L${row}<>"","Completed","${changes.followUpDate ? "Pending" : "Noted"}"))` }));
    entry.push(`Follow-up: ${note.followUpDate || "(undated)"} → ${changes.followUpDate || "(removed)"}`);
  }
  if (changes.note !== undefined) entry.push(changes.note);
  const history = [note.ownerUpdates, entry.join("\n")].filter(Boolean).join("\n\n");
  if (history.length > 49_000) throw new CommandCenterError("Owner Updates has reached its cell limit.", 409);
  requestList.push(cell(14, { stringValue: history }));
  try { await request(":batchUpdate", { requests: requestList }); }
  catch (error) {
    if (await pepperAuditExists(auditId)) return;
    if (await pepperAuditExists(`cc_pepper_revision_${action.id}_${revision.slice(0, 32)}`)) {
      throw new CommandCenterError("A different approval already updated this revision.", 409);
    }
    throw error;
  }
}

export async function readNotes() {
  const tabId = await sheetId();
  const data = await request(`/values/${encodeURIComponent(`'${TAB}'!A:P`)}`);
  let rows: string[][] = data.values || [];
  if (rows.length === 0) {
    try {
      await request(":batchUpdate", { requests: [
        { addNamedRange: { namedRange: { namedRangeId: "cc_schema_v1", name: "CC_SCHEMA_V1", range: { sheetId: tabId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: HEADERS.length } } } },
        { updateCells: { start: { sheetId: tabId, rowIndex: 0, columnIndex: 0 }, rows: [{ values: HEADERS.map(stringValue => ({ userEnteredValue: { stringValue } })) }], fields: "userEnteredValue" } },
      ] });
    } catch { /* A concurrent initializer may have won; verify below. */ }
    rows = (await request(`/values/${encodeURIComponent(`'${TAB}'!A:P`)}`)).values || [];
  }
  // Add trailing fields to older sheets without rewriting any note records.
  if (HEADERS.slice(0, 12).some((header, i) => rows[0]?.[i] !== header) || HEADERS.some((header, i) => rows[0]?.[i] && rows[0][i] !== header)) throw new CommandCenterError("Notes History headers do not match the required Command Center schema.");
  const missing = HEADERS.flatMap((header, i) => rows[0]?.[i] ? [] : [{ range: `'${TAB}'!${String.fromCharCode(65 + i)}1`, values: [[header]] }]);
  if (missing.length) await request("/values:batchUpdate", { valueInputOption: "RAW", data: missing });
  return rows.slice(1).map(fromRow).filter(n => n.id);
}
async function sheetId() {
  const data = await request("?fields=properties(title),sheets(properties(sheetId,title,gridProperties(columnCount)))");
  // The owner-configured ID is authoritative. A spreadsheet's display title is
  // mutable and must not prevent initializing its dedicated Notes History tab.
  const sheet = data.sheets?.find((s: { properties: { title: string } }) => s.properties.title === TAB);
  if (!sheet) {
    try { await request(":batchUpdate", { requests: [{ addSheet: { properties: { title: TAB, gridProperties: { columnCount: HEADERS.length, frozenRowCount: 1 } } } }] }); }
    catch { /* A concurrent initializer may have created the same tab. */ }
    const updated = await request("?fields=sheets(properties(sheetId,title))");
    const created = updated.sheets?.find((s: { properties: { title: string } }) => s.properties.title === TAB);
    if (!created) throw new CommandCenterError("Could not initialize Notes History. Check the service account has edit access.");
    return created.properties.sheetId as number;
  }
  if (sheet.properties.gridProperties?.columnCount < HEADERS.length) {
    await request(":batchUpdate", { requests: [{ updateSheetProperties: { properties: { sheetId: sheet.properties.sheetId, gridProperties: { columnCount: HEADERS.length } }, fields: "gridProperties.columnCount" } }] });
  }
  return sheet.properties.sheetId as number;
}
export async function saveOriginal(id: string, original: string, details?: NoteDetails, auditId?: string, createdBy?: "Tristan" | "Nina") {
  const notes = await readNotes();
  const existing = notes.find(n => n.id === id);
  if (existing) {
    if ((createdBy && existing.createdBy !== createdBy) || existing.original !== original || (details && (existing.clientName !== details.clientName || existing.type !== details.type || existing.priority !== details.priority || existing.followUpDate !== details.followUpDate))) throw new CommandCenterError("This save key belongs to a different note. Reload before saving another note.", 409);
    return existing;
  }
  const tabId = await sheetId();
  const note = details
    ? fromRow([id, localTimestamp(), details.clientName, "", original, "", details.type, details.priority, details.followUpDate ? "Yes" : "No", details.followUpDate, details.followUpDate ? "Pending" : "Noted", ""])
    : fromRow([id, localTimestamp(), "", "", original, "", "Unprocessed", "Normal", "Unknown", "", "Pending", ""]);
  try {
    if (createdBy) note.createdBy = createdBy;
    // Atomic unique receipt and append. A concurrent retry cannot append without
    // creating the same namedRangeId; Sheets rejects that entire duplicate batch.
    await request(":batchUpdate", { requests: [
      { addNamedRange: { namedRange: { namedRangeId: `cc_${id}`, name: `CC_${id.replaceAll("-", "_")}`, range: { sheetId: tabId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 } } } },
      ...pepperAuditReceipt(tabId, auditId),
      { appendCells: { sheetId: tabId, rows: [{ values: toRow(note).map(stringValue => ({ userEnteredValue: { stringValue } })) }], fields: "userEnteredValue" } },
    ] });
    return note;
  } catch (error) {
    // Reconcile duplicate responses and lost acknowledgements with persisted data.
    const saved = (await readNotes()).find(n => n.id === id);
    if (saved?.original === original && (!createdBy || saved.createdBy === createdBy) && (!details || (saved.clientName === details.clientName && saved.type === details.type && saved.priority === details.priority && saved.followUpDate === details.followUpDate))) return saved;
    if (saved) throw new CommandCenterError("This save key belongs to a different note.", 409);
    throw error;
  }
}
export async function findNote(id: string) {
  const notes = await readNotes();
  const note = notes.find(n => n.id === id);
  if (!note) throw new CommandCenterError("Note not found.", 404);
  // Locate by ID each time; never accept a row number from the browser.
  const data = await request(`/values/${encodeURIComponent(`'${TAB}'!A:A`)}`);
  const row = (data.values as string[][]).findIndex(r => r[0] === id) + 1;
  if (row < 2) throw new CommandCenterError("Note not found.", 404);
  return { note, row };
}
// A shared unique receipt makes completion, cancellation, and follow-up creation
// mutually exclusive even when two browser tabs close the same note together.
async function closeRecord(note: Note, row: number, status: "Completed" | "Cancelled", reason = "", followUp?: Note, auditId?: string, amendment?: string) {
  const tabId = await sheetId();
  const completedAt = localTimestamp();
  const history = amendment ? [note.ownerUpdates, `${completedAt} · Pepper · ${auditId}\n${amendment}`].filter(Boolean).join("\n\n") : undefined;
  if (history && history.length > 49_000) throw new CommandCenterError("Owner Updates has reached its cell limit.", 409);
  const receipt = (id: string) => ({ addNamedRange: { namedRange: { namedRangeId: `cc_${id}`, name: `CC_${id.replaceAll("-", "_")}`, range: { sheetId: tabId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 } } } });
  try {
    await request(":batchUpdate", { requests: [
      receipt(`closed_${note.id}`),
      ...pepperAuditReceipt(tabId, auditId),
      { updateCells: { range: { sheetId: tabId, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: 10, endColumnIndex: 13 }, rows: [{ values: [status, completedAt, reason].map(stringValue => ({ userEnteredValue: { stringValue } })) }], fields: "userEnteredValue" } },
      ...(history ? [{ updateCells: { start: { sheetId: tabId, rowIndex: row - 1, columnIndex: 14 }, rows: [{ values: [{ userEnteredValue: { stringValue: history } }] }], fields: "userEnteredValue" } }] : []),
      ...(followUp ? [receipt(followUp.id), { appendCells: { sheetId: tabId, rows: [{ values: toRow(followUp).map(stringValue => ({ userEnteredValue: { stringValue } })) }], fields: "userEnteredValue" } }] : []),
    ] });
    return { ...note, status, completedAt, cancellationReason: reason };
  } catch (error) {
    const notes = await readNotes();
    const saved = notes.find(n => n.id === note.id);
    const child = followUp && notes.find(n => n.id === followUp.id && n.parentNoteId === note.id && n.original === followUp.original && n.followUpDate === followUp.followUpDate);
    if (saved?.status === status && (!followUp || child)) return saved;
    if (saved?.completedAt || saved?.status === "Cancelled" || saved?.status === "Completed") throw new CommandCenterError("This note has already been closed. Refresh to see its latest status.", 409);
    throw error;
  }
}
export async function completeNote(id: string, auditId?: string, amendment?: string) {
  const { note, row } = await findNote(id);
  if (note.status === "Cancelled") throw new CommandCenterError("This note has already been cancelled.", 409);
  if (note.completedAt || note.status === "Completed") return note;
  return closeRecord(note, row, "Completed", "", undefined, auditId, amendment);
}
export async function cancelNote(id: string, reason: unknown, auditId?: string) {
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) throw new CommandCenterError("Enter a cancellation reason of 1–2,000 characters.", 400);
  const { note, row } = await findNote(id);
  if (note.status === "Cancelled") return note;
  if (note.completedAt || note.status === "Completed") throw new CommandCenterError("This note has already been completed.", 409);
  return closeRecord(note, row, "Cancelled", reason.trim(), undefined, auditId);
}
export async function completeWithFollowUp(id: string, original: unknown, date: unknown, auditId?: string, createdBy?: "Tristan" | "Nina") {
  if (typeof original !== "string" || !original.trim() || original.length > 40000 || !validDate(date)) throw new CommandCenterError("Enter the next step and a valid follow-up date.", 400);
  const { note, row } = await findNote(id);
  // Stable child IDs make lost acknowledgements and concurrent retries safe.
  const hash = createHash("sha256").update(`command-center-followup:${id}`).digest("hex");
  const childId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  if (note.status === "Cancelled") throw new CommandCenterError("This note has already been cancelled.", 409);
  if (note.completedAt || note.status === "Completed") {
    const child = (await readNotes()).find(n => n.id === childId && n.parentNoteId === id);
    if (child && child.original === original.trim() && child.followUpDate === date) return { note, followUp: child };
    throw new CommandCenterError("This note has already been completed. Refresh to see its latest status.", 409);
  }
  const child: Note = { ...note, id: childId, timestamp: localTimestamp(), original: original.trim(), summary: "", type: "Client follow-up", followUp: "Yes", followUpDate: date, status: "Pending", completedAt: "", cancellationReason: "", parentNoteId: id, ownerUpdates: "", createdBy };
  const completed = await closeRecord(note, row, "Completed", "", child, auditId);
  return { note: completed, followUp: child };
}
export async function saveInterpretation(id: string, data: Pick<Note, "clientName" | "clientId" | "summary" | "type" | "priority" | "followUp" | "followUpDate" | "status">) {
  const { row } = await findNote(id);
  const tabId = await sheetId();
  const update = (column: number, values: string[]) => ({ updateCells: { range: { sheetId: tabId, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: column, endColumnIndex: column + values.length }, rows: [{ values: values.map(stringValue => ({ userEnteredValue: { stringValue } })) }], fields: "userEnteredValue" } });
  // Completed At remains human-controlled. The status formula respects completion
  // even if a concurrent AI response arrives after Mark Complete.
  const status = data.status === "Noted" ? "Noted" : "Pending";
  await request(":batchUpdate", { requests: [
    update(2, [data.clientName, data.clientId]),
    update(5, [data.summary, data.type, data.priority, data.followUp, data.followUpDate]),
    { updateCells: { range: { sheetId: tabId, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: 10, endColumnIndex: 11 }, rows: [{ values: [{ userEnteredValue: { formulaValue: `=IF(M${row}<>"","Cancelled",IF(L${row}<>"","Completed","${status}"))` } }] }], fields: "userEnteredValue" } },
  ] });
}
export async function readClientRegistry(): Promise<string[][]> {
  const data = await request(`/values/${encodeURIComponent("'Raw Data'!A:ZZ")}`, undefined, HISTORICAL_SPREADSHEET_ID);
  return data.values || [];
}

// Shared only by server-side Command Center features; retains dedicated-sheet checks.
export { request as commandCenterRequest };
