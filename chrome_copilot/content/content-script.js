(() => {
  const EXCLUDED_SELECTOR = 'script, style, noscript, template, svg, canvas, iframe, img, video, audio, object, embed';
  const NON_CONTENT_SELECTOR = 'nav, header, footer, aside';

  let bubble = null;
  let bubbleHideTimer = null;
  let currentSelectionText = '';

  function isHidden(node) {
    const style = window.getComputedStyle(node);
    return style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0;
  }

  function isVisibleNode(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    const element = node;
    const rect = element.getBoundingClientRect();
    const inViewport = rect.width > 0 && rect.height > 0;
    return inViewport && !isHidden(element);
  }

  function hasExcludedParent(node) {
    if (!(node instanceof Element)) return false;
    return !!node.closest(EXCLUDED_SELECTOR) || !!node.closest(NON_CONTENT_SELECTOR);
  }

  function textFromNodes(nodes, visibleOnly) {
    const chunks = [];
    for (const node of nodes) {
      if (!(node instanceof Element)) continue;
      if (hasExcludedParent(node)) continue;
      if (visibleOnly && !isVisibleNode(node)) continue;
      const text = node.textContent ? node.textContent.replace(/\s+/g, ' ').trim() : '';
      if (text) chunks.push(text);
    }
    return chunks.join('\n\n');
  }

  function cleanText(text) {
    if (!text) return '';
    return text.replace(/\s+/g, ' ').replace(/\u00a0/g, ' ').trim();
  }

  function visibleOnlyRoot(nodes, root) {
    return nodes
      .map((node) => ({ node, visible: isVisibleNode(node) }))
      .filter((entry) => entry.visible)
      .map((entry) => entry.node);
  }

  function getCandidateRoot() {
    const body = document.body || document.documentElement;
    const candidates = [];
    ['article', 'main'].forEach((selector) => {
      document.querySelectorAll(selector).forEach((node) => {
        if (!hasExcludedParent(node)) {
          candidates.push(node);
        }
      });
    });

    if (!candidates.length) {
      return body;
    }

    candidates.sort((a, b) => {
      const aText = cleanText(a.textContent || '').length;
      const bText = cleanText(b.textContent || '').length;
      return bText - aText;
    });

    return candidates[0];
  }

  function buildAnchor(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return '';
    const parts = [];
    let current = node;
    while (current && current !== document.documentElement && current.parentElement) {
      const tag = current.tagName.toLowerCase();
      const id = current.getAttribute('id');
      if (id) {
        parts.unshift(`${tag}#${CSS && CSS.escape ? CSS.escape(id) : id}`);
        break;
      }
      const siblings = Array.from(current.parentElement.children).filter(
        (child) => child.tagName === current.tagName,
      );
      const index = siblings.indexOf(current) + 1;
      parts.unshift(`${tag}:nth-of-type(${index})`);
      current = current.parentElement;
      if (parts.length > 8) break;
    }
    return parts.join(' > ');
  }

  function normalizeHeadingLevel(node) {
    const level = Number(String(node.tagName).toLowerCase().replace('h', ''));
    return Number.isNaN(level) ? 6 : level;
  }

  function shouldIgnoreText(text) {
    const cleaned = cleanText(text);
    return !cleaned || cleaned.length < 10;
  }

  function collectSections(payload = {}) {
    const visibleOnly = Boolean(payload.visibleOnly);
    const root = getCandidateRoot();
    const headingNodes = Array.from(root.querySelectorAll('h1,h2,h3,h4,h5,h6')).filter(
      (node) => node instanceof Element && !hasExcludedParent(node),
    );
    const sections = [];

    if (headingNodes.length > 0) {
      headingNodes.forEach((heading, index) => {
        const sectionNodes = [];
        let sibling = heading.nextElementSibling;
        while (sibling) {
          if (
            sibling.tagName &&
            /^H[1-6]$/.test(sibling.tagName) &&
            normalizeHeadingLevel(sibling) <= normalizeHeadingLevel(heading)
          ) {
            break;
          }
          if (sibling instanceof Element) {
            sectionNodes.push(sibling);
          }
          sibling = sibling.nextElementSibling;
        }

        if (visibleOnly) {
          const visibleSectionNodes = visibleOnlyRoot(sectionNodes, heading);
          sectionNodes.length = 0;
          sectionNodes.push(...visibleSectionNodes);
        }

        const title = cleanText(heading.textContent || `Section ${index + 1}`);
        const sectionText = cleanText(textFromNodes(sectionNodes, visibleOnly));
        if (shouldIgnoreText(sectionText)) {
          return;
        }

        const id = `h-${index + 1}-${title.toLowerCase().replace(/\s+/g, '-').slice(0, 60)}`;
        sections.push({
          id,
          title: title || `Section ${index + 1}`,
          level: normalizeHeadingLevel(heading),
          text: sectionText,
          anchor: buildAnchor(heading),
          charCount: sectionText.length,
        });
      });
    }

    if (!sections.length) {
      const blocks = Array.from(root.querySelectorAll('p, li, blockquote, dd, dt, pre'))
        .filter((node) => !hasExcludedParent(node));
      const fallback = [];
      const grouped = [];
      let buffer = [];
      let bufferWords = 0;

      for (const block of blocks) {
        const text = cleanText(block.textContent || '');
        if (!text) continue;
        const words = text.split(/\s+/).length;
        if (bufferWords + words > 900 && buffer.length) {
          grouped.push(buffer.join('\n\n'));
          buffer = [text];
          bufferWords = words;
        } else {
          buffer.push(text);
          bufferWords += words;
        }
      }
      if (buffer.length) {
        grouped.push(buffer.join('\n\n'));
      }

      grouped.forEach((chunk, index) => {
        const title = `Section ${index + 1}`;
        if (shouldIgnoreText(chunk)) return;
        const fake = document.createElement('div');
        fake.textContent = title;
        fallback.push({
          id: `s-${index + 1}`,
          title,
          level: 2,
          text: chunk,
          anchor: buildAnchor(fake),
          charCount: chunk.length,
        });
      });

      sections.push(...fallback);
    }

    // Merge very short sections into neighbor sections.
    const merged = [];
    for (const section of sections) {
      if (
        section.text.length < 120 &&
        merged.length &&
        merged[merged.length - 1].text.length < 1200
      ) {
        const previous = merged[merged.length - 1];
        previous.text = `${previous.text}\n\n${section.text}`;
        previous.charCount = previous.text.length;
      } else {
        merged.push({ ...section });
      }
    }

    const pageText = cleanText(root.textContent || '');
    const language = document.documentElement.getAttribute('lang') || navigator.language || 'en';

    return {
      url: window.location.href,
      title: document.title || 'Untitled',
      language,
      sections: merged.map((section) => ({
        ...section,
        text: section.text.slice(0, 12000),
        charCount: section.text.length,
      })),
      pageTextLength: pageText.length,
      signature: `${window.location.href}::${document.title || ''}::${merged.length}`,
      excerptBudget: 12000,
    };
  }

  function getPageSections(payload) {
    try {
      return collectSections(payload);
    } catch (_error) {
      return {
        url: window.location.href,
        title: document.title || 'Untitled',
        language: document.documentElement.getAttribute('lang') || navigator.language || 'en',
        sections: [],
        pageTextLength: 0,
        signature: `${window.location.href}::error`,
        excerptBudget: 12000,
      };
    }
  }

  function closestHeading(node) {
    if (!node) return null;
    const candidate = node instanceof Element ? node : node.parentElement;
    return candidate?.closest('h1, h2, h3, h4, h5, h6') || null;
  }

  function nearestSectionFromRange(range) {
    const payload = getPageSections({ visibleOnly: false });
    const anchor = buildAnchor(closestHeading(range.startContainer));
    return payload.sections.find((section) => section.anchor === anchor) || payload.sections[0] || null;
  }

  function createBubble() {
    const element = document.createElement('div');
    element.setAttribute('data-page-copilot', 'selection-bubble');
    element.style.cssText = [
      'position: fixed',
      'z-index: 2147483647',
      'background: #111827',
      'color: #fff',
      'font: 13px/1.3 ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif',
      'padding: 8px 10px',
      'border-radius: 10px',
      'box-shadow: 0 8px 20px rgba(0,0,0,0.35)',
      'display: none',
      'align-items: center',
      'gap: 8px',
      'max-width: min(280px, calc(100vw - 24px))',
      'pointer-events: auto',
    ].join(';');

    const label = document.createElement('span');
    label.textContent = 'Ask Page Copilot';

    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Ask AI';
    button.style.cssText = [
      'border: 0',
      'background: #22c55e',
      'color: #fff',
      'font-weight: 600',
      'padding: 6px 10px',
      'border-radius: 999px',
      'cursor: pointer',
    ].join(';');

    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '✕';
    close.style.cssText = [
      'border: 0',
      'background: transparent',
      'color: #d1d5db',
      'font-size: 16px',
      'cursor: pointer',
      'line-height: 1',
    ].join(';');

    element.append(label, button, close);

    button.addEventListener('click', async () => {
      const selection = window.getSelection();
      const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
      const section = range ? nearestSectionFromRange(range) : null;
      const selectedText = selection ? selection.toString().trim() : '';

      if (selectedText && selectedText.length >= 8) {
        if (!chrome?.runtime?.id) {
          showBubbleNotice('Page Copilot context reset. Reload this tab and try again.');
          hideBubble();
          return;
        }

        const payload = {
          selectedText,
          pageTitle: document.title || 'Untitled',
          pageUrl: window.location.href,
          sectionContext: section
            ? {
                id: section.id,
                title: section.title,
                text: section.text,
              }
            : null,
        };

        try {
          const response = await new Promise((resolve, reject) => {
            chrome.runtime.sendMessage(
              {
                type: 'selection.snapshot',
                payload,
              },
              (response) => {
                if (chrome.runtime.lastError) {
                  reject(chrome.runtime.lastError);
                  return;
                }
                resolve(response);
              },
            );
          });

          if (!response || response.ok === false) {
            console.error('[Page Copilot] Failed to open context:', response?.error);
            showBubbleNotice(`Could not open Page Copilot: ${response?.error || 'Unknown error'}.`);
          } else if (response.payload?.opened) {
            hideBubble();
          } else if (response.payload?.requiresUserGesture) {
            showBubbleNotice('Page Copilot context saved. Open the extension (Cmd+Shift+Y on Mac, Ctrl+Shift+Y elsewhere, or toolbar icon) to continue.');
          } else if (response.payload?.reason) {
            showBubbleNotice(`Could not open side panel: ${response.payload.reason}.`);
          } else {
            hideBubble();
          }
        } catch (error) {
          console.error('[Page Copilot] Extension context error while opening chat:', error);
          const errorMessage = String(error?.message || error || '');
          if (errorMessage.includes('Extension context invalidated')) {
            showBubbleNotice('Page Copilot context reset. Please refresh this tab and try again.');
          } else {
            showBubbleNotice(`Could not open Page Copilot: ${errorMessage || 'Unknown error'}.`);
          }
        }
        hideBubble();
      } else {
        hideBubble();
      }
    });

    close.addEventListener('click', hideBubble);
    document.documentElement.appendChild(element);
    return element;
  }

  function showBubble(x, y) {
    if (!bubble) {
      bubble = createBubble();
    }

    if (bubbleHideTimer) {
      clearTimeout(bubbleHideTimer);
      bubbleHideTimer = null;
    }

    const left = Math.max(12, Math.min(window.innerWidth - 300, x));
    const top = Math.max(12, Math.min(window.innerHeight - 42, y));
    bubble.style.left = `${left}px`;
    bubble.style.top = `${top}px`;
    bubble.style.display = 'flex';
  }

  function hideBubble() {
    if (!bubble) return;
    bubble.style.display = 'none';
    bubbleHideTimer = window.setTimeout(() => {
      if (bubble) {
        bubble.remove();
        bubble = null;
      }
    }, 120);
  }

  function showBubbleNotice(message) {
    const notice = document.createElement('div');
    notice.textContent = message;
    notice.style.cssText = [
      'position: fixed',
      'top: 12px',
      'left: 12px',
      'z-index: 2147483647',
      'background: #111827',
      'color: #f9fafb',
      'padding: 8px 12px',
      'border-radius: 8px',
      'font: 12px/1.4 ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif',
      'border: 1px solid #374151',
      'max-width: min(360px, calc(100vw - 24px))',
    ].join(';');
    document.documentElement.appendChild(notice);
    window.setTimeout(() => {
      notice.remove();
    }, 3200);
  }

  function onSelectionChange() {
    const selection = window.getSelection();
    const text = selection ? selection.toString().trim() : '';

    if (!text || text.length < 10) {
      hideBubble();
      currentSelectionText = '';
      return;
    }

    if (text === currentSelectionText) {
      return;
    }
    currentSelectionText = text;

    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const x = rect.left + window.scrollX + Math.min(200, rect.width / 2);
    const y = rect.bottom + window.scrollY + 8;

    showBubble(x, y);
  }

  window.addEventListener('mousedown', (event) => {
    if (!bubble) return;
    if (!(event.target instanceof Element) || !event.target.closest('[data-page-copilot="selection-bubble"]')) {
      hideBubble();
    }
  });

  window.addEventListener('scroll', hideBubble, { passive: true });
  window.addEventListener('resize', hideBubble, { passive: true });

  document.addEventListener('selectionchange', () => {
    if (bubbleHideTimer) {
      clearTimeout(bubbleHideTimer);
    }
    bubbleHideTimer = window.setTimeout(() => onSelectionChange(), 80);
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') {
      sendResponse({ ok: false, error: 'Invalid message' });
      return;
    }

    if (message.type === 'extract.sections') {
      const payload = message.payload || {};
      const sections = getPageSections(payload);
      sendResponse({
        ok: true,
        payload: sections,
      });
      return;
    }

    sendResponse({ ok: false, error: 'Unsupported message' });
  });
})();
