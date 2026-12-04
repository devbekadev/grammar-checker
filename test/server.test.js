const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createServer, loadEnvFile } = require("../server");

test("loads local .env values without overriding shell environment values", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cleartype-env-"));
  const envFile = path.join(tempDir, ".env");
  const localName = `CLEARTYPE_LOCAL_ENV_${process.pid}`;
  const shellName = `CLEARTYPE_SHELL_ENV_${process.pid}`;
  process.env[shellName] = "shell-value";

  try {
    fs.writeFileSync(envFile, `${localName}=local-value\n${shellName}=file-value\n`);
    loadEnvFile(envFile);
    assert.equal(process.env[localName], "local-value");
    assert.equal(process.env[shellName], "shell-value");
  } finally {
    delete process.env[localName];
    delete process.env[shellName];
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

async function withServer(options, run) {
  const server = createServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function openRouterResponse(result, status = 200) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(result) } }],
    }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

test("serves the app with security headers and a health endpoint", async () => {
  await withServer({}, async (baseUrl) => {
    const page = await fetch(baseUrl);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /ClearType/);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.match(page.headers.get("content-security-policy"), /connect-src 'self'/);

    const health = await fetch(`${baseUrl}/health`);
    assert.deepEqual(await health.json(), { ok: true });
  });
});

test("checks grammar through OpenRouter without exposing the key to the page", async () => {
  let receivedPayload;
  await withServer({
    apiKey: "test-only-key",
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
      assert.equal(init.headers.Authorization, "Bearer test-only-key");
      receivedPayload = JSON.parse(init.body);
      return openRouterResponse({
        correctedText: "This is a test.",
        issues: [{ original: "This are", correction: "This is", explanation: "Use the singular verb." }],
      });
    },
  }, async (baseUrl) => {
    const page = await fetch(baseUrl);
    assert.doesNotMatch(await page.text(), /test-only-key/);

    const response = await fetch(`${baseUrl}/api/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "This are a test.", mode: "professional" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      correctedText: "This is a test.",
      issues: [{ original: "This are", correction: "This is", explanation: "Use the singular verb." }],
    });
    assert.equal(receivedPayload.model, "openai/gpt-4o-mini");
    assert.match(receivedPayload.messages[0].content, /professional/);
    assert.equal(receivedPayload.messages[1].content, "This are a test.");
  });
});

test("rejects malformed, empty, oversized, and unsupported requests", async () => {
  await withServer({ apiKey: "test-only-key" }, async (baseUrl) => {
    const cases = [
      { body: "{", status: 400 },
      { body: JSON.stringify({ text: "  " }), status: 400 },
      { body: JSON.stringify({ text: "some text", mode: "invented" }), status: 400 },
      { body: JSON.stringify({ text: "some text", mode: null }), status: 400 },
      { body: JSON.stringify({ text: "some text", mode: { toString: "invalid" } }), status: 400 },
      { body: JSON.stringify({ text: "x".repeat(10001) }), status: 400 },
    ];

    for (const item of cases) {
      const response = await fetch(`${baseUrl}/api/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: item.body,
      });
      assert.equal(response.status, item.status);
      assert.equal(typeof (await response.json()).error, "string");
    }

    const oversizedBody = await fetch(`${baseUrl}/api/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "x".repeat(150000) }),
    });
    assert.equal(oversizedBody.status, 413);

    const wrongContentType = await fetch(`${baseUrl}/api/check`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "text",
    });
    assert.equal(wrongContentType.status, 415);

    const wrongMethod = await fetch(`${baseUrl}/api/check`);
    assert.equal(wrongMethod.status, 405);

    const missingRoute = await fetch(`${baseUrl}/not-found`);
    assert.equal(missingRoute.status, 404);
  });
});

test("returns a clear configuration error when the API key is missing", async () => {
  for (const apiKey of ["", "replace_with_your_rotated_key"]) {
    await withServer({ apiKey }, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "A sentence." }),
      });
      assert.equal(response.status, 503);
      assert.match((await response.json()).error, /OPENROUTER_API_KEY/);
    });
  }
});

test("reports invalid upstream response data instead of returning success-shaped output", async () => {
  await withServer({
    apiKey: "test-only-key",
    fetchImpl: async () => openRouterResponse(null),
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Fine." }),
    });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /expected format/);
  });
});

test("limits the number of checks per client", async () => {
  await withServer({
    apiKey: "test-only-key",
    rateLimit: 1,
    fetchImpl: async () => openRouterResponse({ correctedText: "Fine.", issues: [] }),
  }, async (baseUrl) => {
    const sendCheck = () => fetch(`${baseUrl}/api/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Fine." }),
    });

    assert.equal((await sendCheck()).status, 200);
    const limited = await sendCheck();
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.has("retry-after"));
  });
});
