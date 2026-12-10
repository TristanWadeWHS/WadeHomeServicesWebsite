import { authorizePepper, verifyPepperEnvelope } from "../../../../lib/command-center/pepperAuth";
import { getActiveJobs, getManualLeads, getOperationsBriefingRows, getRequestLeads } from "../../../../lib/booking/google";
import { APPROVED_STATUS, COMPLETED_STATUS, CONFLICT_STATUS, IN_PROGRESS_STATUS, LEAD_STATUS, LEGACY_APPROVED_STATUS, MANUAL_LEAD_STATUS, manualLeadBucket } from "../../../../lib/booking/config";
import { readJsonWithLimit } from "../../../../lib/booking/security";
import { applyPepperOperations, operationsRevision } from "../../../../lib/booking/pepperOperations";

export const runtime = "nodejs";
export const maxDuration = 60;
const headers = { "Cache-Control": "no-store" };
const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export async function GET(request: Request) {
  const status = authorizePepper(request);
  if (status !== 200) return Response.json({ ok: false }, { status, headers });
  if (process.env.PEPPER_OPERATIONS_READS_ENABLED !== "true") {
    return Response.json({ ok: false }, { status: 503, headers });
  }
  const query = new URL(request.url).searchParams;
  const view = query.get("view");
  if (view === "briefing") {
    try {
      const rows = await getOperationsBriefingRows();
      const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Los_Angeles" });
      const today = day.format(new Date());
      const isToday = (timestamp: string) => Boolean(timestamp && Number.isFinite(Date.parse(timestamp)) && day.format(new Date(timestamp)) === today);
      const requests = rows.filter(row => [LEAD_STATUS, CONFLICT_STATUS].includes(row.status));
      const active = rows.filter(row => [APPROVED_STATUS, LEGACY_APPROVED_STATUS, IN_PROGRESS_STATUS].includes(row.status));
      const completed = rows.filter(row => row.status === COMPLETED_STATUS && row.completedAt &&
        Number.isFinite(Date.parse(row.completedAt)) && day.format(new Date(row.completedAt)) === today);
      const total = (values: string[]) => values.every(value => /^\d+(?:\.\d{1,2})?$/.test(value))
        ? values.reduce((sum, value) => sum + Math.round(Number(value) * 100), 0) / 100 : null;
      return Response.json({ ok: true,
        requests: requests.length, newRequests: requests.filter(row => isToday(row.createdAt)).length,
        conflicts: rows.filter(row => row.status === CONFLICT_STATUS).length,
        leads: rows.filter(row => row.status === MANUAL_LEAD_STATUS).length,
        active: active.length, upcoming: active.filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row.confirmedDate) && row.confirmedDate >= today).length,
        unscheduled: active.filter(row => !row.confirmedDate).length,
        completed: completed.length,
        approvedActiveAmount: total(active.map(row => row.approvedAmount)),
        completedCharges: total(completed.map(row => row.completionFinalAmount))
      }, { headers });
    } catch { return Response.json({ ok: false }, { status: 503, headers }); }
  }
  let target: string;
  try { target = decodeURIComponent(request.headers.get("x-pepper-lookup") ?? "").trim(); }
  catch { return Response.json({ ok: false }, { status: 400, headers }); }
  const readers = { requests: getRequestLeads, leads: getManualLeads, jobs: getActiveJobs };
  if (!(view === "requests" || view === "leads" || view === "jobs") || target.length > 160 || (target && !normalize(target))) {
    return Response.json({ ok: false }, { status: 400, headers });
  }
  try {
    const rows = (await readers[view](true)).filter(row => row.leadId);
    const key = normalize(target);
    const matches = target ? rows.filter(row => row.leadId.toLowerCase() === target.toLowerCase() ||
      normalize(row.name) === key || normalize(row.name).startsWith(key + " ")) : rows;
    const detail = Boolean(target && matches.length === 1);
    return Response.json({
      ok: true, count: matches.length,
      records: matches.slice(0, 12).map(row => ({
        id: row.leadId, name: row.name, status: row.status, source: row.source,
        bucket: view === "leads" ? manualLeadBucket(row.status) : "",
        appointmentDate: row.confirmedDate || row.requestedDate,
        arrivalWindow: row.confirmedTime || row.requestedTime,
        approvedAmount: row.approvedAmount,
        ...(detail ? { revision: operationsRevision(row), owner: row.businessOwner, phone: row.phone, email: row.email, address: row.streetAddress,
          city: row.city, description: row.projectDescription, notes: row.internalNotes } : {})
      }))
    }, { headers });
  } catch {
    return Response.json({ ok: false }, { status: 503, headers });
  }
}

export async function POST(request: Request) {
  const status = authorizePepper(request);
  if (status !== 200) return Response.json({ ok: false }, { status, headers });
  if (process.env.PEPPER_OPERATIONS_WRITES_ENABLED !== "true" ||
      process.env.PEPPER_OPERATIONS_READS_ENABLED !== "true") return Response.json({ ok: false }, { status: 503, headers });
  const input = await readJsonWithLimit(request, 24_000);
  if (!input.ok) return Response.json({ ok: false }, { status: input.status, headers });
  const approval = verifyPepperEnvelope((input.value as { ticket?: unknown } | null)?.ticket, "whs-pepper-owner-operations-v1");
  if (!approval || approval.actionIndex !== undefined) return Response.json({ ok: false }, { status: 403, headers });
  try {
    const result = await applyPepperOperations(approval);
    return Response.json(result.body ?? { ok: false }, { status: result.status, headers });
  } catch {
    return Response.json({ ok: false }, { status: 503, headers });
  }
}
