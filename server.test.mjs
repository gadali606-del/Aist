import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createAppServer, createVideoGeneration, getVideoTask, improvePrompt, startCopilotTask } from "./server.mjs";

function setEnv(values) {
  const previous = new Map();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

test("Runway creates a portrait video using server-side credentials", async () => {
  const restore = setEnv({ RUNWAY_API_KEY: "test-runway-key" });
  let request;
  try {
    const result = await createVideoGeneration("runway", "A sunrise", "فيديو قصير", "9", "auto", async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return jsonResponse({ id: "runway-task" });
    });
    assert.equal(request.url, "https://api.dev.runwayml.com/v1/text_to_video");
    assert.equal(request.options.headers.Authorization, "Bearer test-runway-key");
    assert.equal(request.body.ratio, "720:1280");
    assert.equal(request.body.duration, 9);
    assert.equal(result.id, "runway-task");
  } finally {
    restore();
  }
});

test("Pika uses its API key header and returns a task identifier", async () => {
  const restore = setEnv({ PIKA_API_KEY: "test-pika-key" });
  let request;
  try {
    const result = await createVideoGeneration("pika", "A paper boat", "إعلان", "9", "4k", async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return jsonResponse({ id: "pika-task", status: "queued" });
    });
    assert.equal(request.url, "https://api.dev.pika.art/v1/media/pika/pika-h3-flex/text-to-video");
    assert.equal(request.options.headers["X-API-Key"], "test-pika-key");
    assert.equal(request.body.prompt, "A paper boat");
    assert.equal(request.body.duration, 9);
    assert.equal(request.body.resolution, "4k");
    assert.equal(result.status, "queued");
  } finally {
    restore();
  }
});

test("Luma sends its supported duration and selected resolution", async () => {
  const restore = setEnv({ LUMA_API_KEY: "test-luma-key" });
  let request;
  try {
    await createVideoGeneration("luma", "A quiet forest", "إعلان", "9", "1080p", async (url, options) => {
      request = { url, body: JSON.parse(options.body) };
      return jsonResponse({ id: "luma-generation" });
    });
    assert.equal(request.body.duration, "9s");
    assert.equal(request.body.resolution, "1080p");
  } finally {
    restore();
  }
});

test("unsupported durations and provider quality choices are rejected", async () => {
  await assert.rejects(createVideoGeneration("pika", "A boat", "إعلان", "3"), /5 أو 9/);
  await assert.rejects(createVideoGeneration("luma", "A boat", "إعلان", "5", "2k"), /غير مدعومة/);
});

test("Luma task polling returns the generated video URL", async () => {
  const restore = setEnv({ LUMA_API_KEY: "test-luma-key" });
  let request;
  try {
    const result = await getVideoTask("luma", "luma-task", async (url, options) => {
      request = { url, options };
      return jsonResponse({ id: "luma-task", status: "completed", assets: { video: "https://cdn.example/video.mp4" } });
    });
    assert.equal(request.url, "https://api.lumalabs.ai/dream-machine/v1/generations/luma-task");
    assert.equal(request.options.headers.Authorization, "Bearer test-luma-key");
    assert.equal(result.videoUrl, "https://cdn.example/video.mp4");
  } finally {
    restore();
  }
});

test("missing provider credentials fail before making a request", async () => {
  const restore = setEnv({ RUNWAY_API_KEY: "" });
  let called = false;
  try {
    await assert.rejects(
      createVideoGeneration("runway", "A sunrise", "إعلان", "5", "auto", async () => {
        called = true;
        return jsonResponse({});
      }),
      /RUNWAY_API_KEY/,
    );
    assert.equal(called, false);
  } finally {
    restore();
  }
});

test("Copilot starts a repository task with the authenticated user's token", async () => {
  const restore = setEnv({ COPILOT_REPOSITORY: "owner/repository" });
  let request;
  try {
    const result = await startCopilotTask("Create a storyboard", "test-github-token", async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return jsonResponse({ id: "copilot-task", state: "queued" });
    });
    assert.equal(request.url, "https://api.github.com/agents/repos/owner/repository/tasks");
    assert.equal(request.options.headers.Authorization, "Bearer test-github-token");
    assert.equal(request.body.prompt, "Create a storyboard");
    assert.equal(result.id, "copilot-task");
  } finally {
    restore();
  }
});

test("Copilot requires an authenticated user token", async () => {
  await assert.rejects(startCopilotTask("Create a storyboard"), /سجّل الدخول إلى GitHub/);
});

test("OpenAI agent returns generated prompt text", async () => {
  const restore = setEnv({ OPENAI_API_KEY: "test-openai-key", OPENAI_MODEL: "test-model" });
  let request;
  try {
    const result = await improvePrompt("A cat in a garden", "فيديو قصير", async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return jsonResponse({ choices: [{ message: { content: "A cinematic close-up of a cat in a sunlit garden." } }] });
    });
    assert.equal(request.url, "https://api.openai.com/v1/chat/completions");
    assert.equal(request.body.model, "test-model");
    assert.equal(result.prompt, "A cinematic close-up of a cat in a sunlit garden.");
  } finally {
    restore();
  }
});

test("local server serves the app and rejects cross-origin API writes", async (context) => {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;

  const page = await fetch(origin);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);

  const rejected = await fetch(`${origin}/api/video`, {
    method: "POST",
    headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "runway", prompt: "test", videoType: "إعلان" }),
  });
  assert.equal(rejected.status, 403);
});

