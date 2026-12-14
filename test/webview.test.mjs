import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const WEBVIEW_JS_PATH = path.resolve('media/webview.js');

function createClassList(el) {
  const set = () =>
    new Set(
      String(el._className || '')
        .split(/\s+/)
        .filter(Boolean)
    );
  const sync = (s) => {
    el._className = [...s].join(' ');
  };
  return {
    add(...names) {
      const s = set();
      for (const n of names) s.add(n);
      sync(s);
    },
    remove(...names) {
      const s = set();
      for (const n of names) s.delete(n);
      sync(s);
    },
    toggle(name, force) {
      const s = set();
      const has = s.has(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next) s.add(name);
      else s.delete(name);
      sync(s);
      return next;
    },
    contains(name) {
      return set().has(name);
    }
  };
}

function matchesSimpleSelector(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  if (sel === ':popover-open') {
    return Boolean(el._popoverOpen);
  }
  let remaining = sel.trim();
  const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(remaining);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
    remaining = remaining.slice(tagMatch[1].length);
  }
  const idMatches = [...remaining.matchAll(/#([a-zA-Z0-9_-]+)/g)];
  for (const m of idMatches) {
    if (el.id !== m[1]) return false;
  }
  const classMatches = [...remaining.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
  for (const m of classMatches) {
    if (!el.classList.contains(m[1])) return false;
  }
  const attrMatches = [...remaining.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)];
  for (const m of attrMatches) {
    const val = el.getAttribute(m[1]);
    if (m[2] !== undefined ? val !== m[2] : val === null) return false;
  }
  return true;
}

function createDomEnvironment() {
  const rafQueue = [];
  const timers = [];
  let nextTimerId = 1;
  const postedMessages = [];
  let persistedState = {};

  class StubNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.childNodes = [];
      this.parentNode = null;
      this._listeners = new Map();
    }

    get firstChild() {
      return this.childNodes[0] || null;
    }

    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
        ? this.parentNode.childNodes[idx + 1]
        : null;
    }

    get children() {
      return this.childNodes.filter((c) => c.nodeType === 1);
    }

    appendChild(child) {
      return this.insertBefore(child, null);
    }

    insertBefore(child, ref) {
      if (child.nodeType === 11) {
        const items = [...child.childNodes];
        for (const item of items) {
          this.insertBefore(item, ref);
        }
        return child;
      }
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      if (ref) {
        const idx = this.childNodes.indexOf(ref);
        if (idx >= 0) {
          this.childNodes.splice(idx, 0, child);
          return child;
        }
      }
      this.childNodes.push(child);
      return child;
    }

    replaceChild(newChild, oldChild) {
      this.insertBefore(newChild, oldChild);
      if (oldChild && oldChild.parentNode === this) {
        this.removeChild(oldChild);
      }
      return oldChild;
    }

    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }

    remove() {
      if (this.parentNode) {
        this.parentNode.removeChild(this);
      }
    }

    contains(node) {
      if (node === this) return true;
      for (const child of this.childNodes) {
        if (child === node || (typeof child.contains === 'function' && child.contains(node))) {
          return true;
        }
      }
      return false;
    }

    addEventListener(type, fn, capture = false) {
      const list = this._listeners.get(type) || [];
      list.push({ fn, capture: Boolean(capture) });
      this._listeners.set(type, list);
    }

    dispatchEvent(event) {
      event.target = event.target || this;
      event.defaultPrevented = Boolean(event.defaultPrevented);
      event.preventDefault = () => {
        event.defaultPrevented = true;
      };
      event.stopPropagation = () => {
        event._stopped = true;
      };
      event.stopImmediatePropagation = () => {
        event._stopped = true;
        event._stoppedImmediate = true;
      };

      const path = [];
      let cur = this;
      while (cur) {
        path.push(cur);
        cur = cur.parentNode;
      }
      if (this.ownerDocument && path[path.length - 1] !== this.ownerDocument) {
        path.push(this.ownerDocument);
      }

      for (let i = path.length - 1; i >= 0; i -= 1) {
        const node = path[i];
        event.currentTarget = node;
        const listeners = node._listeners.get(event.type) || [];
        for (const entry of listeners) {
          if (entry.capture) {
            entry.fn.call(node, event);
            if (event._stoppedImmediate) return !event.defaultPrevented;
          }
        }
        if (event._stopped) return !event.defaultPrevented;
      }

      for (let i = 0; i < path.length; i += 1) {
        const node = path[i];
        event.currentTarget = node;
        const listeners = node._listeners.get(event.type) || [];
        for (const entry of listeners) {
          if (!entry.capture) {
            entry.fn.call(node, event);
            if (event._stoppedImmediate) return !event.defaultPrevented;
          }
        }
        if (event._stopped || event.bubbles === false) break;
      }

      return !event.defaultPrevented;
    }
  }

  class StubText extends StubNode {
    constructor(text, ownerDocument) {
      super(3);
      this.nodeValue = String(text);
      this.ownerDocument = ownerDocument;
    }

    get textContent() {
      return this.nodeValue;
    }

    set textContent(v) {
      this.nodeValue = String(v ?? '');
    }
  }

  class StubDocumentFragment extends StubNode {
    constructor(ownerDocument) {
      super(11);
      this.ownerDocument = ownerDocument;
    }
  }

  class StubElement extends StubNode {
    constructor(tagName, ownerDocument) {
      super(1);
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this._className = '';
      this.classList = createClassList(this);
      this._attrs = new Map();
      this.style = {};
      this.dataset = {};
      this.value = '';
      this.disabled = false;
      this.open = false;
      this._popoverOpen = false;
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.scrollHeight = 100;
      this.clientHeight = 100;
      this.tabIndex = 0;
      this.selectionStart = 0;
    }

    get id() {
      return this._attrs.get('id') || '';
    }

    set id(val) {
      this._attrs.set('id', String(val));
    }

    get className() {
      return this._className;
    }

    set className(val) {
      this._className = String(val || '');
    }

    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    }

    set textContent(val) {
      for (const c of this.childNodes) {
        c.parentNode = null;
      }
      this.childNodes = [];
      const str = String(val ?? '');
      if (str !== '') {
        this.appendChild(new StubText(str, this.ownerDocument));
      }
    }

    setAttribute(name, value) {
      const str = String(value);
      this._attrs.set(name, str);
      if (name === 'class') {
        this._className = str;
      } else if (name.startsWith('data-')) {
        const camel = name
          .slice(5)
          .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = str;
      }
    }

    getAttribute(name) {
      if (name === 'class') return this._className;
      if (name === 'id') return this._attrs.get('id') ?? null;
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }

    removeAttribute(name) {
      this._attrs.delete(name);
    }

    hasAttribute(name) {
      return this._attrs.has(name);
    }

    matches(selector) {
      return matchesSimpleSelector(this, selector);
    }

    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }

    querySelectorAll(selector) {
      const parts = selector.trim().split(/\s+/);
      let currentSet = [this];
      for (const part of parts) {
        const nextSet = [];
        const seen = new Set();
        const visit = (node) => {
          for (const child of node.childNodes) {
            if (child.nodeType === 1) {
              if (matchesSimpleSelector(child, part) && !seen.has(child)) {
                seen.add(child);
                nextSet.push(child);
              }
              visit(child);
            }
          }
        };
        for (const root of currentSet) {
          visit(root);
        }
        currentSet = nextSet;
      }
      return currentSet;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    focus() {
      this.ownerDocument.activeElement = this;
    }

    select() {
      this.ownerDocument.activeElement = this;
    }

    scrollIntoView() {}

    getBoundingClientRect() {
      return { top: 0, left: 0, width: 100, height: 30, bottom: 30, right: 100 };
    }

    showPopover() {
      this._popoverOpen = true;
      this.dispatchEvent({ type: 'toggle', newState: 'open', bubbles: false });
    }

    hidePopover() {
      this._popoverOpen = false;
      this.dispatchEvent({ type: 'toggle', newState: 'closed', bubbles: false });
    }

    click() {
      const ok = this.dispatchEvent({ type: 'click', bubbles: true });
      if (ok && this.tagName === 'BUTTON' && this.getAttribute('type') === 'submit') {
        const form = this.closest('form');
        if (form) form.requestSubmit();
      }
      if (
        ok &&
        this.tagName === 'BUTTON' &&
        this.getAttribute('popovertarget')
      ) {
        const target = this.ownerDocument.getElementById(
          this.getAttribute('popovertarget')
        );
        if (target) {
          if (target._popoverOpen) target.hidePopover();
          else target.showPopover();
        }
      }
    }

    requestSubmit() {
      this.dispatchEvent({ type: 'submit', bubbles: true });
    }

    setSelectionRange(start) {
      this.selectionStart = start;
    }
  }

  class StubHTMLElement extends StubElement {}
  StubHTMLElement.prototype.popover = null;
  class StubHTMLButtonElement extends StubHTMLElement {}

  const document = new StubNode(9);
  document.ownerDocument = document;
  document.activeElement = null;
  document.execCommand = () => false;

  const body = new StubHTMLElement('body', document);
  document.body = body;
  document.appendChild(body);

  const byId = new Map();
  document.createElement = (tag) => {
    const El = tag.toLowerCase() === 'button' ? StubHTMLButtonElement : StubHTMLElement;
    return new El(tag, document);
  };
  document.createTextNode = (text) => new StubText(text, document);
  document.createDocumentFragment = () => new StubDocumentFragment(document);
  document.getElementById = (id) => byId.get(id) || null;
  document.elementFromPoint = () => null;

  function makeEl(tag, id, attrs = {}, parent = body) {
    const el = document.createElement(tag);
    if (id) {
      el.id = id;
      byId.set(id, el);
    }
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    if (parent) {
      parent.appendChild(el);
    }
    return el;
  }

  makeEl('span', 'chat-title', { class: 'topbar-title' });
  makeEl('button', 'new-chat-btn', { type: 'button' });
  makeEl('button', 'history-toggle-btn', { type: 'button' });
  makeEl('button', 'settings-toggle-btn', { type: 'button' });

  makeEl('section', 'settings-panel', { class: 'settings-panel hidden' });
  makeEl('input', 'base-url-input');
  makeEl('input', 'api-key-input');
  makeEl('span', 'api-key-badge');
  makeEl('input', 'default-model-input');
  makeEl('input', 'max-agent-steps-input');
  makeEl('input', 'command-timeout-input');
  makeEl('button', 'save-settings-btn', { type: 'button' });
  makeEl('button', 'clear-key-btn', { type: 'button' });
  makeEl('p', 'connection-status');

  const historyPanel = makeEl('section', 'history-panel', { class: 'history-panel hidden' });
  makeEl('button', 'clear-history-btn', { type: 'button' }, historyPanel);
  makeEl('input', 'history-search-input', {}, historyPanel);
  makeEl('div', 'history-list', {}, historyPanel);

  makeEl('div', 'status-banner', { class: 'status-banner hidden' });
  const messagesList = makeEl('main', 'messages-list', { class: 'messages-list' });
  const emptyState = makeEl('div', 'empty-state', { class: 'empty-state' }, messagesList);
  makeEl('button', 'empty-history-btn', { type: 'button', class: 'hidden' }, emptyState);

  const skillPickerMenu = makeEl('div', 'skill-picker-menu', { class: 'skill-picker hidden' });
  makeEl('span', 'skill-picker-count', {}, skillPickerMenu);
  makeEl('button', 'refresh-skills-btn', { type: 'button' }, skillPickerMenu);
  makeEl('div', 'skill-picker-list', {}, skillPickerMenu);

  const chatForm = makeEl('form', 'chat-form');
  makeEl('div', 'attachments-row', { class: 'attachments-row hidden' }, chatForm);
  makeEl('textarea', 'prompt-input', {}, chatForm);
  const modeMenuTrigger = makeEl('button', 'mode-menu-trigger', { type: 'button' }, chatForm);
  makeEl('span', 'mode-trigger-label', {}, modeMenuTrigger);
  const modeMenuPopover = makeEl('div', 'mode-menu-popover', { popover: 'auto' }, chatForm);
  const modeMenu = makeEl('div', 'mode-menu', {}, modeMenuPopover);
  for (const modeId of ['ask', 'agent', 'agent-auto']) {
    makeEl('button', null, { type: 'button', class: 'mode-option', 'data-mode': modeId }, modeMenu);
  }

  const modelMenuTrigger = makeEl('button', 'model-menu-trigger', { type: 'button' }, chatForm);
  makeEl('span', 'model-trigger-label', {}, modelMenuTrigger);
  const modelMenuPopover = makeEl('div', 'model-menu-popover', { popover: 'auto' }, chatForm);
  makeEl('button', 'refresh-models-btn', { type: 'button' }, modelMenuPopover);
  makeEl('input', 'model-search-input', {}, modelMenuPopover);
  makeEl('div', 'model-list', {}, modelMenuPopover);

  makeEl('button', 'attach-skill-btn', { type: 'button' }, chatForm);
  makeEl('button', 'attach-file-btn', { type: 'button' }, chatForm);
  makeEl('button', 'attach-selection-btn', { type: 'button' }, chatForm);
  makeEl('button', 'stop-btn', { type: 'button', class: 'hidden' }, chatForm);
  makeEl('button', 'send-btn', { type: 'submit' }, chatForm);

  const windowListeners = new Map();
  const windowObj = {
    innerHeight: 800,
    innerWidth: 400,
    addEventListener(type, fn) {
      const list = windowListeners.get(type) || [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    dispatchMessage(data) {
      for (const fn of windowListeners.get('message') || []) {
        fn({ data });
      }
    }
  };

  const clipboardMock = {
    writeText: async () => {}
  };

  const sandbox = {
    window: windowObj,
    document,
    Node: StubNode,
    Element: StubElement,
    HTMLElement: StubHTMLElement,
    HTMLButtonElement: StubHTMLButtonElement,
    navigator: { clipboard: clipboardMock },
    CSS: { supports: () => true },
    acquireVsCodeApi: () => ({
      postMessage(msg) {
        postedMessages.push(msg);
      },
      getState() {
        return persistedState;
      },
      setState(next) {
        persistedState = next;
      }
    }),
    requestAnimationFrame(fn) {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
    setInterval() {
      return 1;
    },
    clearInterval() {},
    Date,
    Math,
    JSON,
    String,
    Number,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    WeakMap,
    RegExp,
    Error
  };

  return {
    sandbox,
    document,
    window: windowObj,
    postedMessages,
    clipboardMock,
    flushRaf() {
      while (rafQueue.length > 0) {
        const fn = rafQueue.shift();
        fn();
      }
    },
    runTimers(minDelay = 0) {
      for (const t of [...timers]) {
        if (!t.cleared && t.delay >= minDelay) {
          t.cleared = true;
          t.fn();
        }
      }
    },
    timers
  };
}

async function bootWebview() {
  const source = await fs.readFile(WEBVIEW_JS_PATH, 'utf8');
  const env = createDomEnvironment();
  vm.runInNewContext(source, env.sandbox, { filename: 'media/webview.js' });
  return env;
}

test('#3 chatForm submit preserves promptInput when blocked and clears only after sendPrompt succeeds', async () => {
  const env = await bootWebview();
  const { document, window, postedMessages } = env;
  const promptInput = document.getElementById('prompt-input');
  const chatForm = document.getElementById('chat-form');
  const statusBanner = document.getElementById('status-banner');

  // 1. No model selected -> prompt must be preserved
  promptInput.value = 'Explain this bug';
  chatForm.requestSubmit();
  assert.equal(promptInput.value, 'Explain this bug');
  assert.equal(
    postedMessages.some((m) => m.type === 'sendMessage'),
    false
  );
  assert.match(statusBanner.textContent, /Select a model/);

  // 2. Load models (picks default/first model)
  window.dispatchMessage({
    type: 'modelsLoaded',
    resolvedUrl: 'http://localhost:11434/v1',
    models: [{ id: 'gpt-4o', ownedBy: 'openai' }]
  });

  // 3. Empty/whitespace -> no sendMessage
  promptInput.value = '   ';
  chatForm.requestSubmit();
  assert.equal(promptInput.value, '   ');
  assert.equal(
    postedMessages.some((m) => m.type === 'sendMessage'),
    false
  );

  // 4. Valid submit -> clears promptInput and sends message
  promptInput.value = 'Explain this bug';
  chatForm.requestSubmit();
  assert.equal(promptInput.value, '');
  const sent = postedMessages.filter((m) => m.type === 'sendMessage');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].userDisplayText, 'Explain this bug');

  // 5. While streaming -> promptInput is preserved and not sent
  promptInput.value = 'Follow up while streaming';
  chatForm.requestSubmit();
  assert.equal(promptInput.value, 'Follow up while streaming');
  assert.equal(postedMessages.filter((m) => m.type === 'sendMessage').length, 1);
});

