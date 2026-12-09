import { readJsonWithLimit } from "../../../../lib/booking/security";
import { authorizePepper, verifyPepperApproval, pepperNoteRevision, pepperWritesConfigured } from "../../../../lib/command-center/pepperAuth";
import { readExistingPepperNotes, executePepperApproval, CommandCenterError } from "../../../../lib/command-center/store";

export const runtime = "nodejs";
export const maxDuration = 60;
const json = (body: object, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(request: Request) {
  const status = authorizePepper(request);
  if (status !== 200) return json({ ok: false }, status);
  try {
    const notes = (await readExistingPepperNotes()).map(note => ({ ...note, revision: pepperNoteRevision(note) }));
    return json({ ok: true, notes });
  } catch { return json({ ok: false }, 503); }
}

export async function POST(request: Request) {
  const status = authorizePepper(request);
  if (status !== 200) return json({ ok: false }, status);
  if (!pepperWritesConfigured()) return json({ ok: false }, 503);
  const parsed = await readJsonWithLimit(request, 250_000);
  if (!parsed.ok) return json({ ok: false }, parsed.status);
  const ticket = (parsed.value as { ticket?: unknown } | null)?.ticket;
  const approval = verifyPepperApproval(ticket);
  if (!approval) return json({ ok: false, message: "A valid, unexpired owner approval is required." }, 403);
  try {
    return json({ ok: true, ...(await executePepperApproval(approval)) });
  } catch (error) {
    return json({ ok: false }, error instanceof CommandCenterError ? error.status : 503);
  }
}