test("GitHub OAuth allowlist protects the app and enforces the daily generation limit", async (context) => {
  const restore = setEnv({
    NODE_ENV: "",
    GITHUB_OAUTH_CLIENT_ID: "test-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "test-client-secret",
    ALLOWED_GITHUB_USERS: "gadali606-del",
    COPILOT_REPOSITORY: "gadali606-del/Aist",
    RUNWAY_API_KEY: "test-runway-key",
    PUBLIC_BASE_URL: "",
  });

  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  process.env.PUBLIC_BASE_URL = `http://127.0.0.1:${port}`;

  let generationCount = 0;
  let tokenRequest;
  const fetchImpl = async (url, options = {}) => {
    if (url === "https://github.com/login/oauth/access_token") {
      tokenRequest = JSON.parse(options.body);
      return jsonResponse({ access_token: "test-oauth-user-token" });
    }
    if (url === "https://api.github.com/user") {
      return jsonResponse({ id: 101, login: "gadali606-del" });
    }
    if (url === "https://api.dev.runwayml.com/v1/text_to_video") {
      generationCount += 1;
      return jsonResponse({ id: `runway-task-${generationCount}`, status: "queued" });
    }
    throw new Error(`Unexpected integration URL: ${url}`);
  };
  const server = createAppServer({ fetchImpl });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  context.after(() => {
    restore();
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  const origin = process.env.PUBLIC_BASE_URL;
  const unauthenticated = await fetch(`${origin}/api/status`);
  assert.equal(unauthenticated.status, 401);
  const protectedHome = await fetch(origin, { redirect: "manual" });
  assert.equal(protectedHome.status, 302);
  assert.equal(protectedHome.headers.get("location"), "/login");
  assert.equal((await fetch(`${origin}/login`)).status, 200);

  const authStart = await fetch(`${origin}/auth/github`, { redirect: "manual" });
  assert.equal(authStart.status, 302);
  const authorizationUrl = new URL(authStart.headers.get("location"));
  const state = authorizationUrl.searchParams.get("state");
  const stateCookie = authStart.headers.get("set-cookie").match(/oauth_state=([^;]+)/)[1];
  assert.equal(authorizationUrl.searchParams.get("scope"), "read:user repo");

  const callback = await fetch(`${origin}/auth/github/callback?code=one-time-code&state=${state}`, {
    headers: { Cookie: `oauth_state=${stateCookie}` },
    redirect: "manual",
  });
  assert.equal(callback.status, 302);
  assert.equal(tokenRequest.redirect_uri, `${origin}/auth/github/callback`);
  const sessionCookie = callback.headers.getSetCookie().find((cookie) => cookie.startsWith("studio_session="));
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, /SameSite=Lax/);
  const cookie = sessionCookie.match(/studio_session=([^;]+)/)[1];

  const statusResponse = await fetch(`${origin}/api/status`, { headers: { Cookie: `studio_session=${cookie}` } });
  const status = await statusResponse.json();
  assert.equal(status.user.login, "gadali606-del");
  assert.equal(status.dailyVideoRemaining, 20);

  for (let index = 0; index < 20; index += 1) {
    const generation = await fetch(`${origin}/api/video`, {
      method: "POST",
      headers: { Cookie: `studio_session=${cookie}`, Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "runway", prompt: "A quiet sunrise", duration: "5", quality: "auto" }),
    });
    assert.equal(generation.status, 202);
  }
  const overLimit = await fetch(`${origin}/api/video`, {
    method: "POST",
    headers: { Cookie: `studio_session=${cookie}`, Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "runway", prompt: "One more sunrise", duration: "5", quality: "auto" }),
  });
  assert.equal(overLimit.status, 429);
  assert.equal(generationCount, 20);

  const logout = await fetch(`${origin}/auth/logout`, {
    method: "POST",
    headers: { Cookie: `studio_session=${cookie}`, Origin: origin },
  });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${origin}/api/status`, { headers: { Cookie: `studio_session=${cookie}` } })).status, 401);
});

test("OAuth rejects GitHub accounts outside the configured allowlist", async (context) => {
  const restore = setEnv({
    NODE_ENV: "",
    GITHUB_OAUTH_CLIENT_ID: "test-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "test-client-secret",
    ALLOWED_GITHUB_USERS: "gadali606-del",
    PUBLIC_BASE_URL: "",
  });
  const fetchImpl = async (url) => {
    if (url === "https://github.com/login/oauth/access_token") return jsonResponse({ access_token: "not-allowed-token" });
    if (url === "https://api.github.com/user") return jsonResponse({ id: 202, login: "someone-else" });
    throw new Error(`Unexpected integration URL: ${url}`);
  };
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  process.env.PUBLIC_BASE_URL = `http://127.0.0.1:${port}`;
  const server = createAppServer({ fetchImpl });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  context.after(() => {
    restore();
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  const origin = process.env.PUBLIC_BASE_URL;
  const start = await fetch(`${origin}/auth/github`, { redirect: "manual" });
  const state = new URL(start.headers.get("location")).searchParams.get("state");
  const stateCookie = start.headers.get("set-cookie").match(/oauth_state=([^;]+)/)[1];
  const callback = await fetch(`${origin}/auth/github/callback?code=code&state=${state}`, {
    headers: { Cookie: `oauth_state=${stateCookie}` },
    redirect: "manual",
  });
  assert.equal(callback.status, 403);
  assert.match(await callback.text(), /غير مصرح له/);
});

test("production server refuses to start without OAuth restrictions", () => {
  const restore = setEnv({
    NODE_ENV: "production",
    GITHUB_OAUTH_CLIENT_ID: "",
    GITHUB_OAUTH_CLIENT_SECRET: "",
    ALLOWED_GITHUB_USERS: "",
    PUBLIC_BASE_URL: "",
  });
  try {
    assert.throws(() => createAppServer(), /requires GitHub OAuth and an account allowlist/);
  } finally {
    restore();
  }
});
