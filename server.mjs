import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const maxBodyBytes = 64 * 1024;
const providers = new Set(["runway", "pika", "luma"]);
const videoTaskIds = new Map();

export class IntegrationError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

function configuredStatus() {
  return {
    providers: {
      runway: Boolean(process.env.RUNWAY_API_KEY),
      pika: Boolean(process.env.PIKA_API_KEY),
      luma: Boolean(process.env.LUMA_API_KEY),
    },
    agents: {
      openai: Boolean(process.env.OPENAI_API_KEY),
      copilot: Boolean(process.env.GITHUB_USER_TOKEN && process.env.COPILOT_REPOSITORY),
    },
  };
}

function requireSetting(name, description) {
  const value = process.env[name]?.trim();
  if (!value) throw new IntegrationError(`أضف ${name} إلى ملف .env لتفعيل ${description}.`, 503);
  return value;
}

async function requestJson(fetchImpl, provider, url, options) {
  let response;
  try {
    response = await fetchImpl(url, {
      ...options,
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new IntegrationError(`تعذر الاتصال بخدمة ${provider}. تحقق من الشبكة وحاول مجددًا.`, 502);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new IntegrationError(`أعادت خدمة ${provider} استجابة غير مفهومة.`, 502);
  }
  if (!response.ok) {
    throw new IntegrationError(`رفضت خدمة ${provider} الطلب (HTTP ${response.status}). تحقق من المفتاح وإعدادات الحساب.`, 502);
  }
  return payload;
}

function aspectRatio(videoType) {
  return videoType === "فيديو قصير" ? "9:16" : "16:9";
}

const qualityOptions = {
  runway: ["auto"],
  pika: ["480p", "768p", "1080p", "2k", "4k"],
  luma: ["540p", "720p", "1080p", "4k"],
};

export async function createVideoGeneration(provider, prompt, videoType, duration = "5", quality, fetchImpl = fetch) {
  if (!providers.has(provider)) throw new IntegrationError("مزود الفيديو غير معروف.", 400);
  if (typeof prompt !== "string" || prompt.trim().length < 3 || prompt.length > 8000) {
    throw new IntegrationError("اكتب وصفًا من 3 إلى 8000 حرف.", 400);
  }
  if (!["5", "9"].includes(String(duration))) {
    throw new IntegrationError("المدة المتاحة حاليًا 5 أو 9 ثوانٍ.", 400);
  }
  const selectedQuality = quality ?? (provider === "pika" ? "768p" : provider === "luma" ? "720p" : "auto");
  if (!qualityOptions[provider].includes(selectedQuality)) {
    throw new IntegrationError("درجة الجودة غير مدعومة لدى هذا المزوّد.", 400);
  }

  const ratio = aspectRatio(videoType);
  let url;
  let headers;
  let body;

  if (provider === "runway") {
    url = "https://api.dev.runwayml.com/v1/text_to_video";
    headers = {
      Authorization: `Bearer ${requireSetting("RUNWAY_API_KEY", "Runway")}`,
      "X-Runway-Version": "2024-11-06",
    };
    body = {
      model: "gen4.5",
      promptText: prompt.trim(),
      ratio: ratio === "9:16" ? "720:1280" : "1280:720",
      duration: Number(duration),
    };
  } else if (provider === "luma") {
    url = "https://api.lumalabs.ai/dream-machine/v1/generations";
    headers = { Authorization: `Bearer ${requireSetting("LUMA_API_KEY", "Luma")}` };
    body = { prompt: prompt.trim(), model: "ray-2", aspect_ratio: ratio, duration: `${duration}s`, resolution: selectedQuality };
  } else {
    url = "https://api.dev.pika.art/v1/media/pika/pika-h3-flex/text-to-video";
    headers = { "X-API-Key": requireSetting("PIKA_API_KEY", "Pika") };
    body = { prompt: prompt.trim(), aspect_ratio: ratio, duration: Number(duration), resolution: selectedQuality };
  }

  const payload = await requestJson(fetchImpl, provider, url, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (typeof payload.id !== "string" || !payload.id) {
    throw new IntegrationError(`لم تُرجع خدمة ${provider} رقم مهمة صالحًا.`, 502);
  }
  videoTaskIds.set(payload.id, provider);
  return { provider, id: payload.id, status: payload.status ?? "queued" };
}

export async function getVideoTask(provider, id, fetchImpl = fetch) {
  if (!providers.has(provider)) throw new IntegrationError("مزود الفيديو غير معروف.", 400);
  if (typeof id !== "string" || !id || id.length > 200) throw new IntegrationError("رقم المهمة غير صالح.", 400);

  const encodedId = encodeURIComponent(id);
  let url;
  let headers;
  if (provider === "runway") {
    url = `https://api.dev.runwayml.com/v1/tasks/${encodedId}`;
    headers = {
      Authorization: `Bearer ${requireSetting("RUNWAY_API_KEY", "Runway")}`,
      "X-Runway-Version": "2024-11-06",
    };
  } else if (provider === "luma") {
    url = `https://api.lumalabs.ai/dream-machine/v1/generations/${encodedId}`;
    headers = { Authorization: `Bearer ${requireSetting("LUMA_API_KEY", "Luma")}` };
  } else {
    url = `https://api.dev.pika.art/v1/media/jobs/${encodedId}`;
    headers = { "X-API-Key": requireSetting("PIKA_API_KEY", "Pika") };
  }

  const payload = await requestJson(fetchImpl, provider, url, { headers });
  const output = payload.output;
  const candidateUrl = typeof output === "string"
    ? output
    : Array.isArray(output)
      ? output.find((item) => typeof item === "string")
      : payload.assets?.video ?? output?.video?.url ?? output?.video_url;
  const videoUrl = typeof candidateUrl === "string" && candidateUrl.startsWith("https://")
    ? candidateUrl
    : null;
  return {
    provider,
    id,
    status: payload.status ?? payload.state ?? "processing",
    videoUrl,
    error: payload.failure_reason ?? payload.error?.message ?? null,
  };
}

export async function improvePrompt(prompt, videoType, fetchImpl = fetch) {
  const key = requireSetting("OPENAI_API_KEY", "وكيل الذكاء الاصطناعي");
  if (typeof prompt !== "string" || prompt.trim().length < 3 || prompt.length > 8000) {
    throw new IntegrationError("اكتب وصفًا من 3 إلى 8000 حرف.", 400);
  }
  const payload = await requestJson(fetchImpl, "وكيل الذكاء الاصطناعي", "https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini",
      messages: [
        { role: "system", content: "Rewrite the user's idea as a concise, vivid video-generation prompt. Keep the requested language and do not add commentary." },
        { role: "user", content: `Video type: ${String(videoType).slice(0, 60)}\nIdea: ${prompt.trim()}` },
      ],
      temperature: 0.7,
    }),
  });
  const text = payload.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) {
    throw new IntegrationError("لم يُرجع الوكيل وصفًا محسّنًا.", 502);
  }
  return { prompt: text.trim() };
}

