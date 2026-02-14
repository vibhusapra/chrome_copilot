import { RUNTIME_MESSAGE_TYPES } from '../lib/contracts.js';

const elements = {
  analyzeBtn: document.getElementById('analyzeBtn'),
  refreshBtn: document.getElementById('refreshBtn'),
  visibleOnly: document.getElementById('visibleOnly'),
  settingsBtn: document.getElementById('openSettings'),
  openOptionsBtn: document.getElementById('openOptions'),
  summaryTabBtn: document.querySelector('[data-tab="summary"]'),
  chatTabBtn: document.querySelector('[data-tab="chat"]'),
  summaryPanel: document.getElementById('summary'),
  chatPanel: document.getElementById('chat'),
  summaryStatus: document.getElementById('summaryStatus'),
  overallSummary: document.getElementById('overallSummary'),
  sectionsContainer: document.getElementById('sectionsContainer'),
  chatMessages: document.getElementById('chatMessages'),
  chatInput: document.getElementById('chatInput'),
  sendChat: document.getElementById('sendChat'),
};

let activeTabId = null;
let activeState = {
  summary: null,
  page: null,
};
let activeChatContext = null;
let isChatLocked = false;
const tabStateCache = new Map();
const MAX_CACHED_CHAT_MESSAGES = 200;

function getTabState(tabId) {
  return tabStateCache.get(Number(tabId));
}

function setTabState(tabId, state) {
  if (!Number.isFinite(Number(tabId))) return;
  tabStateCache.set(Number(tabId), {
    ...(tabStateCache.get(Number(tabId)) || {}),
    ...state,
  });
}

function captureChatMessages() {
  if (!elements.chatMessages) return [];
  return Array.from(elements.chatMessages.children)
    .map((node) => ({
      role: node.classList.contains('user') ? 'user' : 'assistant',
      content: String(node.textContent || '').trim(),
    }))
    .filter((entry) => entry.content)
    .slice(-MAX_CACHED_CHAT_MESSAGES);
}

function persistCurrentTabState() {
  if (!activeTabId) return;
  setTabState(activeTabId, {
    summary: activeState.summary,
    page: activeState.page,
    context: activeChatContext,
    chatInputValue: elements.chatInput ? String(elements.chatInput.value || '') : '',
    chatMessages: captureChatMessages(),
    tabId: activeTabId,
  });
}

function restoreChatMessages(messages) {
  if (!elements.chatMessages) return;
  elements.chatMessages.innerHTML = '';
  if (!Array.isArray(messages)) return;
  messages.forEach((message) => {
    if (!message || typeof message.content !== 'string') return;
    renderChatMessage(
      {
        role: message.role === 'user' ? 'user' : 'assistant',
        content: message.content,
      },
      'done',
    );
  });
}

async function switchToTab(tabId) {
  const targetTabId = Number(tabId);
  if (!Number.isFinite(targetTabId)) return;
  if (targetTabId === activeTabId) return;

  persistCurrentTabState();
  activeTabId = targetTabId;

  const snapshot = getTabState(targetTabId) || {};
  const summary = snapshot.summary || null;
  const page = snapshot.page || null;
  activeState = {
    summary,
    page,
  };

  isChatLocked = false;

  if (elements.chatInput) {
    elements.chatInput.value = snapshot.chatInputValue || '';
  }

  if (summary && page) {
    renderSummary(page, summary);
    restoreChatMessages(snapshot.chatMessages || []);
    setChatContext(snapshot.context);
    setTabLabelVisibility();
    return;
  }

  if (!summary) {
    setChatContext(null);
    if (elements.chatMessages) {
      elements.chatMessages.innerHTML = '';
    }
    resetSummaryArea();
    setStatus('No summary loaded for this tab yet.');

    const contextResponse = await chrome.runtime.sendMessage({
      type: RUNTIME_MESSAGE_TYPES.CHAT_CONTEXT_GET,
      payload: { tabId: targetTabId },
    });
    if (contextResponse?.ok && contextResponse.payload) {
      setChatContext(contextResponse.payload);
    }
    await requestSummary(false, targetTabId);
  }
}

function setStatus(message, type = 'info') {
  if (!elements.summaryStatus) return;
  elements.summaryStatus.textContent = message;
  if (type === 'error') {
    elements.summaryStatus.style.color = '#fca5a5';
    return;
  }
  if (type === 'ok') {
    elements.summaryStatus.style.color = '#86efac';
    return;
  }
  elements.summaryStatus.style.color = '#d1d5db';
}

