import assert from "node:assert/strict";
import test from "node:test";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { GET, POST } from "../app/api/agent/pepper/operations/route.ts";
import { REQUIRED_SHEET_COLUMNS } from "../app/lib/booking/config.ts";
import { validateManualSchedule } from "../app/lib/booking/scheduling.ts";

test("Pepper Operations enforces scoped reads and discloses contact fields only for a unique match", async () => {
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;
  const token = "p".repeat(43);
  const request = (view, target, key = token) => new Request(
    `https://fixture.test/api/agent/pepper/operations?view=${view}`,
    { headers: { Authorization: `Bearer ${key}`, ...(target ? { "x-pepper-lookup": encodeURIComponent(target) } : {}) } }
  );
  try {
    process.env.COMMAND_CENTER_PEPPER_TOKEN = token;
    delete process.env.PEPPER_OPERATIONS_READS_ENABLED;
    assert.equal((await GET(request("leads"))).status, 503);
    assert.equal((await GET(request("leads", undefined, "w".repeat(43)))).status, 401);
    process.env.PEPPER_OPERATIONS_READS_ENABLED = "true";
    process.env.GOOGLE_SPREADSHEET_ID = "isolated-operations";
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: "fixture@example.test", private_key: privateKey.export({ type: "pkcs8", format: "pem" })
    });
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com")) {
        const jwt = new URLSearchParams(String(init.body)).get("assertion");
        assert.equal(JSON.parse(Buffer.from(jwt.split(".")[1], "base64url")).scope, "https://www.googleapis.com/auth/spreadsheets.readonly");
        return Response.json({ access_token: "fixture", expires_in: 3600 });
      }
      assert.match(url, /\/spreadsheets\/isolated-operations\//);
      assert.equal(init.method ?? "GET", "GET");
      return Response.json({ values: url.endsWith("!1:1")
        ? [["Unique ID", "Status", "Name", "Source", "Email"]]
        : [
          ["r-1", "Pending Approval", "Request Fixture", "Website", "request@example.test"],
          ["l-1", "Lead", "Hugo One", "Owner Portal", "one@example.test"],
          ["l-2", "Lead", "Hugo Two", "Owner Portal", "two@example.test"],
          ["j-1", "In Progress", "Job Fixture", "Owner Portal", "job@example.test"]
        ] });
    };
    const read = async (view, target) => {
      const response = await GET(request(view, target));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      return response.json();
    };
    assert.deepEqual((await read("requests")).records.map(record => record.id), ["r-1"]);
    assert.deepEqual((await read("jobs")).records.map(record => record.id), ["j-1"]);
    const matching = await read("leads", "Hugo");
    assert.equal(matching.count, 2);
    assert(matching.records.every(record => !("email" in record)));
    assert.equal((await read("leads", "l-1")).records[0].email, "one@example.test");
    assert.equal((await GET(request("admin"))).status, 400);
  } finally {
    globalThis.fetch = savedFetch;
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  }
});

test("manual conversion supports an optional Pacific arrival window", () => {
  const now = new Date("2026-12-10T01:00:00Z");
  assert.deepEqual(validateManualSchedule({ date: "2026-12-09", start: "13:00", end: "15:00" }, now),
    { "Confirmed Date": "2026-12-09", "Confirmed Time": "1:00 PM – 3:00 PM" });
  assert.equal(validateManualSchedule({ date: "2026-12-09", start: "15:00", end: "13:00" }, now), null);
  assert.equal(validateManualSchedule({ date: "2026-12-08", start: "13:00", end: "15:00" }, now), null);
});

