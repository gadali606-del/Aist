import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const maxBodyBytes = 64 * 1024;
const dailyVideoLimit = 20;
const sessionLifetimeMs = 8 * 60 * 60 * 1000;
const providers = new Set(["runway", "pika", "luma"]);
const videoTaskIds = new Map();
const sessions = new Map();
const oauthStates = new Map();
const videoUsage = new Map();

export class IntegrationError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

function authConfigured() {
  return Boolean(
    process.env.GITHUB_OAUTH_CLIENT_ID
    || process.env.GITHUB_OAUTH_CLIENT_SECRET
    || process.env.ALLOWED_GITHUB_USERS
    || process.env.PUBLIC_BASE_URL,
  );
}

function deploymentConfiguration() {
  const keys = [
    "GITHUB_OAUTH_CLIENT_ID",
    "GITHUB_OAUTH_CLIENT_SECRET",
    "ALLOWED_GITHUB_USERS",
    "PUBLIC_BASE_URL",
  ];
  const present = keys.filter((key) => process.env[key]?.trim());
  if (present.length > 0 && present.length !== keys.length) {
    throw new Error(`OAuth deployment requires all of: ${keys.join(", ")}.`);
  }
  if (process.env.NODE_ENV === "production" && present.length !== keys.length) {
    throw new Error("Production deployment requires GitHub OAuth and an account allowlist.");
  }
  if (present.length === 0) return null;

  const baseUrl = new URL(process.env.PUBLIC_BASE_URL);
  if (baseUrl.pathname !== "/" || baseUrl.search || baseUrl.hash
    || (baseUrl.protocol !== "https:" && baseUrl.hostname !== "127.0.0.1" && baseUrl.hostname !== "localhost")) {
    throw new Error("PUBLIC_BASE_URL must be an HTTPS origin (HTTP is allowed only on localhost).");
  }
  const allowedUsers = process.env.ALLOWED_GITHUB_USERS
    .split(",")
    .map((login) => login.trim().toLowerCase())
    .filter(Boolean);
  if (allowedUsers.length === 0) throw new Error("ALLOWED_GITHUB_USERS must contain at least one GitHub login.");
  return { baseUrl, allowedUsers };
}

function dailyUsage(login) {
  const today = new Date().toISOString().slice(0, 10);
  for (const key of videoUsage.keys()) {
    if (!key.startsWith(`${today}:`)) videoUsage.delete(key);
  }
  return videoUsage.get(`${today}:${login.toLowerCase()}`) ?? 0;
}

function recordVideoUsage(login) {
  const key = `${new Date().toISOString().slice(0, 10)}:${login.toLowerCase()}`;
  videoUsage.set(key, (videoUsage.get(key) ?? 0) + 1);
}

