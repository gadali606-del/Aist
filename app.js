const providers = [
  { id: "runway", name: "Runway", mark: "R", description: "إنشاء وتحرير الفيديو بالذكاء الاصطناعي." },
  { id: "pika", name: "Pika", mark: "P", description: "تحويل الأفكار والصور إلى مقاطع فيديو." },
  { id: "luma", name: "Luma", mark: "◉", description: "إنشاء مشاهد واقعية وحركة سينمائية." },
];

const storageKey = "studio-hub-agents";
const seededAgents = [
  { id: "copilot", name: "GitHub Copilot", kind: "copilot", endpoint: "" },
  { id: "ai-assistant", name: "وكيل OpenAI", kind: "ai", endpoint: "" },
];

const providerGrid = document.querySelector("#provider-grid");
const agentList = document.querySelector("#agent-list");
const agentDialog = document.querySelector("#agent-dialog");
const agentForm = document.querySelector("#agent-form");
const agentSelect = document.querySelector("#video-agent");
const note = document.querySelector("#form-note");
let agents = readAgents();
let serviceStatus = null;
const qualitySelect = document.querySelector("#video-quality");
const qualityNote = document.querySelector("#quality-note");
const qualityChoices = {
  runway: [{ value: "auto", label: "تلقائية (حسب النموذج)" }],
  pika: [
    { value: "480p", label: "480p" },
    { value: "768p", label: "768p" },
    { value: "1080p", label: "1080p" },
    { value: "2k", label: "2K" },
    { value: "4k", label: "4K" },
  ],
  luma: [
    { value: "540p", label: "540p" },
    { value: "720p", label: "720p" },
    { value: "1080p", label: "1080p" },
    { value: "4k", label: "4K" },
  ],
};

function updateQualityOptions() {
  const provider = document.querySelector("#video-provider").value;
  const choices = qualityChoices[provider] || [{ value: "auto", label: "اختر المزوّد أولًا" }];
  qualitySelect.replaceChildren(...choices.map(({ value, label }) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    return option;
  }));
  qualitySelect.disabled = provider === "runway";
  qualityNote.textContent = provider === "runway"
    ? "Runway يحدد الجودة تلقائيًا؛ لا يوفّر هذا النموذج خيار دقة يدويًا."
    : provider
      ? "قد تختلف الدرجات المتاحة فعليًا حسب نموذجك وحساب المزوّد."
      : "اختر المزوّد لعرض درجات الجودة التي يدعمها.";
}

function readAgents() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(saved)) return saved;
  } catch {
    return seededAgents;
  }
  return seededAgents;
}

function saveAgents() {
  localStorage.setItem(storageKey, JSON.stringify(agents));
}

function renderProviders() {
  providerGrid.innerHTML = providers.map((provider) => `
    <article class="provider-card">
      <div class="provider-card-top">
        <span class="provider-logo" aria-hidden="true">${provider.mark}</span>
        <strong class="provider-name">${provider.name}</strong>
        <span class="connection-badge">${serviceStatus?.providers[provider.id] ? "مُعدّ" : "غير مُعدّ"}</span>
      </div>
      <p>${provider.description}</p>
      <button class="button button-secondary" type="button" data-provider="${provider.id}">${serviceStatus?.providers[provider.id] ? "المفتاح محفوظ على الخادم" : "أضف المفتاح في .env"}</button>
    </article>
  `).join("");

  providerGrid.querySelectorAll("[data-provider]").forEach((button) => {
    button.addEventListener("click", () => {
      const provider = providers.find((item) => item.id === button.dataset.provider);
      setNote(serviceStatus?.providers[provider.id]
        ? `تم إعداد ${provider.name}. يمكنك اختياره والبدء.`
        : `أضف ${provider.id.toUpperCase()}_API_KEY إلى ملف .env ثم أعد تشغيل التطبيق.`);
    });
  });
}