test("signed create-convert resumes a partial result, verifies schedule, and does not duplicate the lead", async () => {
  const environment = { ...process.env };
  const originalFetch = globalThis.fetch;
  const headers = [...REQUIRED_SHEET_COLUMNS];
  const data = [];
  const history = [];
  const receipts = new Set();
  const token = "p".repeat(43);
  const secret = "a".repeat(43);
  let blockConversion = true;
  try {
    Object.assign(process.env, { COMMAND_CENTER_PEPPER_TOKEN: token, COMMAND_CENTER_PEPPER_APPROVAL_SECRET: secret,
      COMMAND_CENTER_PEPPER_TELEGRAM_OWNER_ID: "7", COMMAND_CENTER_PEPPER_WRITES_ENABLED: "true",
      PEPPER_OPERATIONS_READS_ENABLED: "true", PEPPER_OPERATIONS_WRITES_ENABLED: "true",
      GOOGLE_SPREADSHEET_ID: "pepper-write-fixture", GOOGLE_SHEET_TAB: "Open Leads",
      HISTORICAL_SPREADSHEET_ID: "pepper-history-fixture", HISTORICAL_SHEET_TAB: "Sheet1", VERCEL_ENV: "production" });
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "writes@example.test",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }) });
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "fixture-write", expires_in: 3600 });
      assert.match(url, /pepper-(?:write|history)-fixture/);
      const historical = url.includes("pepper-history-fixture");
      if (url.endsWith("!1:1")) return Response.json({ values: [historical ? ["Date", "Amount", "Owner", "Project Costs", "Net Profit", "ROI", "Notes"] : headers] });
      if (url.endsWith("!A2:ZZ")) return Response.json({ values: data });
      if (url.includes("?fields=")) return Response.json({
        sheets: [{ properties: { sheetId: 2, title: historical ? "Sheet1" : "Open Leads" } }],
        namedRanges: [...receipts].map(namedRangeId => ({ namedRangeId }))
      });
      assert(url.endsWith(":batchUpdate"));
      const { requests } = JSON.parse(init.body);
      const keys = requests.flatMap(row => row.addNamedRange ? [row.addNamedRange.namedRange.namedRangeId] : []);
      if (keys.some(key => receipts.has(key)) || (blockConversion && requests.some(row => row.updateCells)))
        return Response.json({}, { status: 409 });
      keys.forEach(key => receipts.add(key));
      const value = cell => cell.userEnteredValue.stringValue ?? String(cell.userEnteredValue.numberValue);
      for (const row of requests) {
        if (row.appendCells) (historical ? history : data).push(row.appendCells.rows[0].values.map(value));
        if (row.updateCells) {
          const { rowIndex, columnIndex } = row.updateCells.start;
          data[rowIndex - 1][columnIndex] = value(row.updateCells.rows[0].values[0]);
        }
      }
      return Response.json({});
    };
    const action = { kind: "create-convert", fields: { name: "hugo fixture", opportunityInfo: "Isolated fixture" },
      approvedAmount: "240", schedule: { date: "2099-12-09", start: "13:00", end: "15:00" } };
    const sign = (owner = "7", age = 1000, approvalId = randomUUID(), operation = action, revision = null, telegramUpdateId = 9) => {
      const payload = Buffer.from(JSON.stringify({ audience: "whs-pepper-owner-operations-v1", action: operation,
        revision, approvalId, issuedAt: Date.now() - age, telegramUpdateId, telegramOwnerId: owner })).toString("base64url");
      return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
    };
    const issue = (ticket, bearer = token) => POST(new Request("https://fixture.test/api/agent/pepper/operations", {
      method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" }, body: JSON.stringify({ ticket })
    }));
    assert.equal((await issue(sign(), "x".repeat(43))).status, 401);
    assert.equal((await issue(sign("8"))).status, 403);
    assert.equal((await issue(sign("7", 600_000))).status, 403);
    const ticket = sign();
    const partial = await (await issue(ticket)).json();
    assert.equal(partial.outcome, "lead-created");
    assert.equal(data.length, 1);
    blockConversion = false;
    const converted = await (await issue(ticket)).json();
    assert.equal(converted.outcome, "committed");
    assert.equal(converted.leadId, partial.leadId);
    assert.equal(converted.arrivalWindow, "1:00 PM – 3:00 PM");
    assert.equal(data[0][headers.indexOf("Name")], "Hugo Fixture");
    assert.deepEqual(await (await issue(ticket)).json(), converted);
    assert.equal((await issue(sign())).status, 409);
    assert.equal(data.length, 1);
    const reply = await GET(new Request("https://fixture.test/api/agent/pepper/operations?view=jobs", {
      headers: { Authorization: `Bearer ${token}`, "x-pepper-lookup": converted.leadId }
    }));
    const active = (await reply.json()).records[0];
    const close = { kind: "complete", leadId: active.id, finalAmount: "250", projectCosts: "80", owner: "TRISTAN", notes: "Fixture complete" };
    const closeTicket = sign("7", 1000, randomUUID(), close, active.revision, 10);
    const completed = await (await issue(closeTicket)).json();
    assert.equal(completed.status, "Completed");
    assert.deepEqual(await (await issue(closeTicket)).json(), completed);
    assert.equal(history.length, 1);
    assert.deepEqual(history[0].slice(1, 5), ["250", "Tristan", "80", "170"]);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
    Object.assign(process.env, environment);
  }
});