function resetSummaryArea() {
  if (elements.overallSummary) {
    elements.overallSummary.innerHTML = '';
  }
  if (elements.sectionsContainer) {
    elements.sectionsContainer.innerHTML = '';
  }
}

function createSectionCard(section, summary) {
  const item = document.createElement('article');
  item.className = 'section-card';
  const header = document.createElement('div');
  header.className = 'section-header';

  const title = document.createElement('h3');
  title.className = 'section-title';
  title.textContent = `${section.title || 'Section'} (${section.id})`;

  const askBtn = document.createElement('button');
  askBtn.className = 'btn outline';
  askBtn.type = 'button';
  askBtn.textContent = 'Ask about this';
  askBtn.addEventListener('click', () => {
    activeChatContext = {
      sectionId: section.id,
      sectionTitle: section.title || 'Selected section',
      sectionText: section.text || '',
      selectedText: '',
    };
    switchTab('chat');
    if (elements.chatInput) {
      elements.chatInput.value = `Explain this section in a few clear points: ${section.title || section.id}`;
      elements.chatInput.focus();
    }
  });

  header.append(title, askBtn);

  const summaryText = document.createElement('p');
  summaryText.className = 'section-summary';
  summaryText.textContent = summary?.summary || 'No summary available yet.';

  item.append(header, summaryText);

  if (Array.isArray(summary?.keyPoints) && summary.keyPoints.length) {
    const list = document.createElement('ul');
    list.className = 'section-points';
    summary.keyPoints.slice(0, 4).forEach((point) => {
      const li = document.createElement('li');
      li.textContent = point;
      list.append(li);
    });
    item.append(list);
  }

  return item;
}

function renderSummary(page, summary) {
  resetSummaryArea();
  activeState.page = page;
  activeState.summary = summary;

  if (!page || !summary) {
    setStatus('No summary available for this page.');
    return;
  }

  if (elements.overallSummary) {
    elements.overallSummary.innerHTML = `<strong>Page summary:</strong> ${summary.overallSummary || 'No overall summary.'}`;
  }

  const items = Array.isArray(summary.items) ? summary.items : [];
  if (!items.length) {
    setStatus('Summary returned no section items.');
    return;
  }

  const sectionById = new Map((page.sections || []).map((section) => [section.id, section]));
  items.forEach((item) => {
    const section = sectionById.get(item.sectionId) || {
      id: item.sectionId,
      title: `Section ${item.sectionId}`,
      text: '',
    };
    const card = createSectionCard(section, item);
    elements.sectionsContainer.append(card);
  });

  setStatus(`Loaded ${items.length} section summaries.`, 'ok');
}

function renderChatMessage(message, status = 'done') {
  const isUser = message.role === 'user';
  const roleClass = isUser ? 'user' : 'assistant';

  if (!isUser && status === 'pending' && elements.chatMessages?.lastElementChild) {
    const last = elements.chatMessages.lastElementChild;
    if (last.classList.contains('assistant')) {
      last.textContent = message.content || '';
      last.style.opacity = '0.7';
      last.dataset.pending = '1';
      return;
    }
  }

  if (!isUser && status === 'done' && elements.chatMessages?.lastElementChild) {
    const last = elements.chatMessages.lastElementChild;
    if (last.classList.contains('assistant') && last.dataset.pending === '1') {
      last.textContent = message.content || '';
      last.style.opacity = '1';
      last.removeAttribute('data-pending');
      return;
    }
  }

  const messageNode = document.createElement('div');
  messageNode.className = `message ${roleClass}`;
  if (status === 'pending') {
    messageNode.style.opacity = '0.7';
    messageNode.dataset.pending = '1';
  }
  messageNode.textContent = message.content || '';
  elements.chatMessages.append(messageNode);
  elements.chatMessages.scrollTop = elements.chatMessages.scrollHeight;
}