function renderAgents() {
  agentList.innerHTML = agents.map((agent) => {
    const isCopilot = agent.kind === "copilot";
    const configured = Boolean(serviceStatus?.agents[isCopilot ? "copilot" : "openai"]);
    const detail = agent.endpoint || (isCopilot
      ? "وكيل GitHub Copilot · يرسل المهام إلى المستودع المحدد"
      : "وكيل OpenAI · تحسين أوصاف الفيديو");
    return `
      <article class="agent-row">
        <span class="agent-avatar ${isCopilot ? "copilot" : ""}" aria-hidden="true">${isCopilot ? "⌘" : "✦"}</span>
        <span class="agent-details"><strong>${escapeHtml(agent.name)}</strong><small>${escapeHtml(detail)}</small></span>
        <span class="agent-status"><i></i> ${configured ? "مُعدّ" : "غير مُعدّ"}</span>
        ${isCopilot ? '<button class="button button-secondary copilot-button" type="button" data-copilot>أرسل مهمة</button>' : ""}
        ${agent.id === "copilot" || agent.id === "ai-assistant" ? "" : `<button class="agent-delete" type="button" aria-label="حذف ${escapeHtml(agent.name)}" data-delete="${escapeHtml(agent.id)}">×</button>`}
      </article>
    `;
  }).join("");

  agentList.querySelectorAll("[data-delete]").forEach((button) => {
    button.addEventListener("click", () => {
      agents = agents.filter((agent) => agent.id !== button.dataset.delete);
      saveAgents();
      renderAgents();
    });
  });
  agentList.querySelectorAll("[data-copilot]").forEach((button) => {
    button.addEventListener("click", submitCopilotTask);
  });

  agentSelect.innerHTML = `<option value="">بدون وكيل</option>${agents.map((agent) => `<option value="${escapeHtml(agent.id)}">${escapeHtml(agent.name)}</option>`).join("")}`;
  document.querySelector("#agent-count").textContent = agents.length;
  const activeAgents = Number(Boolean(serviceStatus?.agents.openai)) + Number(Boolean(serviceStatus?.agents.copilot));
  document.querySelector("#agent-stat").innerHTML = `${activeAgents} <small>مُعدّ</small>`;
}

async function refreshServiceStatus() {
  try {
    const response = await fetch("/api/status");
    if (response.status === 401) {
      window.location.assign("/login");
      return;
    }
    if (!response.ok) throw new Error("تعذر قراءة حالة الخدمات.");
    serviceStatus = await response.json();
  } catch {
    serviceStatus = null;
    setNote("شغّل التطبيق عبر node --env-file=.env server.mjs لبدء الربط الآمن.");
  }
  renderProviders();
  renderAgents();
  const activeProviders = serviceStatus
    ? Object.values(serviceStatus.providers).filter(Boolean).length
    : 0;
  document.querySelector("#provider-stat").innerHTML = `${activeProviders} <small>/ 3 مُعدّ</small>`;
  const logoutButton = document.querySelector("#logout");
  logoutButton.hidden = !serviceStatus?.authEnabled;
  if (serviceStatus?.authEnabled) {
    setNote(`مرحبًا @${serviceStatus.user.login} — تبقى ${serviceStatus.dailyVideoRemaining} من ${serviceStatus.dailyVideoLimit} طلب فيديو اليوم (UTC).`);
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function setNote(message) {
  note.replaceChildren(document.createTextNode(message));
}

async function postJson(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  if (response.status === 401) window.location.assign("/login");
  if (!response.ok) throw new Error(payload.error || "تعذر تنفيذ الطلب.");
  return payload;
}

function openAgentDialog() {
  agentForm.reset();
  agentDialog.showModal();
  document.querySelector("#agent-name").focus();
}

document.querySelector("#open-agent-dialog").addEventListener("click", openAgentDialog);
document.querySelector("#open-agent-dialog-secondary").addEventListener("click", openAgentDialog);
document.querySelector("#cancel-agent").addEventListener("click", () => agentDialog.close());
document.querySelector("#logout").addEventListener("click", async () => {
  try {
    const response = await fetch("/auth/logout", { method: "POST" });
    if (!response.ok) throw new Error("تعذر تسجيل الخروج.");
    window.location.assign("/login");
  } catch (error) {
    setNote(error.message);
  }
});

agentForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const formData = new FormData(agentForm);
  agents.push({
    id: crypto.randomUUID(),
    name: String(formData.get("name")).trim(),
    kind: String(formData.get("kind")),
    endpoint: String(formData.get("endpoint")).trim(),
  });
  saveAgents();
  renderAgents();
  agentDialog.close();
});

async function enhancePrompt() {
  const promptField = document.querySelector("#video-prompt");
  if (!promptField.value.trim()) {
    setNote("اكتب فكرة الفيديو أولًا.");
    promptField.focus();
    return;
  }
  const button = document.querySelector("#improve-prompt");
  button.disabled = true;
  setNote("يعمل الوكيل على تحسين الوصف...");
  try {
    const result = await postJson("/api/agent/prompt", {
      prompt: promptField.value.trim(),
      videoType: document.querySelector("#video-type").value,
    });
    promptField.value = result.prompt;
    setNote("تم تحسين وصف الفيديو.");
  } catch (error) {
    setNote(error.message);
  } finally {
    button.disabled = false;
  }
}