test('#9 incremental streaming updates only active assistant article and preserves earlier DOM, scrollLeft, and details state', async () => {
  const env = await bootWebview();
  const { document, window, postedMessages } = env;

  window.dispatchMessage({
    type: 'modelsLoaded',
    resolvedUrl: 'http://localhost:11434/v1',
    models: [{ id: 'gpt-4o', ownedBy: 'openai' }]
  });

  // Load prior session with reasoning + code block
  window.dispatchMessage({
    type: 'sessionLoaded',
    session: {
      id: 'sess-1',
      title: 'Existing chat',
      model: 'gpt-4o',
      uiMessages: [
        { role: 'user', displayText: 'Earlier question' },
        {
          role: 'assistant',
          model: 'gpt-4o',
          displayText: '```ts\nconst x = 1;\n```',
          reasoning: 'Prior thought'
        }
      ]
    }
  });

  const messagesList = document.getElementById('messages-list');
  assert.equal(messagesList.children.length, 2);
  const firstUserArticle = messagesList.children[0];
  const firstAssistantArticle = messagesList.children[1];
  const firstPre = firstAssistantArticle.querySelector('pre');
  const firstDetails = firstAssistantArticle.querySelector('.reasoning-details');
  assert.ok(firstPre);
  assert.ok(firstDetails);
  firstPre.scrollLeft = 84;
  firstDetails.open = true;
  firstDetails.dispatchEvent({ type: 'toggle', bubbles: false });

  // Send second prompt
  const promptInput = document.getElementById('prompt-input');
  promptInput.value = 'Second question';
  document.getElementById('chat-form').requestSubmit();

  const sendMsg = postedMessages.find((m) => m.type === 'sendMessage');
  assert.ok(sendMsg);
  const reqId = sendMsg.requestId;

  assert.equal(messagesList.children.length, 4);
  const activeArticle = messagesList.children[3];
  assert.equal(messagesList.children[0], firstUserArticle);
  assert.equal(messagesList.children[1], firstAssistantArticle);

  // Stream reasoning, delta, agentStep, toolCallUpdate, delta, streamEnd
  window.dispatchMessage({ type: 'streamReasoning', requestId: reqId, delta: 'Thinking... ' });
  env.flushRaf();

  const activeReasoning = activeArticle.querySelector('.reasoning-details');
  assert.ok(activeReasoning);
  activeReasoning.open = true;
  activeReasoning.dispatchEvent({ type: 'toggle', bubbles: false });

  window.dispatchMessage({
    type: 'streamDelta',
    requestId: reqId,
    delta: '```js\nconsole.log(1);\n```\n\nMore'
  });
  env.flushRaf();

  const activePre = activeArticle.querySelector('pre');
  assert.ok(activePre);
  activePre.scrollLeft = 33;

  window.dispatchMessage({
    type: 'agentStep',
    requestId: reqId,
    step: 2,
    maxSteps: 10
  });
  env.flushRaf();

  window.dispatchMessage({
    type: 'toolCallUpdate',
    requestId: reqId,
    toolCallId: 'tc-1',
    name: 'read_file',
    summary: 'Read foo.ts',
    status: 'done',
    resultPreview: '10 lines'
  });

  window.dispatchMessage({
    type: 'streamDelta',
    requestId: reqId,
    delta: ' text'
  });
  env.flushRaf();

  const bodyBeforeEnd = activeArticle.querySelector('.message-body');

  window.dispatchMessage({ type: 'streamEnd', requestId: reqId });

  // Earlier messages untouched
  assert.equal(messagesList.children[0], firstUserArticle);
  assert.equal(messagesList.children[1], firstAssistantArticle);
  assert.equal(firstAssistantArticle.querySelector('pre'), firstPre);
  assert.equal(firstPre.scrollLeft, 84);
  assert.equal(firstDetails.open, true);

  // Active article updated in place
  assert.equal(messagesList.children[3], activeArticle);
  assert.equal(activeArticle.classList.contains('is-streaming'), false);
  assert.equal(activeArticle.querySelector('.live-activity-bar'), null);
  assert.equal(activeArticle.querySelector('.step-badge'), null);
  assert.equal(activeReasoning.open, true);
  assert.equal(activeArticle.querySelector('pre').scrollLeft, 33);
  assert.equal(activeArticle.querySelector('.message-body'), bodyBeforeEnd);
});

