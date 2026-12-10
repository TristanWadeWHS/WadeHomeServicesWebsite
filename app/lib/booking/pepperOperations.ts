import { createHash } from "node:crypto";
import { APPROVED_STATUS, CANCELLED_STATUS, COMPLETED_STATUS, CONFLICT_STATUS, DECLINED_STATUS, IN_PROGRESS_STATUS, LEAD_STATUS, LEGACY_APPROVED_STATUS, MANUAL_LEAD_STATUS } from "./config";
import { appendManualLeadToSheet, completeJob, convertManualLeadToActiveJob, declineManualLead, getLeadById, getOperationsBriefingRows, updateActiveJobField, updateManualLead, validateJobEdit } from "./google";
import { validateManualSchedule, type ManualSchedule } from "./scheduling";
import { validateManualLeadInput } from "./validation";
import type { SheetLead } from "./types";

type Envelope = { action: unknown; telegramUpdateId: number; telegramOwnerId: string; approvalId: string };
const token = (input: unknown) => typeof input === "string" ? input.trim() : "";
const normalizeName = (value: string) => value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
// Preserve deliberate mixed case and uppercase acronyms.
const displayName = (value: string) => value === value.toLowerCase() ?
  value.replace(/(^|[\s'-])\p{L}/gu, letter => letter.toUpperCase()) : value;

export async function applyPepperOperations(envelope: Envelope & { revision: string | null }) {
  const input = envelope.action;
  if (!input || typeof input !== "object" || Array.isArray(input)) return { status: 400 };
  const action = input as Record<string, unknown>;
  const kind = token(action.kind);
  const id = token(action.leadId);
  const key = createHash("sha256").update(`${envelope.telegramOwnerId}:${envelope.telegramUpdateId}`).digest("hex").slice(0, 32);
  const fingerprint = createHash("sha256").update(JSON.stringify({ approvalId: envelope.approvalId, action, revision: envelope.revision })).digest("hex").slice(0, 32);
  const receipt = `pepper_ops_${key}_${fingerprint}`;
  const creating = kind === "create" || kind === "create-convert";
  if (!creating && !["edit", "cancel", "decline", "convert", "complete", "job-amount"].includes(kind)) return { status: 400 };
  const leadId = creating ? `WHS-P-${key.slice(0, 24)}` : id;
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(leadId)) return { status: 400 };
  const approvalAmount = token(action.approvedAmount);
  const schedule = action.schedule && typeof action.schedule === "object" && !Array.isArray(action.schedule)
    ? action.schedule as ManualSchedule : undefined;
  if (action.schedule !== undefined && (!schedule || typeof schedule.date !== "string" ||
      typeof schedule.start !== "string" || typeof schedule.end !== "string" || !validateManualSchedule(schedule))) {
    return { status: 400 };
  }
  if (kind === "convert" || kind === "create-convert") {
    if (approvalAmount && !validateJobEdit("approvedAmount", approvalAmount).ok) return { status: 400 };
    if (kind === "create-convert" && !approvalAmount) return { status: 400 };
  }
  let lead = await getLeadById(leadId);
  const response = (row: SheetLead, outcome: "committed" | "lead-created") => ({
    status: 200, body: { ok: true, leadId: row.leadId, status: row.status, outcome, receipt,
      approvedAmount: row.approvedAmount, appointmentDate: row.confirmedDate, arrivalWindow: row.confirmedTime }
  });
  if (lead?.auditTrail.includes(receipt) && (kind !== "create-convert" || lead.status === APPROVED_STATUS)) {
    return response(lead, "committed");
  }
  if (creating) {
    if (envelope.revision !== null) return { status: 409 };
    const fields = action.fields;
    if (!fields || typeof fields !== "object" || Array.isArray(fields) || Object.values(fields).some(value => typeof value !== "string")) return { status: 400 };
    const value = fields as Record<string, string>;
    const validated = validateManualLeadInput({ ...value, name: displayName(value.name ?? ""), city: displayName(value.city ?? "") });
    if (!validated.ok) return { status: 400, body: { ok: false, fields: Object.keys(validated.errors) } };
    if (!lead) {
      const existing = (await getOperationsBriefingRows()).find(row => normalizeName(row.name) === normalizeName(validated.value.name) &&
        [MANUAL_LEAD_STATUS, APPROVED_STATUS, LEGACY_APPROVED_STATUS, IN_PROGRESS_STATUS, LEAD_STATUS, CONFLICT_STATUS].includes(row.status));
      if (existing) return { status: 409 };
      lead = await appendManualLeadToSheet(leadId, validated.value, `${receipt}_create`);
    } else if (!lead.auditTrail.includes(`${receipt}_create`)) return { status: 409 };
    if (kind === "create") return response(lead, "committed");
  } else if (!lead || envelope.revision !== operationsRevision(lead)) return { status: 409 };

  try {
    let result;
    if (kind === "convert" || kind === "create-convert") {
      result = await convertManualLeadToActiveJob(leadId, approvalAmount, "Pepper", schedule, receipt);
    } else if (kind === "decline" || kind === "cancel") {
      result = await declineManualLead(leadId, token(action.reason), "Pepper", kind, receipt);
    } else if (kind === "complete") {
      const requestedOwner = token(action.owner);
      const owner = lead?.businessOwner || (requestedOwner.toLowerCase() === "tristan" ? "Tristan" :
        (await getOperationsBriefingRows()).map(row => row.businessOwner).find(value => value && value.toLowerCase() === requestedOwner.toLowerCase()));
      if (!owner) return { status: 400, body: { ok: false, fields: ["owner"] } };
      result = await completeJob(leadId, {
        finalAmount: token(action.finalAmount), projectCosts: token(action.projectCosts),
        distance: token(action.distance), owner,
        notes: token(action.notes)
      }, "Pepper", receipt);
    } else if (kind === "edit") {
      const changes = action.changes;
      if (!changes || typeof changes !== "object" || Array.isArray(changes) ||
          Object.values(changes).some(value => typeof value !== "string")) return { status: 400 };
      const values = { ...changes } as Record<string, string>;
      for (const field of ["name", "city"]) if (field in values) values[field] = displayName(values[field]);
      result = await updateManualLead(leadId, values, receipt);
    } else if (kind === "job-amount") {
      result = await updateActiveJobField(leadId, "approvedAmount", approvalAmount, "Pepper", receipt);
    } else {
      return { status: 400 };
    }
    if (result.ok === false) return creating && lead ? response(lead, "lead-created") : { status: 409 };
    const stored = await getLeadById(leadId);
    const statuses: Record<string, string> = { convert: APPROVED_STATUS, "create-convert": APPROVED_STATUS, complete: COMPLETED_STATUS, cancel: CANCELLED_STATUS, decline: DECLINED_STATUS };
    const expectedStatus = statuses[kind];
    if (!stored || !stored.auditTrail.includes(receipt) || (expectedStatus && stored.status !== expectedStatus)) return { status: 503 };
    return response(stored, "committed");
  } catch {
    if (creating && lead) {
      const current = await getLeadById(leadId);
      if (current?.status === MANUAL_LEAD_STATUS) return response(current, "lead-created");
    }
    return { status: 503 };
  }
}

export function operationsRevision(lead: SheetLead) {
  return createHash("sha256").update(JSON.stringify(lead)).digest("hex");
}
