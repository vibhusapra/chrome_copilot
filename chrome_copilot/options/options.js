import {
  DEFAULT_OPENAI_MODEL,
  RUNTIME_MESSAGE_TYPES,
} from '../lib/contracts.js';

const elements = {
  apiKey: document.getElementById('apiKey'),
  model: document.getElementById('model'),
  payloadBudget: document.getElementById('payloadBudget'),
  maxSectionChars: document.getElementById('maxSectionChars'),
  requestTimeout: document.getElementById('requestTimeout'),
  visibleOnlyDefault: document.getElementById('visibleOnlyDefault'),
  saveBtn: document.getElementById('saveBtn'),
  clearBtn: document.getElementById('clearBtn'),
  saveStatus: document.getElementById('saveStatus'),
};

async function loadConfig() {
  const response = await chrome.runtime.sendMessage({ type: RUNTIME_MESSAGE_TYPES.CONFIG_GET });
  if (!response?.ok) {
    elements.saveStatus.textContent = `Unable to load settings: ${response.error}`;
    return;
  }

  if (!response.payload?.apiKeySet) {
    elements.apiKey.placeholder = 'No key set';
  }

  const settings = response.payload?.settings || {};
  elements.model.value = settings.openaiModel || DEFAULT_OPENAI_MODEL;
  elements.payloadBudget.value = settings.payloadBudgetChars || 12000;
  elements.maxSectionChars.value = settings.maxSectionChars || 2200;
  elements.requestTimeout.value = settings.requestTimeoutMs || 30000;
  elements.visibleOnlyDefault.checked = Boolean(settings.visibleOnlyDefault);
}

function getPayload() {
  const payload = {
    openaiApiKey: elements.apiKey.value.trim() || null,
    settings: {
      openaiModel: elements.model.value.trim() || DEFAULT_OPENAI_MODEL,
      payloadBudgetChars: Number(elements.payloadBudget.value) || 12000,
      maxSectionChars: Number(elements.maxSectionChars.value) || 2200,
      requestTimeoutMs: Number(elements.requestTimeout.value) || 30000,
      visibleOnlyDefault: Boolean(elements.visibleOnlyDefault.checked),
    },
  };
  return payload;
}

async function save() {
  const payload = getPayload();
  elements.saveStatus.textContent = 'Saving...';

  const response = await chrome.runtime.sendMessage({
    type: RUNTIME_MESSAGE_TYPES.CONFIG_UPDATE,
    payload,
  });

  if (response?.ok) {
    elements.saveStatus.textContent = 'Saved. You can close this tab.';
  } else {
    elements.saveStatus.textContent = `Failed to save: ${response.error}`;
  }
}

async function clearKey() {
  elements.apiKey.value = '';
  elements.saveStatus.textContent = 'Removing API key...';
  const response = await chrome.runtime.sendMessage({
    type: RUNTIME_MESSAGE_TYPES.CONFIG_UPDATE,
    payload: {
      openaiApiKey: null,
      settings: getPayload().settings,
    },
  });
  if (response?.ok) {
    elements.saveStatus.textContent = 'API key cleared.';
  } else {
    elements.saveStatus.textContent = `Failed to clear: ${response.error}`;
  }
}

elements.saveBtn.addEventListener('click', save);
elements.clearBtn.addEventListener('click', clearKey);

loadConfig();