function switchTab(tabName) {
  const isSummary = tabName === 'summary';
  if (elements.summaryPanel) {
    elements.summaryPanel.hidden = !isSummary;
    elements.summaryPanel.classList.toggle('active', isSummary);
  }
  if (elements.chatPanel) {
    elements.chatPanel.hidden = isSummary;
    elements.chatPanel.classList.toggle('active', !isSummary);
  }
  if (elements.summaryTabBtn) {
    elements.summaryTabBtn.classList.toggle('active', isSummary);
    elements.summaryTabBtn.setAttribute('aria-selected', String(isSummary));
  }
  if (elements.chatTabBtn) {
    elements.chatTabBtn.classList.toggle('active', !isSummary);
    elements.chatTabBtn.setAttribute('aria-selected', String(!isSummary));
  }

  if (isSummary && !activeState.summary) {
    setStatus('No summary available for this tab yet. Click Analyze page to create one.', 'info');
    if (elements.overallSummary) {
      elements.overallSummary.innerHTML = '';
    }
    if (elements.sectionsContainer) {
      elements.sectionsContainer.innerHTML = '';
    }
  }
}

function setTabLabelVisibility() {
  const hasSummary = Boolean(activeState.summary);
  if (elements.summaryTabBtn) {
    elements.summaryTabBtn.disabled = false;
    elements.summaryTabBtn.setAttribute('aria-disabled', 'false');
    elements.summaryTabBtn.classList.toggle('disabled', !hasSummary);
  }
}

async function getCurrentTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  return active || null;
}

async function fetchConfigDefaults() {
  const response = await chrome.runtime.sendMessage({ type: RUNTIME_MESSAGE_TYPES.CONFIG_GET });
  if (response?.ok && response.payload?.settings) {
    elements.visibleOnly.checked = Boolean(response.payload.settings.visibleOnlyDefault);
  }
}

function applyContext(context) {
  if (!context) {
    activeChatContext = null;
    return;
  }
  activeChatContext = context;
  switchTab('chat');
  renderContextIntoInput(context);
}

function renderContextIntoInput(context) {
  if (!context || !elements.chatInput) return;
  const text = context.selectedText ? context.selectedText.slice(0, 120) : '';
  const section = context.sectionTitle ? ` (${context.sectionTitle})` : '';
  elements.chatInput.value = text
    ? `Question about${section}: ${text}`
    : `Ask about ${context.sectionTitle || 'selected content'}.`;
  elements.chatInput.focus();
  elements.chatInput.setSelectionRange(0, elements.chatInput.value.length);
}

function setChatContext(context) {
  if (!context) {
    activeChatContext = null;
    return;
  }
  activeChatContext = context;
  renderContextIntoInput(context);
}

function isSameTab(tabId) {
  return Number(tabId) === Number(activeTabId);
}

async function requestSummary(force = false, targetTabId = null) {
  if (isChatLocked) {
    setStatus('Please wait for the current request to finish.', 'error');
    return;
  }

  const requestedTabId = Number(targetTabId);
  const activeTab = targetTabId == null ? await getCurrentTab() : { id: Number.isFinite(requestedTabId) ? requestedTabId : null };
  if (!activeTab?.id) {
    setStatus('No active web page tab.', 'error');
    return;
  }

  activeTabId = activeTab.id;
  isChatLocked = true;
  setStatus('Reading page sections...');
  renderSummary(activeState.page, activeState.summary);

  const response = await chrome.runtime.sendMessage({
    type: RUNTIME_MESSAGE_TYPES.SUMMARIZE_REQUEST,
    payload: {
      tabId: activeTabId,
      visibleOnly: elements.visibleOnly.checked,
      force,
    },
  });

  isChatLocked = false;
  if (!response?.ok) {
    setStatus(`Summary failed: ${response.error}`, 'error');
    return;
  }

  const payload = response.payload;
  if (payload?.result) {
    if (payload.result.overallSummary === undefined) {
      setStatus('Received summary in unexpected format.', 'error');
      return;
    }
  }
}

async function sendChat() {
  const text = (elements.chatInput.value || '').trim();
  if (!text || !activeTabId) {
    return;
  }
  isChatLocked = true;
  elements.sendChat.disabled = true;
  const message = {
    role: 'user',
    content: text,
  };

  const response = await chrome.runtime.sendMessage({
    type: RUNTIME_MESSAGE_TYPES.CHAT_REQUEST,
    payload: {
      tabId: activeTabId,
      message: text,
      context: activeChatContext || {},
    },
  });

  isChatLocked = false;
  elements.sendChat.disabled = false;
  if (!response?.ok) {
    renderChatMessage({
      role: 'assistant',
      content: `Could not send chat: ${response.error}`,
    });
    return;
  }

  elements.chatInput.value = '';
}