test('#11 markdown renders GFM tables, blockquotes, hr, nested inline, arithmetic safety, balanced URLs, and list code/continuations', async () => {
  const env = await bootWebview();
  const { document, window } = env;

  const md = [
    '| Name | Align | Note |',
    '| :--- | :---: | ---: |',
    '| **A** \\| B | `x` | [TS](https://en.wikipedia.org/wiki/TypeScript_(language)) |',
    '',
    '> Quoted **line**',
    '> > Nested quote',
    '',
    '---',
    '',
    'Nested **bold with `code()`** and **bold with *italic*** end.',
    '',
    'Arithmetic 2 * 3 * 4 and 2*3 * 4 should stay plain, while *real italic* works.',
    '',
    '1. First step',
    '   continuation line',
    '    ```ts',
    '    const map = new Map<string, Array<number>>();',
    '    ```',
    '',
    '    After code paragraph.',
    '2. Second step',
    '',
    '- Unordered item',
    '    ```bash',
    '    echo hi',
    '    ```'
  ].join('\n');

  window.dispatchMessage({
    type: 'sessionLoaded',
    session: {
      id: 'sess-md',
      title: 'MD',
      model: 'gpt-4o',
      uiMessages: [{ role: 'assistant', model: 'gpt-4o', displayText: md }]
    }
  });

  const body = document.getElementById('messages-list').querySelector('.message-body');

  // Table + wrapper
  const tableWrap = body.querySelector('.table-wrap');
  assert.ok(tableWrap);
  assert.equal(tableWrap.getAttribute('tabindex'), '0');
  assert.equal(tableWrap.getAttribute('role'), 'region');
  const table = tableWrap.querySelector('table');
  assert.ok(table);
  assert.ok(table.querySelector('thead'));
  assert.ok(table.querySelector('tbody'));
  const ths = table.querySelectorAll('th');
  assert.equal(ths.length, 3);
  assert.equal(ths[0].getAttribute('scope'), 'col');
  assert.equal(ths[1].style.textAlign, 'center');
  assert.equal(ths[2].style.textAlign, 'right');

  // Balanced link inside table cell
  const link = table.querySelector('a');
  assert.ok(link);
  assert.equal(link.href, 'https://en.wikipedia.org/wiki/TypeScript_(language)');
  assert.equal(link.textContent, 'TS');

  // Blockquote + nested blockquote
  const blockquotes = body.querySelectorAll('blockquote');
  assert.equal(blockquotes.length, 2);
  assert.ok(blockquotes[0].querySelector('strong'));

  // Horizontal rule
  assert.equal(body.querySelectorAll('hr').length, 1);

  // Recursive nested inline formatting
  const paragraphs = body.querySelectorAll('p');
  const nestedP = paragraphs.find((p) => p.textContent.includes('bold with code()'));
  assert.ok(nestedP);
  const strongs = nestedP.querySelectorAll('strong');
  assert.equal(strongs.length, 2);
  assert.equal(strongs[0].querySelector('code')?.textContent, 'code()');
  assert.equal(strongs[1].querySelector('em')?.textContent, 'italic');

  // Arithmetic * guard
  const arithP = paragraphs.find((p) => p.textContent.includes('2 * 3 * 4'));
  assert.ok(arithP);
  const ems = arithP.querySelectorAll('em');
  assert.equal(ems.length, 1);
  assert.equal(ems[0].textContent, 'real italic');

  // 4-space indented fenced code block & multi-line continuation inside list
  const ol = body.querySelector('ol');
  assert.ok(ol);
  const lis = ol.querySelectorAll('li');
  assert.equal(lis.length, 2);
  assert.match(lis[0].textContent, /First step continuation line/);
  const codeBlockInLi = lis[0].querySelector('.code-block');
  assert.ok(codeBlockInLi);
  assert.equal(
    codeBlockInLi.querySelector('pre code').textContent,
    'const map = new Map<string, Array<number>>();'
  );
  assert.equal(lis[0].querySelector('p')?.textContent, 'After code paragraph.');

  // Escaped pipe in table cell and 4-space fenced code in ul
  const firstTd = table.querySelector('tbody td');
  assert.equal(firstTd.textContent, 'A | B');
  const ulCode = body.querySelector('ul li .code-block pre code');
  assert.equal(ulCode?.textContent, 'echo hi');
});

