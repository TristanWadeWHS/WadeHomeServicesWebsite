import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { GET, POST } from "../app/api/agent/pepper/command-center/route.ts";
import { HEADERS } from "../app/lib/command-center/model.ts";

test("opens only the scoped read path, separates 503 stages, and never submits a Sheets write", async () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  const token = "t".repeat(43);
  const url = "https://www.wadehomeservices.com/api/agent/pepper/command-center";
  const request = (key) => new Request(url, { headers: key ? { authorization: `Bearer ${key}` } : {} });
  try {
    delete process.env.COMMAND_CENTER_PEPPER_TOKEN;
    assert.equal((await (await GET(request())).json()).code, "pepper_token_unconfigured");
    process.env.COMMAND_CENTER_PEPPER_TOKEN = token;
    delete process.env.COMMAND_CENTER_PEPPER_WRITES_ENABLED;
    assert.equal((await POST(request(token))).status, 503);
    assert.equal((await GET(request())).status, 401);
    assert.equal((await GET(request("x".repeat(43)))).status, 401);
    process.env.COMMAND_CENTER_SPREADSHEET_ID = "pepper-fixture";
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({client_email:"fixture@example.test", private_key:privateKey.export({type:"pkcs8",format:"pem"})});
    let metadataOk = false;
    globalThis.fetch = async (input, init) => {
      const address = String(input);
      if (address.includes("oauth2.googleapis.com")) {
        const assertion = new URLSearchParams(String(init.body)).get("assertion");
        assert.equal(JSON.parse(Buffer.from(assertion.split(".")[1], "base64url")).scope, "https://www.googleapis.com/auth/spreadsheets.readonly");
        return Response.json({access_token:"fixture-google-token", expires_in:3600});
      }
      assert.match(address, /sheets\.googleapis\.com\/v4\/spreadsheets\/pepper-fixture/);
      assert.equal(init.method, "GET");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-google-token");
      if (address.includes("?fields=")) return Response.json({sheets:metadataOk ? [{properties:{title:"Notes History",gridProperties:{columnCount:14}}}] : []});
      assert.match(decodeURIComponent(address), /'Notes History'!A:N/);
      return Response.json({values:[HEADERS,["fixture-id","","Fixture client","","Original","","General","Normal","No","","Noted"]]});
    };
    assert.equal((await (await GET(request(token))).json()).code, "worksheet_metadata");
    metadataOk = true;
    const output = await GET(request(token));
    assert.equal(output.status, 200);
    assert.equal(output.headers.get("cache-control"), "no-store");
    const payload = await output.json();
    assert.equal(payload.notes[0].clientName, "Fixture client");
    assert.match(payload.notes[0].revision, /^[a-f0-9]{64}$/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  }
});
