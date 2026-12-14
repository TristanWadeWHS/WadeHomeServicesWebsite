import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { PRIORITIES, validDate, validateDetails } from "./model";

const lifetimeMs = 5 * 60_000;
const noteId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Action =
  | { action: "save"; id: string; original: string; details: ReturnType<typeof validateDetails> }
  | { action: "complete"; id: string; note?: string }
  | { action: "cancel"; id: string; reason: string }
  | { action: "complete-followup"; id: string; nextStep: string; followUpDate: string }
  | { action: "update"; id: string; changes: { note?: string; priority?: typeof PRIORITIES[number]; followUpDate?: string } };

export function parsePepperAction(value: unknown): Action {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid action.");
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !noteId.test(v.id)) throw new Error("Invalid note ID.");
  const id = v.id;
  const requiredText = (value: unknown, max: number) => {
    if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("Invalid action text.");
    return value;
  };
  switch (v.action) {
    case "save": return { action: "save", id, original: requiredText(v.original, 40_000), details: validateDetails(v.details) };
    case "complete": return { action: "complete", id, ...(v.note === undefined ? {} : { note: requiredText(v.note, 40_000).trim() }) };
    case "cancel": return { action: "cancel", id, reason: requiredText(v.reason, 2_000).trim() };
    case "complete-followup":
      if (!validDate(v.followUpDate)) throw new Error("Invalid Pacific follow-up date.");
      return { action: "complete-followup", id, nextStep: requiredText(v.nextStep, 40_000).trim(), followUpDate: v.followUpDate };
    case "update": {
      if (!v.changes || typeof v.changes !== "object" || Array.isArray(v.changes)) throw new Error("Invalid update.");
      const c = v.changes as Record<string, unknown>;
      if (!Object.keys(c).length || Object.keys(c).some(key => !["note", "priority", "followUpDate"].includes(key))) throw new Error("Invalid update fields.");
      const changes: Extract<Action, { action: "update" }>["changes"] = {};
      if ("note" in c) changes.note = requiredText(c.note, 40_000).trim();
      if ("priority" in c) {
        if (!PRIORITIES.includes(c.priority as typeof PRIORITIES[number])) throw new Error("Invalid priority.");
        changes.priority = c.priority as typeof PRIORITIES[number];
      }
      if ("followUpDate" in c) {
        if (c.followUpDate !== "" && !validDate(c.followUpDate)) throw new Error("Invalid Pacific follow-up date.");
        changes.followUpDate = c.followUpDate;
      }
      return { action: "update", id, changes };
    }
    default: throw new Error("Unsupported Command Center action.");
  }
}

const secret = (value: string | undefined) => value && /^[A-Za-z0-9_-]{43,128}$/.test(value) ? value : undefined;
const same = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
export function authorizePepper(request: Request) {
  const token = secret(process.env.COMMAND_CENTER_PEPPER_TOKEN);
  if (!token || [process.env.OWNER_APPROVAL_TOKEN, process.env.FIELD_MANAGER_ACCESS_TOKEN, process.env.CRON_SECRET]
    .some(other => other && same(other, token))) return 503;
  const presented = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(request.headers.get("authorization") ?? "");
  return presented && same(presented[1], token) ? 200 : 401;
}

function signingKey() {
  if (process.env.COMMAND_CENTER_PEPPER_WRITES_ENABLED !== "true") return;
  if (process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "production") return;
  const key = secret(process.env.COMMAND_CENTER_PEPPER_APPROVAL_SECRET);
  const serviceToken = secret(process.env.COMMAND_CENTER_PEPPER_TOKEN);
  return key && serviceToken && !same(key, serviceToken) ? key : undefined;
}

export function pepperWritesConfigured() {
  return Boolean(signingKey() && /^[1-9][0-9]{0,15}$/.test(process.env.COMMAND_CENTER_PEPPER_TELEGRAM_OWNER_ID ?? ""));
}

export type PepperApproval = { approvalId: string; issuedAt: number; revision: string | null; action: Action; telegramOwnerId: string; telegramUpdateId: number; actionIndex?: number; createdBy?: "Tristan" | "Nina" };

export function verifyPepperEnvelope(ticket: unknown, audience: string, now = Date.now()) {
  const key = signingKey();
  if (!key || typeof ticket !== "string" || ticket.length > 240_000) return;
  const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(ticket);
  if (!match || !same(createHmac("sha256", key).update(match[1]).digest("base64url"), match[2])) return;
  try {
    const v = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
    if (v.audience !== audience || !noteId.test(v.approvalId) ||
        v.telegramOwnerId !== process.env.COMMAND_CENTER_PEPPER_TELEGRAM_OWNER_ID ||
        (v.createdBy !== undefined && !["Tristan", "Nina"].includes(v.createdBy)) || !Number.isSafeInteger(v.telegramUpdateId) || v.telegramUpdateId < 0 ||
        (v.actionIndex !== undefined && (!Number.isInteger(v.actionIndex) || v.actionIndex < 0 || v.actionIndex > 3)) ||
        !Number.isSafeInteger(v.issuedAt) || v.issuedAt > now || now - v.issuedAt >= lifetimeMs) return;
    return v as { approvalId: string; issuedAt: number; revision: string | null; action: unknown; telegramOwnerId: string; telegramUpdateId: number; actionIndex?: number; createdBy?: "Tristan" | "Nina" };
  } catch { return; }
}

export function verifyPepperApproval(ticket: unknown, now = Date.now(), probe = false): PepperApproval | undefined {
  const v = verifyPepperEnvelope(ticket, probe ? "whs-pepper-command-center-probe-v1" : "whs-pepper-telegram-command-center-v1", now);
  if (!v) return;
  try {
    const action = parsePepperAction(v.action);
    if (action.action === "save" ? v.revision !== null : typeof v.revision !== "string" || !/^[a-f0-9]{64}$/.test(v.revision)) return;
    return { approvalId: v.approvalId, issuedAt: v.issuedAt, revision: v.revision, action, telegramOwnerId: v.telegramOwnerId, telegramUpdateId: v.telegramUpdateId, actionIndex: v.actionIndex, createdBy: v.createdBy };
  } catch { return; }
}

export function pepperNoteRevision(note: object) {
  return createHash("sha256").update(JSON.stringify(note)).digest("hex");
}