test('#12 syntax highlighting restricts tags to jsx/tsx/html/xml/svg and gives md/markdown its own branch', async () => {
  const env = await bootWebview();
  const { document, window } = env;

  const md = [
    '```ts',
    'const m: Map<string, Array<number>> = new Map();',
    'const ok = a < b;',
    '```',
    '',
    '```rust',
    'let v: Vec<String> = Vec::new();',
    '```',
    '',
    '```sql',
    'SELECT * FROM t WHERE a < b;',
    '```',
    '',
    '```tsx',
    'const el = <div className="x" />;',
    '```',
    '',
    '```md',
    '# Heading One',
    '```'
  ].join('\n');

  window.dispatchMessage({
    type: 'sessionLoaded',
    session: {
      id: 'sess-hl',
      title: 'HL',
      model: 'gpt-4o',
      uiMessages: [{ role: 'assistant', model: 'gpt-4o', displayText: md }]
    }
  });

  const blocks = document.getElementById('messages-list').querySelectorAll('.code-block');
  assert.equal(blocks.length, 5);

  // TS, Rust, SQL blocks: no .tok-tag spans
  assert.equal(blocks[0].querySelectorAll('.tok-tag').length, 0);
  assert.equal(blocks[1].querySelectorAll('.tok-tag').length, 0);
  assert.equal(blocks[2].querySelectorAll('.tok-tag').length, 0);

  // TSX block: div gets .tok-tag
  const tsxTags = blocks[3].querySelectorAll('.tok-tag');
  assert.equal(tsxTags.length, 1);
  assert.equal(tsxTags[0].textContent, 'div');

  // Markdown block: # Heading One is NOT .tok-comment
  assert.equal(blocks[4].querySelectorAll('.tok-comment').length, 0);
  const mdKeywords = blocks[4].querySelectorAll('.tok-keyword');
  assert.equal(mdKeywords.length, 1);
  assert.equal(mdKeywords[0].textContent, '# Heading One');
});