function bindEvents() {
  elements.analyzeBtn?.addEventListener('click', () => requestSummary(false));
  elements.refreshBtn?.addEventListener('click', () => requestSummary(true));
  elements.visibleOnly?.addEventListener('change', () => requestSummary(false));
  const openOptions = async () => {
    await chrome.runtime.openOptionsPage();
  };
  elements.settingsBtn?.addEventListener('click', openOptions);
  elements.openOptionsBtn?.addEventListener('click', openOptions);

  elements.summaryTabBtn?.addEventListener('click', () => switchTab('summary'));
  elements.chatTabBtn?.addEventListener('click', () => switchTab('chat'));

  elements.sendChat?.addEventListener('click', () => sendChat());
  elements.chatInput?.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      sendChat();
    }
  });
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message || typeof message !== 'object') return;

  if (message.type === RUNTIME_MESSAGE_TYPES.SUMMARIZE_RESULT) {
    const tabId = Number(message.payload?.tabId);
    if (Number.isFinite(tabId) && message.payload?.result) {
      const cachedPayload = getTabState(tabId) || {};
      setTabState(tabId, {
        ...cachedPayload,
        summary: message.payload.result,
        page: message.payload.page || cachedPayload.page || null,
      });
    }

    if (!isSameTab(message.payload?.tabId)) return;

    if (message.payload?.status === 'started' || message.payload?.stage === 'extracting') {
      setStatus('Extracting page sections...');
      return;
    }

    if (!message.payload?.result) {
      setStatus('Summary result is missing.', 'error');
      return;
    }

    activeTabId = message.payload.tabId;
    const page = message.payload.page || {};
    const result = message.payload.result || {};

    activeState = { summary: result, page };
    renderSummary(page, result);
    setTabLabelVisibility();
    return;
  }

  if (message.type === RUNTIME_MESSAGE_TYPES.CHAT_RESULT) {
    const tabId = Number(message.payload?.tabId);
    if (!Number.isFinite(tabId)) return;

    const previous = getTabState(tabId) || {};
    const existingMessages = Array.isArray(previous.chatMessages) ? [...previous.chatMessages] : [];
    if (message.payload?.message?.role && message.payload?.message?.content) {
      existingMessages.push({
        role: message.payload.message.role,
        content: String(message.payload.message.content || ''),
      });
    }
    setTabState(tabId, {
      ...previous,
      chatMessages: existingMessages.slice(-MAX_CACHED_CHAT_MESSAGES),
    });

    if (!isSameTab(message.payload?.tabId)) return;

    const messagePayload = message.payload.message;
    if (!messagePayload) return;

    if (message.payload.status === 'pending') {
      renderChatMessage(messagePayload, 'pending');
    } else {
      renderChatMessage(messagePayload, 'done');
    }

    if (message.payload.status === 'done') {
      isChatLocked = false;
      elements.sendChat.disabled = false;
    }
    return;
  }

  if (message.type === RUNTIME_MESSAGE_TYPES.CHAT_CONTEXT) {
    if (!isSameTab(message.payload?.tabId)) return;
    applyContext(message.payload?.context || null);
    renderChatMessage({
      role: 'assistant',
      content: `Context loaded from page selection. Ask a focused follow-up when ready.`,
    });
    return;
  }

  if (message.type === RUNTIME_MESSAGE_TYPES.SUMMARIZE_ERROR) {
    if (!isSameTab(message.payload?.tabId)) return;
    setStatus(message.payload?.message || 'An error occurred.', 'error');
  }
});

async function initialize() {
  bindEvents();
  await fetchConfigDefaults();
  const activeTab = await getCurrentTab();
  activeTabId = activeTab?.id || null;
  if (activeTabId) {
    const context = await chrome.runtime.sendMessage({
      type: RUNTIME_MESSAGE_TYPES.CHAT_CONTEXT_GET,
      payload: { tabId: activeTabId },
    });
    if (context?.ok && context.payload) {
      applyContext(context.payload);
    }
    await requestSummary(false);
    setTabLabelVisibility();
  } else {
    setStatus('Open this panel while viewing a page to start.', 'error');
  }
}

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  await switchToTab(activeInfo.tabId);
});

initialize();
