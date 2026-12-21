"use strict";

const DEFAULT_SETTINGS = {
  enabled: true,
  threshold: 4,
  mode: "all",
  whitelist: [],
  includePreviousPage: true,
  previousPageCount: 1,
  applyAllPages: false,
  showBanner: true,
};

const elements = {
  enabled: document.getElementById("enabled"),
  threshold: document.getElementById("threshold"),
  mode: document.getElementById("mode"),
  whitelist: document.getElementById("whitelist"),
  includePreviousPage: document.getElementById("includePreviousPage"),
  previousPageCount: document.getElementById("previousPageCount"),
  applyAllPages: document.getElementById("applyAllPages"),
  showBanner: document.getElementById("showBanner"),
  exportSettings: document.getElementById("exportSettings"),
  importSettings: document.getElementById("importSettings"),
  importFile: document.getElementById("importFile"),
  status: document.getElementById("status"),
};

let saveTimer = null;

function showStatus(message, isError = false) {
  elements.status.textContent = message;
  elements.status.style.color = isError ? "#c0392b" : "";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    elements.status.textContent = "";
  }, 2500);
}

function clampInt(value, min, max, fallback) {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number) || number === 0) return fallback;
  return Math.min(max, Math.max(min, number));
}

// 読み込んだ設定ファイルや保存済み設定を、安全な形に整える
function normalizeSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: source.enabled !== false,
    threshold: clampInt(source.threshold, 2, 60, DEFAULT_SETTINGS.threshold),
    mode: source.mode === "excess" ? "excess" : "all",
    whitelist: Array.isArray(source.whitelist)
      ? source.whitelist.map((line) => String(line).trim()).filter(Boolean)
      : [],
    includePreviousPage: source.includePreviousPage !== false,
    previousPageCount: clampInt(source.previousPageCount, 1, 10, DEFAULT_SETTINGS.previousPageCount),
    applyAllPages: source.applyAllPages === true,
    showBanner: source.showBanner !== false,
  };
}

function collectSettings() {
  return normalizeSettings({
    enabled: elements.enabled.checked,
    threshold: elements.threshold.value,
    mode: elements.mode.value,
    whitelist: elements.whitelist.value.split("\n"),
    includePreviousPage: elements.includePreviousPage.checked,
    previousPageCount: elements.previousPageCount.value,
    applyAllPages: elements.applyAllPages.checked,
    showBanner: elements.showBanner.checked,
  });
}

function syncPreviousPageCountEnabled() {
  elements.previousPageCount.disabled = !elements.includePreviousPage.checked;
}

function applySettingsToFields(settings) {
  elements.enabled.checked = settings.enabled;
  elements.threshold.value = settings.threshold;
  elements.mode.value = settings.mode;
  elements.whitelist.value = settings.whitelist.join("\n");
  elements.includePreviousPage.checked = settings.includePreviousPage;
  elements.previousPageCount.value = settings.previousPageCount;
  syncPreviousPageCountEnabled();
  elements.applyAllPages.checked = settings.applyAllPages;
  elements.showBanner.checked = settings.showBanner;
}

function save(rewriteNumberFields = true) {
  const settings = collectSettings();
  if (rewriteNumberFields) {
    elements.threshold.value = settings.threshold;
    elements.previousPageCount.value = settings.previousPageCount;
  }
  syncPreviousPageCountEnabled();
  chrome.storage.sync.set(settings, () => showStatus("保存しました"));
}

chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
  applySettingsToFields(normalizeSettings({ ...DEFAULT_SETTINGS, ...stored }));
});

for (const element of Object.values(elements)) {
  if (!(element instanceof HTMLElement)) continue;
  if (["status", "exportSettings", "importSettings", "importFile"].includes(element.id)) continue;
  element.addEventListener("change", () => save(true));
  if (element.tagName === "TEXTAREA" || element.type === "number") {
    element.addEventListener("input", () => save(false));
  }
}

// ---------- 設定の書き出し・読み込み ----------

elements.exportSettings.addEventListener("click", () => {
  const settings = collectSettings();
  const blob = new Blob([JSON.stringify(settings, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "booth-mass-shop-filter-settings.json";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showStatus("設定を書き出しました");
});

elements.importSettings.addEventListener("click", () => {
  elements.importFile.click();
});

elements.importFile.addEventListener("change", async () => {
  const file = elements.importFile.files[0];
  elements.importFile.value = "";
  if (!file) return;
  try {
    const settings = normalizeSettings(JSON.parse(await file.text()));
    applySettingsToFields(settings);
    chrome.storage.sync.set(settings, () => showStatus("設定を読み込みました"));
  } catch {
    showStatus("設定ファイルを読み込めませんでした", true);
  }
});
