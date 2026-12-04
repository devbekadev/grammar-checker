const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const maxBodyBytes = 100 * 1024;
const maxTextLength = 10000;
const defaultRateLimit = 30;
const rateWindowMs = 60 * 1000;
const modes = {
  proofread:
    "Only correct grammar, spelling, and punctuation. Avoid changing the writer's style or wording.",
  professional:
    "Correct grammar, spelling, and punctuation, and make the writing polished and professional. Preserve its meaning and avoid adding facts.",
  friendly:
    "Correct grammar, spelling, and punctuation, and make the writing warm and natural. Preserve its meaning and avoid adding facts.",
  concise:
    "Correct grammar, spelling, and punctuation, and make the writing more concise without losing important meaning or details.",
};

function sendJson(response, statusCode, data) {
  if (response.headersSent) return;
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(data));
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.statusCode = 400;
    throw error;
  }
}

async function checkGrammar(text, mode, { apiKey, model, appUrl, fetchImpl, port }) {
  const configuredApiKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!configuredApiKey || configuredApiKey === "replace_with_your_rotated_key") {
    const error = new Error("Set OPENROUTER_API_KEY on the server to enable grammar checks.");
    error.statusCode = 503;
    throw error;
  }

  const response = await fetchImpl("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${configuredApiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": appUrl || `http://localhost:${port}`,
      "X-Title": "ClearType Grammar Checker",
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content:
            `You are a careful writing editor. ${modes[mode]} Return a JSON object with exactly these fields: correctedText (string) and issues (array). Each issue must have original (string), correction (string), and explanation (string). If no issues are found, return the original text unchanged and an empty issues array. Do not include markdown or any additional fields.`,
        },
        { role: "user", content: text },
      ],
      response_format: { type: "json_object" },
    }),
    signal: AbortSignal.timeout(30000),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = data && data.error && data.error.message;
    throw new Error(message || `OpenRouter returned HTTP ${response.status}.`);
  }

  const content = data && data.choices && data.choices[0] &&
    data.choices[0].message && data.choices[0].message.content;
  if (typeof content !== "string") {
    throw new Error("OpenRouter returned an unexpected response.");
  }

  let result;
  try {
    result = JSON.parse(content);
  } catch {
    throw new Error("The AI response was not valid JSON. Please try again.");
  }

  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    typeof result.correctedText !== "string" ||
    result.correctedText.length > maxBodyBytes ||
    !Array.isArray(result.issues) ||
    result.issues.length > 100 ||
    !result.issues.every(
      (issue) =>
        issue &&
        typeof issue.original === "string" &&
        typeof issue.correction === "string" &&
        typeof issue.explanation === "string",
    )
  ) {
    throw new Error("The AI response did not match the expected format. Please try again.");
  }

  return {
    correctedText: result.correctedText,
    issues: result.issues,
  };
}

function loadEnvFile(filePath = path.join(__dirname, ".env")) {
  let contents;
  try {
    contents = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }

  for (const [index, line] of contents.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) {
      throw new Error(`Invalid .env entry on line ${index + 1}.`);
    }

    const [, name] = match;
    if (Object.hasOwn(process.env, name)) continue;

    let value = match[2].trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      if (value.length < 2 || value.at(-1) !== value[0]) {
        throw new Error(`Invalid .env value on line ${index + 1}.`);
      }
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "").trimEnd();
    }
    process.env[name] = value;
  }
}

function createServer(options = {}) {
  const port = Number(options.port || process.env.PORT) || 3000;
  const apiKey = options.apiKey === undefined ? process.env.OPENROUTER_API_KEY : options.apiKey;
  const model = options.model || process.env.OPENROUTER_MODEL || "openai/gpt-4o-mini";
  const appUrl = options.appUrl || process.env.APP_URL;
  const fetchImpl = options.fetchImpl || fetch;
  const rateLimit = options.rateLimit || defaultRateLimit;
  const requestsByIp = new Map();

  async function handleRequest(request, response) {
    let pathname;
    try {
      pathname = new URL(request.url, "http://localhost").pathname;
    } catch {
      sendJson(response, 400, { error: "Invalid request URL." });
      return;
    }

    if (request.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = fs.readFileSync(path.join(__dirname, "index.html"));
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "Content-Security-Policy":
          "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'",
      });
      response.end(html);
      return;
    }

    if (request.method === "GET" && pathname === "/health") {
      sendJson(response, 200, { ok: true });
      return;
    }

    if (pathname !== "/api/check") {
      sendJson(response, 404, { error: "Not found." });
      return;
    }
    if (request.method !== "POST") {
      sendJson(response, 405, { error: "Use POST to check text." });
      return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) {
      sendJson(response, 415, { error: "Content-Type must be application/json." });
      return;
    }

    try {
      const body = await readJsonBody(request);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        sendJson(response, 400, { error: "Request body must be a JSON object." });
        return;
      }
      if (typeof body.text !== "string" || !body.text.trim()) {
        sendJson(response, 400, { error: "Enter some text to check." });
        return;
      }
      if (body.text.length > maxTextLength) {
        sendJson(response, 400, { error: `Text must be ${maxTextLength.toLocaleString()} characters or fewer.` });
        return;
      }

      const mode = body.mode === undefined ? "proofread" : body.mode;
      if (typeof mode !== "string" || !Object.hasOwn(modes, mode)) {
        sendJson(response, 400, { error: "Choose a supported writing style." });
        return;
      }

      const now = Date.now();
      for (const [ip, entry] of requestsByIp) {
        if (entry.expiresAt <= now) requestsByIp.delete(ip);
      }
      const clientIp = request.socket.remoteAddress || "unknown";
      const current = requestsByIp.get(clientIp);
      if (current && current.expiresAt > now && current.count >= rateLimit) {
        response.setHeader("Retry-After", Math.ceil((current.expiresAt - now) / 1000));
        sendJson(response, 429, { error: "Too many checks. Please wait a moment and try again." });
        return;
      }
      requestsByIp.set(
        clientIp,
        current && current.expiresAt > now
          ? { count: current.count + 1, expiresAt: current.expiresAt }
          : { count: 1, expiresAt: now + rateWindowMs },
      );

      sendJson(
        response,
        200,
        await checkGrammar(body.text, mode, { apiKey, model, appUrl, fetchImpl, port }),
      );
    } catch (error) {
      const statusCode = error.statusCode || (error.name === "TimeoutError" ? 504 : 502);
      sendJson(response, statusCode, { error: error.message || "Grammar check failed." });
    }
  }

  const server = http.createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      sendJson(response, 500, { error: error.message || "An unexpected server error occurred." });
    });
  });

  return server;
}

if (require.main === module) {
  loadEnvFile();
  const port = Number(process.env.PORT) || 3000;
  createServer({ port }).listen(port, () => {
    console.log(`ClearType is running at http://localhost:${port}`);
  });
}

module.exports = { createServer, loadEnvFile };
