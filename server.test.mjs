import test from "node:test";
import assert from "node:assert/strict";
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

test("Copilot starts a repository task with a user token", async () => {
  const restore = setEnv({ GITHUB_USER_TOKEN: "test-github-token", COPILOT_REPOSITORY: "owner/repository" });
  let request;
  try {
    const result = await startCopilotTask("Create a storyboard", async (url, options) => {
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