function configuredStatus(user) {
  const usage = dailyUsage(user.login);
  return {
    authEnabled: authConfigured(),
    user: { login: user.login },
    dailyVideoLimit,
    dailyVideoRemaining: Math.max(0, dailyVideoLimit - usage),
    providers: {
      runway: Boolean(process.env.RUNWAY_API_KEY),
      pika: Boolean(process.env.PIKA_API_KEY),
      luma: Boolean(process.env.LUMA_API_KEY),
    },
    agents: {
      openai: Boolean(process.env.OPENAI_API_KEY),
      copilot: Boolean(process.env.COPILOT_REPOSITORY && (user.login !== "local" || process.env.GITHUB_USER_TOKEN)),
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

function validateVideoRequest(provider, prompt, duration, quality) {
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
  requireSetting({ runway: "RUNWAY_API_KEY", pika: "PIKA_API_KEY", luma: "LUMA_API_KEY" }[provider], provider);
  return selectedQuality;
}

export async function createVideoGeneration(provider, prompt, videoType, duration = "5", quality, fetchImpl = fetch) {
  const selectedQuality = validateVideoRequest(provider, prompt, duration, quality);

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

export async function startCopilotTask(prompt, token, fetchImpl = fetch) {
  if (typeof token !== "string" || !token) {
    throw new IntegrationError("سجّل الدخول إلى GitHub قبل استخدام وكيل Copilot.", 401);
  }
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

function originIsAllowed(request, oauthConfig) {
  const origin = request.headers.origin;
  if (oauthConfig) return origin === oauthConfig.baseUrl.origin;
  return !origin || origin === `http://${request.headers.host}`;
}

function cookies(request) {
  const result = new Map();
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    result.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  return result;
}

function sessionCookie(value, maxAge, secure) {
  return `studio_session=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function stateCookie(value, maxAge, secure) {
  return `oauth_state=${value}; HttpOnly; SameSite=Lax; Path=/auth/github/callback; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function getSession(request, oauthConfig) {
  if (!oauthConfig) return { user: { id: "local", login: "local" }, accessToken: null };
  const id = cookies(request).get("studio_session");
  const session = id ? sessions.get(id) : null;
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(id);
    return null;
  }
  return session;
}

function redirect(response, location, headers = {}) {
  response.writeHead(302, { Location: location, "Cache-Control": "no-store", ...headers });
  response.end();
}

function sendPage(response, content) {
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(content);
}

async function exchangeGitHubCode(fetchImpl, code, clientId, clientSecret, redirectUri) {
  const tokenResponse = await requestJson(fetchImpl, "GitHub OAuth", "https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri }),
  });
  if (typeof tokenResponse.access_token !== "string" || !tokenResponse.access_token) {
    throw new IntegrationError("لم يكتمل تسجيل الدخول إلى GitHub.", 502);
  }
  const user = await requestJson(fetchImpl, "GitHub OAuth", "https://api.github.com/user", {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${tokenResponse.access_token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (typeof user.login !== "string" || !user.login || user.id == null) {
    throw new IntegrationError("تعذر التحقق من حساب GitHub.", 502);
  }
  return { accessToken: tokenResponse.access_token, user: { id: user.id, login: user.login } };
}

const staticFiles = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
]);

export function createAppServer({ fetchImpl = fetch } = {}) {
  const oauthConfig = deploymentConfiguration();
  const secureCookies = oauthConfig?.baseUrl.protocol === "https:";
  const loginPage = readFile(join(root, "login.html"), "utf8");

  return createServer(async (request, response) => {
    response.setHeader("Content-Security-Policy", "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (secureCookies) response.setHeader("Strict-Transport-Security", "max-age=31536000");
    const url = new URL(request.url, "http://127.0.0.1");

    try {
      if (request.method === "GET" && (url.pathname === "/login" || url.pathname === "/login.html")) {
        if (!oauthConfig) return redirect(response, "/");
        const session = getSession(request, oauthConfig);
        if (session) return redirect(response, "/");
        return sendPage(response, await loginPage);
      }

      if (request.method === "GET" && url.pathname === "/auth/github") {
        if (!oauthConfig) throw new IntegrationError("سجّل دخول GitHub OAuth في إعدادات الخادم أولًا.", 503);
        const state = randomUUID();
        for (const [candidate, expiresAt] of oauthStates) {
          if (expiresAt <= Date.now()) oauthStates.delete(candidate);
        }
        if (oauthStates.size >= 1000) throw new IntegrationError("محاولات تسجيل دخول كثيرة؛ حاول بعد قليل.", 429);
        oauthStates.set(state, Date.now() + 10 * 60 * 1000);
        const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
        authorizeUrl.searchParams.set("client_id", process.env.GITHUB_OAUTH_CLIENT_ID);
        authorizeUrl.searchParams.set("redirect_uri", `${oauthConfig.baseUrl.origin}/auth/github/callback`);
        authorizeUrl.searchParams.set("scope", "read:user repo");
        authorizeUrl.searchParams.set("state", state);
        return redirect(response, authorizeUrl.href, {
          "Set-Cookie": stateCookie(state, 600, secureCookies),
        });
      }

      if (request.method === "GET" && url.pathname === "/auth/github/callback") {
        if (!oauthConfig) throw new IntegrationError("تسجيل الدخول إلى GitHub غير مفعّل.", 503);
        const state = url.searchParams.get("state");
        const stateCookieValue = cookies(request).get("oauth_state");
        const expiresAt = state ? oauthStates.get(state) : null;
        if (!state || state !== stateCookieValue || !expiresAt || expiresAt <= Date.now()) {
          if (state) oauthStates.delete(state);
          throw new IntegrationError("انتهت صلاحية تسجيل الدخول أو لم يكن الطلب صالحًا. حاول مجددًا.", 400);
        }
        oauthStates.delete(state);
        if (url.searchParams.has("error")) {
          throw new IntegrationError("أُلغِي تسجيل الدخول إلى GitHub.", 400);
        }
        const code = url.searchParams.get("code");
        if (!code || code.length > 2000) throw new IntegrationError("لم يُرجع GitHub رمز تسجيل دخول صالحًا.", 400);
        const identity = await exchangeGitHubCode(
          fetchImpl,
          code,
          process.env.GITHUB_OAUTH_CLIENT_ID,
          process.env.GITHUB_OAUTH_CLIENT_SECRET,
          `${oauthConfig.baseUrl.origin}/auth/github/callback`,
        );
        if (!oauthConfig.allowedUsers.includes(identity.user.login.toLowerCase())) {
          throw new IntegrationError("هذا الحساب غير مصرح له باستخدام المنصة.", 403);
        }
        const sessionId = randomUUID();
        for (const [candidate, session] of sessions) {
          if (session.expiresAt <= Date.now()) sessions.delete(candidate);
        }
        sessions.set(sessionId, {
          ...identity,
          expiresAt: Date.now() + sessionLifetimeMs,
        });
        return redirect(response, "/", {
          "Set-Cookie": [
            stateCookie("", 0, secureCookies),
            sessionCookie(sessionId, Math.floor(sessionLifetimeMs / 1000), secureCookies),
          ],
        });
      }

      if (request.method === "POST" && url.pathname === "/auth/logout") {
        if (!originIsAllowed(request, oauthConfig)) {
          throw new IntegrationError("تم رفض الطلب من مصدر غير موثوق.", 403);
        }
        const sessionId = cookies(request).get("studio_session");
        if (sessionId) sessions.delete(sessionId);
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Set-Cookie": sessionCookie("", 0, secureCookies),
        });
        return response.end(JSON.stringify({ ok: true }));
      }

      if (request.method === "GET" && url.pathname === "/api/status") {
        const session = getSession(request, oauthConfig);
        if (!session) throw new IntegrationError("سجّل الدخول إلى GitHub للمتابعة.", 401);
        return sendJson(response, 200, configuredStatus(session.user));
      }
      if (request.method === "GET" && url.pathname === "/favicon.ico") {
        response.writeHead(204, { "Cache-Control": "no-store" });
        return response.end();
      }

      if (request.method === "POST") {
        const session = getSession(request, oauthConfig);
        if (!session) throw new IntegrationError("سجّل الدخول إلى GitHub للمتابعة.", 401);
        if (!originIsAllowed(request, oauthConfig)) throw new IntegrationError("تم رفض الطلب من مصدر غير موثوق.", 403);
        const body = await readJson(request);
        if (url.pathname === "/api/video") {
          validateVideoRequest(body.provider, body.prompt, body.duration ?? "5", body.quality);
          if (dailyUsage(session.user.login) >= dailyVideoLimit) {
            throw new IntegrationError(`وصلت إلى حد ${dailyVideoLimit} طلب فيديو يوميًا. حاول بعد منتصف الليل بتوقيت UTC.`, 429);
          }
          recordVideoUsage(session.user.login);
          const task = await createVideoGeneration(body.provider, body.prompt, body.videoType, body.duration, body.quality, fetchImpl);
          return sendJson(response, 202, task);
        }
        if (url.pathname === "/api/agent/prompt") {
          return sendJson(response, 200, await improvePrompt(body.prompt, body.videoType, fetchImpl));
        }
        if (url.pathname === "/api/agent/copilot") {
          const token = session.accessToken ?? (oauthConfig ? null : process.env.GITHUB_USER_TOKEN);
          return sendJson(response, 202, await startCopilotTask(body.prompt, token, fetchImpl));
        }
      }

      if (request.method === "GET" && url.pathname === "/api/task") {
        if (!getSession(request, oauthConfig)) {
          throw new IntegrationError("سجّل الدخول إلى GitHub للمتابعة.", 401);
        }
        const provider = url.searchParams.get("provider");
        const id = url.searchParams.get("id");
        if (videoTaskIds.get(id) !== provider) {
          throw new IntegrationError("المهمة غير موجودة في جلسة الخادم هذه.", 404);
        }
        return sendJson(response, 200, await getVideoTask(provider, id));
      }

      if (request.method === "GET" && staticFiles.has(url.pathname)) {
        const [file, contentType] = staticFiles.get(url.pathname);
        if (oauthConfig && (url.pathname === "/" || url.pathname === "/index.html")) {
          if (!getSession(request, oauthConfig)) return redirect(response, "/login");
        }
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
  const host = process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
  createAppServer().listen(port, host, () => {
    console.log(`استوديو يعمل محليًا: http://127.0.0.1:${port}`);
  });
}
