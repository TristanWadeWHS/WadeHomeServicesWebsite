import { convertManualLeadToActiveJob } from "@/app/lib/booking/google";
import { isSameOriginRequest, requireRole, ROLE_OWNER } from "@/app/lib/booking/ownerAuth";
import { jsonError, logServerError } from "@/app/lib/booking/responses";
import { clientIp, rateLimit, requestBodyWithinLimit } from "@/app/lib/booking/security";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const ip = clientIp(request);
  const limit = rateLimit(`owner-lead-convert:${ip}`, 20, 10 * 60 * 1000);
  if (!limit.ok) return jsonError("Too many lead conversion attempts.", 429);
  if (!requestBodyWithinLimit(request, 8 * 1024)) return jsonError("Request is too large.", 413);
  if (!isSameOriginRequest(request)) return jsonError("Unauthorized.", 401);

  const authorization = requireRole(request, ROLE_OWNER);
  if (!authorization.ok) return jsonError(authorization.message, authorization.status);

  const form = await request.formData();
  const leadId = String(form.get("leadId") ?? "");
  const approvedAmount = String(form.get("approvedAmount") ?? "");
  const date = String(form.get("serviceDate") ?? "");
  const start = String(form.get("arrivalStart") ?? "");
  const end = String(form.get("arrivalEnd") ?? "");
  if (!leadId) return jsonError("Lead ID is required.", 400);

  try {
    const result = await convertManualLeadToActiveJob(
      leadId,
      approvedAmount,
      authorization.user.label,
      date || start || end ? { date, start, end } : undefined,
    );
    if (!result.ok) return jsonError(result.message, 409, { lead: result.lead });
    return Response.json(result);
  } catch (error) {
    logServerError("owner.leads.convert", error, { ip, leadId });
    return jsonError("Lead could not be converted safely.", 503);
  }
}