export async function startCopilotTask(prompt, fetchImpl = fetch) {
  const token = requireSetting("GITHUB_USER_TOKEN", "وكيل GitHub Copilot");
  const repository = requireSetting("COPILOT_REPOSITORY", "وكيل GitHub Copilot");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new IntegrationError("يجب أن يكون COPILOT_REPOSITORY بصيغة owner/repository.", 500);
  }
  if (typeof prompt !== "string" || prompt.trim().length < 3 || prompt.length > 8000) {
    throw new IntegrationError("اكتب وصفًا من 3 إلى 8000 حرف.", 400);
  }
  const [owner, repo] = repository.split("/");
  const payload = await requestJson(fetchImpl, "GitHub Copilot", `https://api.github.com/agents/repos/${owner}/${repo}/tasks`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ prompt: prompt.trim(), base_ref: "main" }),
  });
  return { id: payload.id ?? payload.task_id ?? null, state: payload.state ?? "queued" };
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(payload));
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new IntegrationError("حجم الطلب أكبر من المسموح.", 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new IntegrationError("بيانات الطلب غير صالحة.", 400);
  }
}

function originIsLocal(request) {
  const origin = request.headers.origin;
  return !origin || origin === `http://${request.headers.host}`;
}

const staticFiles = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
]);

export function createAppServer() {
  return createServer(async (request, response) => {
    response.setHeader("Content-Security-Policy", "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    response.setHeader("Referrer-Policy", "no-referrer");
    const url = new URL(request.url, "http://127.0.0.1");

    try {
      if (request.method === "GET" && url.pathname === "/api/status") {
        return sendJson(response, 200, configuredStatus());
      }
      if (request.method === "GET" && url.pathname === "/favicon.ico") {
        response.writeHead(204, { "Cache-Control": "no-store" });
        return response.end();
      }

      if (request.method === "POST") {
        if (!originIsLocal(request)) throw new IntegrationError("تم رفض الطلب من مصدر غير محلي.", 403);
        const body = await readJson(request);
        if (url.pathname === "/api/video") {
          const task = await createVideoGeneration(body.provider, body.prompt, body.videoType, body.duration, body.quality);
          return sendJson(response, 202, task);
        }
        if (url.pathname === "/api/agent/prompt") {
          return sendJson(response, 200, await improvePrompt(body.prompt, body.videoType));
        }
        if (url.pathname === "/api/agent/copilot") {
          return sendJson(response, 202, await startCopilotTask(body.prompt));
        }
      }

      if (request.method === "GET" && url.pathname === "/api/task") {
        const provider = url.searchParams.get("provider");
        const id = url.searchParams.get("id");
        if (videoTaskIds.get(id) !== provider) {
          throw new IntegrationError("المهمة غير موجودة في جلسة الخادم هذه.", 404);
        }
        return sendJson(response, 200, await getVideoTask(provider, id));
      }

      if (request.method === "GET" && staticFiles.has(url.pathname)) {
        const [file, contentType] = staticFiles.get(url.pathname);
        const content = await readFile(join(root, file));
        response.writeHead(200, {
          "Content-Type": contentType,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        return response.end(content);
      }

      return sendJson(response, 404, { error: "المسار غير موجود." });
    } catch (error) {
      const status = error instanceof IntegrationError ? error.status : 500;
      if (!(error instanceof IntegrationError)) console.error("Request failed:", error.message);
      return sendJson(response, status, { error: error.message || "حدث خطأ داخلي." });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid TCP port.");
  createAppServer().listen(port, "127.0.0.1", () => {
    console.log(`استوديو يعمل محليًا: http://127.0.0.1:${port}`);
  });
}
