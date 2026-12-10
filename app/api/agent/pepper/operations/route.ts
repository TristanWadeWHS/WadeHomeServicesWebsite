import { authorizePepper } from "../../../../lib/command-center/pepperAuth";
import { getActiveJobs, getManualLeads, getRequestLeads } from "../../../../lib/booking/google";
import { manualLeadBucket } from "../../../../lib/booking/config";

export const runtime = "nodejs";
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
        ...(detail ? { phone: row.phone, email: row.email, address: row.streetAddress,
          city: row.city, description: row.projectDescription, notes: row.internalNotes } : {})
      }))
    }, { headers });
  } catch {
    return Response.json({ ok: false }, { status: 503, headers });
  }
}