async function submitCopilotTask() {
  const prompt = document.querySelector("#video-prompt").value.trim();
  if (!prompt) {
    setNote("اكتب وصفًا أو مهمة في خانة الفكرة أولًا.");
    document.querySelector("#video-prompt").focus();
    return;
  }
  if (!confirm("سيُرسل هذا النص كمهمة إلى وكيل Copilot في المستودع المحدد. هل تريد المتابعة؟")) return;
  setNote("جارٍ إرسال المهمة إلى GitHub Copilot...");
  try {
    const task = await postJson("/api/agent/copilot", { prompt });
    setNote(`تم إرسال المهمة إلى Copilot. رقم المهمة: ${task.id || "قيد المعالجة"} (${task.state}).`);
  } catch (error) {
    setNote(error.message);
  }
}

async function waitForVideo(provider, id) {
  const finished = new Set(["completed", "succeeded", "failed", "error"]);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const response = await fetch(`/api/task?provider=${encodeURIComponent(provider)}&id=${encodeURIComponent(id)}`);
    const task = await response.json();
    if (!response.ok) throw new Error(task.error || "تعذر قراءة حالة الفيديو.");
    setNote(`حالة الفيديو: ${task.status}...`);
    if (finished.has(String(task.status).toLowerCase())) {
      if (task.videoUrl) {
        const link = document.createElement("a");
        link.href = task.videoUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "افتح الفيديو الناتج";
        note.append(document.createTextNode(" "), link);
      } else if (!["completed", "succeeded"].includes(String(task.status).toLowerCase())) {
        throw new Error(task.error || "لم يكتمل إنشاء الفيديو.");
      }
      return;
    }
  }
  throw new Error("ما زال الفيديو قيد الإنشاء؛ افتح صفحة المزوّد لمتابعة المهمة.");
}

document.querySelector("#improve-prompt").addEventListener("click", enhancePrompt);
document.querySelector("#video-provider").addEventListener("change", updateQualityOptions);

document.querySelector("#video-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const promptField = document.querySelector("#video-prompt");
  const prompt = promptField.value.trim();
  const provider = document.querySelector("#video-provider").value;
  const agentId = agentSelect.value;
  if (!prompt) {
    setNote("اكتب وصفًا للفيديو أولًا.");
    promptField.focus();
    return;
  }
  if (!provider) {
    setNote("اختر مزوّد فيديو لإرسال فكرتك.");
    document.querySelector("#video-provider").focus();
    return;
  }
  if (agentId && agents.find((agent) => agent.id === agentId)?.kind === "copilot") {
    setNote("استخدم زر «أرسل مهمة» في بطاقة Copilot؛ هذا الوكيل لا ينشئ الفيديو مباشرة.");
    return;
  }
  if (!confirm("قد تُحتسب رسوم من حساب مزوّد الفيديو. هل تريد بدء الإنشاء؟")) return;

  const submitButton = document.querySelector('#video-form button[type="submit"]');
  submitButton.disabled = true;
  try {
    let finalPrompt = prompt;
    if (agentId) {
      setNote("جارٍ تحسين الوصف...");
      finalPrompt = (await postJson("/api/agent/prompt", {
        prompt,
        videoType: document.querySelector("#video-type").value,
      })).prompt;
      promptField.value = finalPrompt;
    }
    if (!serviceStatus?.providers[provider]) {
      setNote(`أضف ${provider.toUpperCase()}_API_KEY إلى ملف .env ثم أعد تشغيل التطبيق.`);
      return;
    }
    setNote("جارٍ إرسال طلب إنشاء الفيديو...");
    const task = await postJson("/api/video", {
      provider,
      prompt: finalPrompt,
      videoType: document.querySelector("#video-type").value,
      duration: document.querySelector("#video-duration").value,
      quality: qualitySelect.value,
    });
    setNote(`بدأ إنشاء الفيديو (${task.id}). قد يستغرق عدة دقائق...`);
    await waitForVideo(provider, task.id);
  } catch (error) {
    setNote(error.message);
  } finally {
    submitButton.disabled = false;
  }
});

updateQualityOptions();
refreshServiceStatus();
renderProviders();
renderAgents();