test('#13 modelMenuPopover Tab/Enter, in-place tool-row toggle, and code Copy fallback + reset', async () => {
  const env = await bootWebview();
  const { document, window, postedMessages, clipboardMock } = env;

  window.dispatchMessage({
    type: 'modelsLoaded',
    resolvedUrl: 'http://localhost:11434/v1',
    models: [
      { id: 'gpt-4o', ownedBy: 'openai' },
      { id: 'claude-3', ownedBy: 'anthropic' }
    ]
  });

  const modelMenuTrigger = document.getElementById('model-menu-trigger');
  const modelMenuPopover = document.getElementById('model-menu-popover');
  const refreshModelsBtn = document.getElementById('refresh-models-btn');
  const modelSearchInput = document.getElementById('model-search-input');

  // Open model menu
  modelMenuTrigger.click();
  assert.equal(modelMenuPopover.matches(':popover-open'), true);

  // Tab does NOT close the popover
  modelSearchInput.dispatchEvent({ type: 'keydown', key: 'Tab', bubbles: true });
  assert.equal(modelMenuPopover.matches(':popover-open'), true);

  // Enter on #refresh-models-btn does NOT close or select model
  refreshModelsBtn.focus();
  const enterPrevented = !refreshModelsBtn.dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    bubbles: true
  });
  assert.equal(enterPrevented, false);
  assert.equal(modelMenuPopover.matches(':popover-open'), true);

  // Focus moving outside closes popover via focusin
  document.getElementById('prompt-input').dispatchEvent({
    type: 'focusin',
    bubbles: true
  });
  assert.equal(modelMenuPopover.matches(':popover-open'), false);

  // In-place .tool-row toggle preserves focus & button identity
  window.dispatchMessage({
    type: 'sessionLoaded',
    session: {
      id: 'sess-a11y',
      title: 'A11y',
      model: 'gpt-4o',
      uiMessages: [
        {
          role: 'assistant',
          model: 'gpt-4o',
          displayText: '```js\nconst a = 1;\n```',
          toolCalls: [
            {
              toolCallId: 't1',
              name: 'read_file',
              summary: 'Read a.ts',
              status: 'done',
              resultPreview: 'Read 5 lines'
            }
          ]
        }
      ]
    }
  });

  const rowBtn = document.getElementById('messages-list').querySelector('.tool-row');
  assert.ok(rowBtn);
  rowBtn.focus();
  assert.equal(rowBtn.getAttribute('aria-expanded'), 'false');
  rowBtn.click();
  assert.equal(rowBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, rowBtn);
  assert.ok(rowBtn.parentNode.querySelector('.tool-row-details'));
  rowBtn.click();
  assert.equal(rowBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, rowBtn);
  assert.equal(rowBtn.parentNode.querySelector('.tool-row-details'), null);

  // Copy button: clipboard fails -> execCommand fallback succeeds
  const copyBtn = document
    .getElementById('messages-list')
    .querySelector('.code-action-btn');
  assert.equal(copyBtn.textContent, 'Copy');

  clipboardMock.writeText = async () => {
    throw new Error('denied');
  };
  let execCopied = false;
  document.execCommand = (cmd) => {
    if (cmd === 'copy') {
      execCopied = true;
      return true;
    }
    return false;
  };
  copyBtn.focus();
  copyBtn.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(execCopied, true);
  assert.equal(copyBtn.textContent, 'Copied');
  assert.equal(document.activeElement, copyBtn);
  env.runTimers(1200);
  assert.equal(copyBtn.textContent, 'Copy');

  // Copy button: both clipboard and execCommand fail -> Copy failed -> resets after 1500ms
  document.execCommand = () => false;
  copyBtn.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(copyBtn.textContent, 'Copy failed');
  env.runTimers(1500);
  assert.equal(copyBtn.textContent, 'Copy');
});
