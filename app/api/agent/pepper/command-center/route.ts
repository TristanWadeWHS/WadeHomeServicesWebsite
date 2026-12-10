import { readJsonWithLimit } from "../../../../lib/booking/security";
import { authorizePepper, verifyPepperApproval, pepperWritesConfigured } from "../../../../lib/command-center/pepperAuth";
import { createHash, timingSafeEqual } from "node:crypto";
import { getGoogleAccessToken } from "../../../../lib/booking/google";
import { HEADERS, fromRow } from "../../../../lib/command-center/model";
import { spreadsheetId, executePepperApproval, CommandCenterError } from "../../../../lib/command-center/store";

export const runtime = "nodejs";
const tokenPattern = /^[A-Za-z0-9_-]{43,128}$/;
const hash = (value: string) => createHash("sha256").update(value).digest();
const equal = (a: string, b: string) => timingSafeEqual(hash(a), hash(b));
const json = (body: object, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(request: Request) {
  const token = process.env.COMMAND_CENTER_PEPPER_TOKEN;
  if (!token || !tokenPattern.test(token) ||
      [process.env.OWNER_APPROVAL_TOKEN, process.env.FIELD_MANAGER_ACCESS_TOKEN, process.env.CRON_SECRET]
        .some(value => value && equal(value, token))) {
    return json({ ok: false, code: "pepper_token_unconfigured" }, 503);
  }
  const bearer = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43,128})$/)?.[1];
  if (!bearer || !equal(bearer, token)) return json({ ok: false, code: "unauthorized" }, 401);

  let stage = "spreadsheet_binding";
  try {
    const id = spreadsheetId();
    stage = "google_token";
    const googleToken = await getGoogleAccessToken(["https://www.googleapis.com/auth/spreadsheets.readonly"]);
    const endpoint = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}`;
    const get = async (suffix: string) => {
      const response = await fetch(endpoint + suffix, {
        method: "GET", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12000),
        headers: { Authorization: `Bearer ${googleToken}` }
      });
      if (!response.ok) throw new Error("Google Sheets read failed.");
      return response.json();
    };

    stage = "worksheet_metadata";
    const metadata = await get("?fields=sheets(properties(title,gridProperties(columnCount)))");
    const count = metadata.sheets?.find((sheet: { properties?: { title?: string } }) =>
      sheet.properties?.title === "Notes History")?.properties?.gridProperties?.columnCount;
    if (!Number.isInteger(count) || count < 12) throw new Error("Expected Notes History grid.");

    stage = "worksheet_values";
    const last = String.fromCharCode(64 + Math.min(count, HEADERS.length));
    const result = await get(`/values/${encodeURIComponent(`'Notes History'!A:${last}`)}`);
    stage = "worksheet_schema";
    const rows: string[][] = result.values ?? [];
    if (HEADERS.some((header, i) => i < 12 ? rows[0]?.[i] !== header : Boolean(rows[0]?.[i]) && rows[0][i] !== header)) {
      throw new Error("Unexpected Notes History schema.");
    }
    const notes = rows.slice(1).map(fromRow).filter(note => note.id).map(note => ({
      ...note, revision: hash(JSON.stringify(note)).toString("hex")
    }));
    return json({ ok: true, notes, writeActionsPerUpdate: 4 });
  } catch {
    // Fixed stage identifiers only. No credential, provider response, or row data is logged.
    console.warn(JSON.stringify({ event: "pepper_command_center_read_failed", stage }));
    return json({ ok: false, code: stage }, 503);
  }
}

export async function POST(request: Request) {
  const status = authorizePepper(request);
  if (status !== 200) return json({ ok: false }, status);
  if (!pepperWritesConfigured()) return json({ ok: false }, 503);
  const parsed = await readJsonWithLimit(request, 250_000);
  if (!parsed.ok) return json({ ok: false }, parsed.status);
  const input = parsed.value as { ticket?: unknown; verifyOnly?: unknown } | null;
  const probe = input?.verifyOnly === true;
  const approval = verifyPepperApproval(input?.ticket, Date.now(), probe);
  if (!approval) return json({ ok: false, message: "A valid, unexpired owner approval is required." }, 403);
  if (probe) return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  try {
    return json({ ok: true, ...(await executePepperApproval(approval)) });
  } catch (error) {
    return json({ ok: false }, error instanceof CommandCenterError ? error.status : 503);
  }
}

