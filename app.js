const providers = [
  { id: "runway", name: "Runway", mark: "R", description: "إنشاء وتحرير الفيديو بالذكاء الاصطناعي." },
  { id: "pika", name: "Pika", mark: "P", description: "تحويل الأفكار والصور إلى مقاطع فيديو." },
  { id: "luma", name: "Luma", mark: "◉", description: "إنشاء مشاهد واقعية وحركة سينمائية." },
];

const storageKey = "studio-hub-agents";
const seededAgents = [
  { id: "copilot", name: "GitHub Copilot", kind: "copilot", endpoint: "", connected: false },
  { id: "ai-assistant", name: "وكيل ذكاء اصطناعي", kind: "ai", endpoint: "", connected: false },
];

const providerGrid = document.querySelector("#provider-grid");
const agentList = document.querySelector("#agent-list");
const agentDialog = document.querySelector("#agent-dialog");
const agentForm = document.querySelector("#agent-form");
const agentSelect = document.querySelector("#video-agent");
const note = document.querySelector("#form-note");

function readAgents() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(saved)) return saved;
  } catch {
    localStorage.removeItem(storageKey);
  }
  return seededAgents;
}

let agents = readAgents();

function saveAgents() {
  localStorage.setItem(storageKey, JSON.stringify(agents));
}

function renderProviders() {
  providerGrid.innerHTML = providers.map((provider) => `
    <article class="provider-card">
      <div class="provider-card-top">
        <span class="provider-logo" aria-hidden="true">${provider.mark}</span>
        <strong class="provider-name">${provider.name}</strong>
        <span class="connection-badge">غير متصل</span>
      </div>
      <p>${provider.description}</p>
      <button class="button button-secondary" type="button" data-provider="${provider.id}">إعداد الاتصال <span>＋</span></button>
    </article>
  `).join("");

  providerGrid.querySelectorAll("[data-provider]").forEach((button) => {
    button.addEventListener("click", () => {
      note.textContent = `إعداد ${providers.find((provider) => provider.id === button.dataset.provider).name} سيتاح بعد إضافة تكامل الخادم الآمن.`;
      note.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  });
}

function renderAgents() {
  agentList.innerHTML = agents.map((agent) => {
    const isCopilot = agent.kind === "copilot";
    const detail = agent.endpoint || (isCopilot ? "وكيل GitHub Copilot · يتطلب ربط المستودع" : "وكيل API · يتطلب إعداد الاتصال");
    return `
      <article class="agent-row">
        <span class="agent-avatar ${isCopilot ? "copilot" : ""}" aria-hidden="true">${isCopilot ? "⌘" : "✦"}</span>
        <span class="agent-details"><strong>${escapeHtml(agent.name)}</strong><small>${escapeHtml(detail)}</small></span>
        <span class="agent-status"><i></i> غير متصل</span>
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

  agentSelect.innerHTML = `<option value="">بدون وكيل</option>${agents.map((agent) => `<option value="${escapeHtml(agent.id)}">${escapeHtml(agent.name)}</option>`).join("")}`;
  document.querySelector("#agent-count").textContent = agents.length;
  document.querySelector("#agent-stat").innerHTML = `0 <small>متصل</small>`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function openAgentDialog() {
  agentForm.reset();
  agentDialog.showModal();
  document.querySelector("#agent-name").focus();
}

document.querySelector("#open-agent-dialog").addEventListener("click", openAgentDialog);
document.querySelector("#open-agent-dialog-secondary").addEventListener("click", openAgentDialog);
document.querySelector("#cancel-agent").addEventListener("click", () => agentDialog.close());

agentForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const formData = new FormData(agentForm);
  agents.push({
    id: crypto.randomUUID(),
    name: String(formData.get("name")).trim(),
    kind: String(formData.get("kind")),
    endpoint: String(formData.get("endpoint")).trim(),
    connected: false,
  });
  saveAgents();
  renderAgents();
  agentDialog.close();
});

document.querySelector("#video-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const prompt = document.querySelector("#video-prompt").value.trim();
  const provider = document.querySelector("#video-provider").value;
  const agentId = agentSelect.value;
  if (!prompt) {
    note.textContent = "اكتب وصفًا للفيديو أولًا.";
    document.querySelector("#video-prompt").focus();
    return;
  }
  if (!provider) {
    note.textContent = "اختر مزوّد فيديو لإرسال فكرتك إليه.";
    document.querySelector("#video-provider").focus();
    return;
  }
  const agent = agents.find((item) => item.id === agentId);
  if (agentId && agent && !agent.connected) {
    note.textContent = `الوكيل ${agent.name} غير متصل بعد. أتمم الربط قبل إرسال الطلب.`;
    return;
  }
  note.textContent = "واجهة الإنشاء جاهزة؛ يلزم تفعيل تكاملات الخادم قبل إرسال الطلبات إلى المزوّد.";
});

renderProviders();
renderAgents();
