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
  status: document.getElementById("status"),
};

let saveTimer = null;

function showSaved() {
  elements.status.textContent = "保存しました";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    elements.status.textContent = "";
  }, 1500);
}

function syncPreviousPageCountEnabled() {
  elements.previousPageCount.disabled = !elements.includePreviousPage.checked;
}

function save(rewriteThresholdField = true) {
  const threshold = Math.min(60, Math.max(2, Math.floor(Number(elements.threshold.value) || DEFAULT_SETTINGS.threshold)));
  const previousPageCount = Math.min(10, Math.max(1, Math.floor(Number(elements.previousPageCount.value) || DEFAULT_SETTINGS.previousPageCount)));
  if (rewriteThresholdField) {
    elements.threshold.value = threshold;
    elements.previousPageCount.value = previousPageCount;
  }
  syncPreviousPageCountEnabled();
  const settings = {
    enabled: elements.enabled.checked,
    threshold,
    mode: elements.mode.value === "excess" ? "excess" : "all",
    whitelist: elements.whitelist.value
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
    includePreviousPage: elements.includePreviousPage.checked,
    previousPageCount,
    applyAllPages: elements.applyAllPages.checked,
    showBanner: elements.showBanner.checked,
  };
  chrome.storage.sync.set(settings, showSaved);
}

chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
  const settings = { ...DEFAULT_SETTINGS, ...stored };
  elements.enabled.checked = settings.enabled;
  elements.threshold.value = settings.threshold;
  elements.mode.value = settings.mode;
  elements.whitelist.value = (settings.whitelist || []).join("\n");
  elements.includePreviousPage.checked = settings.includePreviousPage;
  elements.previousPageCount.value = settings.previousPageCount;
  syncPreviousPageCountEnabled();
  elements.applyAllPages.checked = settings.applyAllPages;
  elements.showBanner.checked = settings.showBanner;
});

for (const element of Object.values(elements)) {
  if (element instanceof HTMLElement && element.id !== "status") {
    element.addEventListener("change", () => save(true));
    if (element.tagName === "TEXTAREA" || element.type === "number") {
      element.addEventListener("input", () => save(false));
    }
  }
}
