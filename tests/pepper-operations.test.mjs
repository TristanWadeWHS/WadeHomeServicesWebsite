import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { GET } from "../app/api/agent/pepper/operations/route.ts";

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
