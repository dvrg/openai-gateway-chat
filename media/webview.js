(() => {
  // @ts-ignore - provided globally inside VS Code webviews
  const vscode = acquireVsCodeApi();

  const chatTitleEl = document.getElementById('chat-title');
  const modelMenuTrigger = document.getElementById('model-menu-trigger');
  const modelTriggerLabel = document.getElementById('model-trigger-label');
  const modelMenuPopover = document.getElementById('model-menu-popover');
  const modelSearchInput = document.getElementById('model-search-input');
  const modelList = document.getElementById('model-list');
  const refreshModelsBtn = document.getElementById('refresh-models-btn');
  const historyToggleBtn = document.getElementById('history-toggle-btn');
  const settingsToggleBtn = document.getElementById('settings-toggle-btn');
  const settingsPanel = document.getElementById('settings-panel');
  const historyPanel = document.getElementById('history-panel');
  const historySearchInput = document.getElementById('history-search-input');
  const historyList = document.getElementById('history-list');
  const clearHistoryBtn = document.getElementById('clear-history-btn');
  const emptyHistoryBtn = document.getElementById('empty-history-btn');
  const newChatBtn = document.getElementById('new-chat-btn');

  const baseUrlInput = document.getElementById('base-url-input');
  const apiKeyInput = document.getElementById('api-key-input');
  const apiKeyBadge = document.getElementById('api-key-badge');
  const defaultModelInput = document.getElementById('default-model-input');
  const maxAgentStepsInput = document.getElementById('max-agent-steps-input');
  const commandTimeoutInput = document.getElementById('command-timeout-input');
  const saveSettingsBtn = document.getElementById('save-settings-btn');
  const clearKeyBtn = document.getElementById('clear-key-btn');
  const connectionStatus = document.getElementById('connection-status');

  const statusBanner = document.getElementById('status-banner');
  const messagesList = document.getElementById('messages-list');
  const emptyState = document.getElementById('empty-state');
  const skillPickerMenu = document.getElementById('skill-picker-menu');
  const skillPickerCount = document.getElementById('skill-picker-count');
  const skillPickerList = document.getElementById('skill-picker-list');
  const refreshSkillsBtn = document.getElementById('refresh-skills-btn');
  const attachmentsRow = document.getElementById('attachments-row');
  const chatForm = document.getElementById('chat-form');
  const promptInput = document.getElementById('prompt-input');
  const modeMenuTrigger = document.getElementById('mode-menu-trigger');
  const modeTriggerLabel = document.getElementById('mode-trigger-label');
  const modeMenuPopover = document.getElementById('mode-menu-popover');
  const modeMenu = document.getElementById('mode-menu');
  const modeOptions = [...modeMenu.querySelectorAll('.mode-option')];
  const attachSkillBtn = document.getElementById('attach-skill-btn');
  const attachFileBtn = document.getElementById('attach-file-btn');
  const attachSelectionBtn = document.getElementById('attach-selection-btn');
  const stopBtn = document.getElementById('stop-btn');
  const sendBtn = document.getElementById('send-btn');

  const MODES = {
    ask: {
      label: 'Ask',
      className: 'mode-ask',
      agentMode: false,
      autoApproveEdits: false,
      placeholder: 'Ask a question... (/ for skills)',
      title: 'Mode: Ask — chat only, no workspace reads or edits'
    },
    agent: {
      label: 'Agent · Review',
      className: 'mode-agent',
      agentMode: true,
      autoApproveEdits: false,
      placeholder: 'Describe a task — edits ask for approval... (/ for skills)',
      title: 'Mode: Agent · Review — asks before writing or editing files'
    },
    'agent-auto': {
      label: 'Agent · Auto-edit',
      className: 'mode-agent-auto',
      agentMode: true,
      autoApproveEdits: true,
      placeholder: 'Describe a task — file edits apply automatically... (/ for skills)',
      title:
        'Mode: Agent · Auto-edit — auto-applies file writes & edits; deletes & commands still ask'
    }
  };

  const persistedState =
    typeof vscode.getState === 'function' ? vscode.getState() || {} : {};
  const initialMode =
    typeof persistedState.mode === 'string' && Object.hasOwn(MODES, persistedState.mode)
      ? persistedState.mode
      : 'agent';

  const state = {
    models: [],
    defaultModel: '',
    selectedModel:
      typeof persistedState.selectedModel === 'string' ? persistedState.selectedModel : '',
    modelSearchQuery: '',
    modelActiveIndex: 0,
    modelsLoading: false,
    mode: initialMode,
    agentMode: MODES[initialMode].agentMode,
    autoApproveEdits: MODES[initialMode].autoApproveEdits,
    messages: [], // { role, model, displayText, reasoning, error, attachments, skills, toolCalls }
    pendingAttachments: [],
    skills: [],
    pendingSkills: [],
    skillMenuOpen: false,
    skillMenuManual: false,
    skillMenuQuery: '',
    skillMenuTriggerStart: -1,
    skillMenuActiveIndex: 0,
    historySessions: [],
    activeSessionId: null,
    activeRequestId: null,
    streaming: false,
    streamStartedAt: null,
    elapsedTimerId: null,
    renderScheduled: false
  };

  function isNearBottom(el) {
    return el.scrollHeight - el.scrollTop - el.clientHeight < 64;
  }

  function scrollToBottom(force = false) {
    if (force || isNearBottom(messagesList)) {
      messagesList.scrollTop = messagesList.scrollHeight;
    }
  }

  function showBanner(text, isError = false) {
    if (!text) {
      statusBanner.textContent = '';
      statusBanner.classList.add('hidden');
      statusBanner.classList.remove('is-error');
      return;
    }
    statusBanner.textContent = text;
    statusBanner.classList.remove('hidden');
    statusBanner.classList.toggle('is-error', isError);
  }

  function setConnectionStatus(text, isError = false) {
    connectionStatus.textContent = text;
    connectionStatus.classList.toggle('is-error', isError);
  }

  function formatElapsed(startedAt) {
    if (!startedAt) {
      return '0s';
    }
    const totalSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes === 0) {
      return `${totalSeconds}s`;
    }
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }

  function setStreaming(streaming) {
    state.streaming = streaming;
    sendBtn.disabled = streaming;
    sendBtn.classList.toggle('hidden', streaming);
    stopBtn.classList.toggle('hidden', !streaming);

    if (state.elapsedTimerId !== null) {
      clearInterval(state.elapsedTimerId);
      state.elapsedTimerId = null;
    }

    if (streaming) {
      state.streamStartedAt = Date.now();
      state.elapsedTimerId = setInterval(() => {
        const el = document.getElementById('live-elapsed');
        if (el) {
          el.textContent = formatElapsed(state.streamStartedAt);
        }
      }, 1000);
    } else {
      state.streamStartedAt = null;
    }
  }

  function syncModeControls() {
    const cfg = MODES[state.mode] || MODES.agent;
    state.agentMode = cfg.agentMode;
    state.autoApproveEdits = cfg.autoApproveEdits;
    modeTriggerLabel.textContent = cfg.label;
    modeMenuTrigger.title = cfg.title;
    modeMenuTrigger.setAttribute('aria-label', `Mode: ${cfg.label}`);
    modeMenuTrigger.classList.remove('mode-ask', 'mode-agent', 'mode-agent-auto');
    modeMenuTrigger.classList.add(cfg.className);
    promptInput.placeholder = cfg.placeholder;

    for (const option of modeOptions) {
      const checked = option.dataset.mode === state.mode;
      option.setAttribute('aria-checked', String(checked));
    }
  }

  function persistModeState() {
    if (typeof vscode.setState === 'function') {
      const prev = typeof vscode.getState === 'function' ? vscode.getState() || {} : {};
      vscode.setState({ ...prev, mode: state.mode });
    }
  }

  const supportsPopover = Object.hasOwn(HTMLElement.prototype, 'popover');
  const supportsCommandFor = 'commandForElement' in HTMLButtonElement.prototype;
  const supportsAnchor =
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('position-area: block-start') &&
    CSS.supports('anchor-name: --a');

  let enterMenuOnOpen = false;
  let lastMenuInputWasPointer = false;

  function syncChatTitle(explicitTitle) {
    const activeSummary = state.activeSessionId
      ? state.historySessions.find((session) => session.id === state.activeSessionId)
      : null;
    const title = (explicitTitle || activeSummary?.title || '').trim() || 'New Chat';
    const isPlaceholder = title === 'New Chat';
    chatTitleEl.textContent = title;
    chatTitleEl.title = title;
    chatTitleEl.classList.toggle('is-placeholder', isPlaceholder);
  }

  function positionPopoverFallback(triggerEl, popoverEl) {
    if (supportsAnchor) {
      return;
    }
    const triggerRect = triggerEl.getBoundingClientRect();
    const popRect = popoverEl.getBoundingClientRect();
    const margin = 6;
    const fitsAbove = triggerRect.top - popRect.height - margin >= 8;
    const top = fitsAbove
      ? triggerRect.top - popRect.height - margin
      : Math.min(triggerRect.bottom + margin, window.innerHeight - popRect.height - 8);
    const left = Math.max(
      8,
      Math.min(triggerRect.left, window.innerWidth - popRect.width - 8)
    );
    popoverEl.style.top = `${Math.max(8, top)}px`;
    popoverEl.style.left = `${left}px`;
  }

  function isModeMenuOpen() {
    return supportsPopover
      ? modeMenuPopover.matches(':popover-open')
      : modeMenuPopover.classList.contains('is-open');
  }

  function closeModeMenu({ restoreFocus = false } = {}) {
    if (isModeMenuOpen()) {
      if (supportsPopover) {
        modeMenuPopover.hidePopover();
      } else {
        modeMenuPopover.classList.remove('is-open');
        handleModePopoverToggle(false);
      }
    }
    if (restoreFocus) {
      modeMenuTrigger.focus({ preventScroll: true });
    }
  }

  function handleModePopoverToggle(isOpen) {
    modeMenuTrigger.setAttribute('aria-expanded', String(isOpen));
    if (isOpen) {
      closeSkillMenu();
      closeModelMenu();
      positionPopoverFallback(modeMenuTrigger, modeMenuPopover);
      if (enterMenuOnOpen) {
        const targetOption =
          modeOptions.find((opt) => opt.dataset.mode === state.mode) || modeOptions[0];
        targetOption?.focus({ preventScroll: true });
      }
    }
    enterMenuOnOpen = false;
  }

  function selectMode(modeId, { fromPointer = false } = {}) {
    if (!modeId || !Object.hasOwn(MODES, modeId)) {
      return;
    }
    state.mode = modeId;
    syncModeControls();
    persistModeState();

    if (fromPointer) {
      closeModeMenu();
      modeMenuTrigger.focus({ preventScroll: true });
    } else {
      closeModeMenu({ restoreFocus: true });
    }
  }

  function setSettingsOpen(open) {
    settingsPanel.classList.toggle('hidden', !open);
    settingsToggleBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      historyPanel.classList.add('hidden');
      historyToggleBtn.setAttribute('aria-expanded', 'false');
    }
  }

  function setHistoryOpen(open) {
    historyPanel.classList.toggle('hidden', !open);
    historyToggleBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      settingsPanel.classList.add('hidden');
      settingsToggleBtn.setAttribute('aria-expanded', 'false');
      vscode.postMessage({ type: 'listHistory' });
      renderHistoryList();
      historySearchInput.focus();
    }
  }

  function currentModelId() {
    return (state.selectedModel || '').trim();
  }

  function persistSelectedModel() {
    if (typeof vscode.setState === 'function') {
      const prev = typeof vscode.getState === 'function' ? vscode.getState() || {} : {};
      vscode.setState({ ...prev, selectedModel: state.selectedModel });
    }
  }

  function syncModelTrigger() {
    const modelId = currentModelId();
    const matched = modelId ? state.models.find((m) => m.id === modelId) : null;
    modelTriggerLabel.textContent = modelId || 'Select model';
    modelMenuTrigger.classList.toggle('is-empty', !modelId);
    if (!modelId) {
      modelMenuTrigger.title = 'Select a model';
    } else if (matched) {
      modelMenuTrigger.title = matched.ownedBy
        ? `Model: ${modelId} (${matched.ownedBy})`
        : `Model: ${modelId}`;
    } else {
      modelMenuTrigger.title = `Model: ${modelId} (custom)`;
    }
  }

  function isModelMenuOpen() {
    return supportsPopover
      ? modelMenuPopover.matches(':popover-open')
      : modelMenuPopover.classList.contains('is-open');
  }

  function closeModelMenu({ restoreFocus = false } = {}) {
    if (isModelMenuOpen()) {
      if (supportsPopover) {
        modelMenuPopover.hidePopover();
      } else {
        modelMenuPopover.classList.remove('is-open');
        handleModelPopoverToggle(false);
      }
    }
    if (restoreFocus) {
      modelMenuTrigger.focus({ preventScroll: true });
    }
  }

  function getModelPickerEntries() {
    const rawQuery = state.modelSearchQuery.trim();
    const query = rawQuery.toLowerCase();
    const entries = state.models
      .filter((model) => {
        if (!query) {
          return true;
        }
        return (
          model.id.toLowerCase().includes(query) ||
          (model.ownedBy || '').toLowerCase().includes(query)
        );
      })
      .map((model) => ({
        id: model.id,
        ownedBy: model.ownedBy || '',
        isCustom: false,
        isCustomAction: false
      }));

    const selected = currentModelId();
    if (!rawQuery && selected && !state.models.some((m) => m.id === selected)) {
      entries.unshift({
        id: selected,
        ownedBy: 'custom',
        isCustom: true,
        isCustomAction: false
      });
    }

    if (rawQuery && !state.models.some((m) => m.id === rawQuery)) {
      entries.push({
        id: rawQuery,
        ownedBy: 'Use custom model ID',
        isCustom: false,
        isCustomAction: true
      });
    }

    return entries;
  }

  function renderModelList() {
    const entries = getModelPickerEntries();
    if (entries.length === 0) {
      state.modelActiveIndex = 0;
    } else {
      state.modelActiveIndex = Math.min(
        Math.max(0, state.modelActiveIndex),
        entries.length - 1
      );
    }

    modelList.textContent = '';

    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'model-list-empty';
      empty.textContent = state.models.length
        ? 'No matching models. Type a custom model ID to use it.'
        : 'No models loaded from gateway. Type a model ID above or refresh.';
      modelList.appendChild(empty);
      return;
    }

    const selected = currentModelId();
    entries.forEach((entry, idx) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `model-option${
        idx === state.modelActiveIndex ? ' is-active' : ''
      }${entry.isCustomAction ? ' is-custom' : ''}`;
      item.setAttribute('role', 'option');
      const isSelected = !entry.isCustomAction && entry.id === selected;
      item.setAttribute('aria-selected', String(isSelected));

      const idEl = document.createElement('span');
      idEl.className = 'model-option-id';
      idEl.textContent = entry.id;
      item.appendChild(idEl);

      if (entry.ownedBy) {
        const ownerEl = document.createElement('span');
        ownerEl.className = 'model-option-owner';
        ownerEl.textContent = entry.ownedBy;
        item.appendChild(ownerEl);
      }

      item.addEventListener('pointermove', () => {
        if (state.modelActiveIndex === idx) {
          return;
        }
        state.modelActiveIndex = idx;
        const buttons = modelList.querySelectorAll('.model-option');
        buttons.forEach((btn, btnIdx) => {
          btn.classList.toggle('is-active', btnIdx === idx);
        });
      });

      item.addEventListener('click', () => {
        selectModelById(entry.id, { close: true });
      });

      modelList.appendChild(item);
    });

    const activeEl = modelList.querySelector('.is-active');
    if (activeEl) {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function handleModelPopoverToggle(isOpen) {
    modelMenuTrigger.setAttribute('aria-expanded', String(isOpen));
    if (isOpen) {
      closeSkillMenu();
      closeModeMenu();
      state.modelSearchQuery = '';
      modelSearchInput.value = '';
      const entries = getModelPickerEntries();
      const selectedIdx = entries.findIndex(
        (entry) => !entry.isCustomAction && entry.id === currentModelId()
      );
      state.modelActiveIndex = selectedIdx >= 0 ? selectedIdx : 0;
      renderModelList();
      positionPopoverFallback(modelMenuTrigger, modelMenuPopover);
      modelSearchInput.focus({ preventScroll: true });
    }
  }

  function selectModelById(modelId, { close = false, persist = true } = {}) {
    const normalized = (modelId || '').trim();
    if (!normalized) {
      return;
    }
    state.selectedModel = normalized;
    syncModelTrigger();
    if (persist) {
      persistSelectedModel();
    }
    if (isModelMenuOpen()) {
      renderModelList();
    }
    if (close) {
      closeModelMenu({ restoreFocus: true });
    }
  }

  function populateModelOptions(models) {
    if (!currentModelId()) {
      const preferred =
        (state.defaultModel && models.some((m) => m.id === state.defaultModel)
          ? state.defaultModel
          : '') ||
        models[0]?.id ||
        state.defaultModel ||
        '';
      state.selectedModel = preferred;
      if (preferred) {
        persistSelectedModel();
      }
    }
    syncModelTrigger();
    if (isModelMenuOpen()) {
      renderModelList();
    }
  }

  function getFilteredSkills() {
    const query = state.skillMenuQuery.trim().toLowerCase();
    if (!query) {
      return state.skills;
    }
    return state.skills.filter((skill) => {
      const nameMatch = skill.name.toLowerCase().includes(query);
      const descMatch = (skill.description || '').toLowerCase().includes(query);
      const sourceMatch = (skill.source || '').toLowerCase().includes(query);
      return nameMatch || descMatch || sourceMatch;
    });
  }

  function closeSkillMenu() {
    state.skillMenuOpen = false;
    state.skillMenuManual = false;
    state.skillMenuQuery = '';
    state.skillMenuTriggerStart = -1;
    state.skillMenuActiveIndex = 0;
    skillPickerMenu.classList.add('hidden');
  }

  function renderSkillMenu() {
    if (!state.skillMenuOpen) {
      skillPickerMenu.classList.add('hidden');
      return;
    }

    skillPickerMenu.classList.remove('hidden');
    const filtered = getFilteredSkills();

    if (state.skillMenuActiveIndex >= filtered.length) {
      state.skillMenuActiveIndex = Math.max(0, filtered.length - 1);
    }

    const total = state.skills.length;
    skillPickerCount.textContent = state.skillMenuQuery
      ? `Skills (${filtered.length}/${total})`
      : `Skills (${total})`;

    skillPickerList.textContent = '';

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'skill-picker-empty';
      empty.textContent = total
        ? `No skills matching "/${state.skillMenuQuery}".`
        : 'No skills found in workspace or global skill directories.';
      skillPickerList.appendChild(empty);
      return;
    }

    filtered.forEach((skill, idx) => {
      const item = document.createElement('div');
      item.className = `skill-picker-item${
        idx === state.skillMenuActiveIndex ? ' is-selected' : ''
      }`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(idx === state.skillMenuActiveIndex));

      const top = document.createElement('div');
      top.className = 'skill-picker-item-top';

      const nameEl = document.createElement('span');
      nameEl.className = 'skill-picker-name';
      nameEl.textContent = `/${skill.name}`;
      top.appendChild(nameEl);

      const badge = document.createElement('span');
      badge.className = `skill-scope-badge scope-${skill.scope}`;
      badge.textContent = skill.source || skill.scope;
      top.appendChild(badge);

      item.appendChild(top);

      if (skill.description) {
        const desc = document.createElement('div');
        desc.className = 'skill-picker-desc';
        desc.textContent = skill.description;
        item.appendChild(desc);
      }

      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        selectSkill(skill);
      });

      skillPickerList.appendChild(item);
    });

    const selectedEl = skillPickerList.querySelector('.is-selected');
    if (selectedEl) {
      selectedEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function selectSkill(skill) {
    if (!skill) {
      return;
    }

    if (state.skillMenuTriggerStart >= 0) {
      const cursor = promptInput.selectionStart ?? promptInput.value.length;
      const before = promptInput.value.slice(0, state.skillMenuTriggerStart);
      const after = promptInput.value.slice(cursor);
      const spacer =
        before && !/\s$/.test(before) && after && !/^\s/.test(after) ? ' ' : '';
      promptInput.value = `${before}${spacer}${after}`;
      const newCursor = before.length + spacer.length;
      promptInput.setSelectionRange(newCursor, newCursor);
    }

    if (!state.pendingSkills.some((s) => s.id === skill.id)) {
      state.pendingSkills.push(skill);
      renderAttachments();
    }

    closeSkillMenu();
    promptInput.focus();
  }

  function syncSlashMenuFromCursor() {
    const cursor = promptInput.selectionStart ?? promptInput.value.length;
    const textBefore = promptInput.value.slice(0, cursor);
    const match = /(?:^|\s)(\/([a-zA-Z0-9_-]*))$/.exec(textBefore);

    if (match) {
      closeModeMenu();
      closeModelMenu();
      const slashToken = match[1];
      const query = match[2] || '';
      const triggerStart = textBefore.length - slashToken.length;
      const changed = !state.skillMenuOpen || state.skillMenuQuery !== query;
      state.skillMenuOpen = true;
      state.skillMenuManual = false;
      state.skillMenuQuery = query;
      state.skillMenuTriggerStart = triggerStart;
      if (changed) {
        state.skillMenuActiveIndex = 0;
      }
      renderSkillMenu();
      return;
    }

    if (state.skillMenuOpen && !state.skillMenuManual) {
      closeSkillMenu();
    }
  }

  function formatRelativeTime(ts) {
    const diffMs = Math.max(0, Date.now() - ts);
    const minutes = Math.floor(diffMs / 60_000);
    if (minutes < 1) {
      return 'Just now';
    }
    if (minutes < 60) {
      return `${minutes}m ago`;
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
      return `${hours}h ago`;
    }
    const days = Math.floor(hours / 24);
    if (days === 1) {
      return 'Yesterday';
    }
    return new Date(ts).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric'
    });
  }

  function updateEmptyHistoryButton() {
    const count = state.historySessions.length;
    emptyHistoryBtn.classList.toggle('hidden', count === 0);
    if (count > 0) {
      emptyHistoryBtn.textContent = `View Chat History (${count})`;
    }
  }

  function renderHistoryList() {
    historyList.textContent = '';
    const query = historySearchInput.value.trim().toLowerCase();
    const filtered = state.historySessions.filter((session) => {
      if (!query) {
        return true;
      }
      const haystack = [
        session.title || '',
        session.model || '',
        session.workspaceName || ''
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });

    clearHistoryBtn.disabled = state.historySessions.length === 0;

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = state.historySessions.length
        ? 'No saved chats match your filter.'
        : 'No saved chat history yet.';
      historyList.appendChild(empty);
      return;
    }

    for (const session of filtered) {
      const row = document.createElement('div');
      row.className = `history-item${
        session.id === state.activeSessionId ? ' is-active' : ''
      }`;
      row.setAttribute('role', 'button');
      row.tabIndex = 0;

      const main = document.createElement('div');
      main.className = 'history-item-main';

      const title = document.createElement('div');
      title.className = 'history-item-title';
      title.textContent = session.title || 'Untitled chat';
      main.appendChild(title);

      const metaParts = [formatRelativeTime(session.updatedAt)];
      if (session.model) {
        metaParts.push(session.model);
      }
      if (session.workspaceName) {
        metaParts.push(session.workspaceName);
      }
      const meta = document.createElement('div');
      meta.className = 'history-item-meta';
      meta.textContent = metaParts.join(' · ');
      main.appendChild(meta);

      row.appendChild(main);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'history-delete-btn';
      delBtn.title = 'Delete chat';
      delBtn.setAttribute('aria-label', `Delete ${session.title || 'chat'}`);
      delBtn.textContent = '×';
      delBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        vscode.postMessage({ type: 'deleteSession', sessionId: session.id });
      });
      row.appendChild(delBtn);

      const activate = () => {
        setHistoryOpen(false);
        vscode.postMessage({ type: 'loadSession', sessionId: session.id });
      };

      row.addEventListener('click', activate);
      row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          activate();
        }
      });

      historyList.appendChild(row);
    }
  }

  function renderAttachments() {
    attachmentsRow.textContent = '';
    if (!state.pendingAttachments.length && !state.pendingSkills.length) {
      attachmentsRow.classList.add('hidden');
      return;
    }
    attachmentsRow.classList.remove('hidden');

    for (const skill of state.pendingSkills) {
      const chip = document.createElement('span');
      chip.className = 'attachment-chip skill-chip';

      const label = document.createElement('span');
      label.textContent = `⚡ ${skill.name} (${skill.scope})`;
      chip.appendChild(label);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'attachment-remove';
      removeBtn.setAttribute('aria-label', `Remove skill ${skill.name}`);
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => {
        state.pendingSkills = state.pendingSkills.filter(
          (item) => item.id !== skill.id
        );
        renderAttachments();
      });
      chip.appendChild(removeBtn);

      attachmentsRow.appendChild(chip);
    }

    for (const att of state.pendingAttachments) {
      const chip = document.createElement('span');
      chip.className = 'attachment-chip';

      const label = document.createElement('span');
      label.textContent = att.label;
      chip.appendChild(label);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'attachment-remove';
      removeBtn.setAttribute('aria-label', `Remove ${att.label}`);
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => {
        state.pendingAttachments = state.pendingAttachments.filter(
          (item) => item.id !== att.id
        );
        renderAttachments();
      });
      chip.appendChild(removeBtn);

      attachmentsRow.appendChild(chip);
    }
  }

  function findClosingBackticks(text, startIndex, tickCount) {
    let i = startIndex;
    while (i < text.length && text[i] !== '\n') {
      if (text[i] === '`') {
        let run = 0;
        while (text[i + run] === '`') {
          run += 1;
        }
        if (run === tickCount) {
          return i;
        }
        i += run;
      } else {
        i += 1;
      }
    }
    return -1;
  }

  function parseMarkdownLink(text, startIndex) {
    if (text[startIndex] !== '[') {
      return null;
    }
    let bracketDepth = 0;
    let closeBracket = -1;
    let i = startIndex + 1;
    while (i < text.length && text[i] !== '\n') {
      const ch = text[i];
      if (ch === '\\' && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === '`') {
        let tickCount = 0;
        while (text[i + tickCount] === '`') {
          tickCount += 1;
        }
        const closeTicks = findClosingBackticks(text, i + tickCount, tickCount);
        if (closeTicks !== -1) {
          i = closeTicks + tickCount;
          continue;
        }
      }
      if (ch === '[') {
        bracketDepth += 1;
      } else if (ch === ']') {
        if (bracketDepth === 0) {
          closeBracket = i;
          break;
        }
        bracketDepth -= 1;
      }
      i += 1;
    }

    if (closeBracket <= startIndex + 1 || text[closeBracket + 1] !== '(') {
      return null;
    }

    const urlStart = closeBracket + 2;
    const remainder = text.slice(urlStart);
    if (!/^https?:\/\//.test(remainder)) {
      return null;
    }

    let parenDepth = 0;
    for (let j = urlStart; j < text.length; j += 1) {
      const ch = text[j];
      if (ch === '\n' || ch === '\r' || ch === ' ' || ch === '\t') {
        return null;
      }
      if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')') {
        if (parenDepth === 0) {
          const url = text.slice(urlStart, j);
          if (!/^https?:\/\/\S+$/.test(url)) {
            return null;
          }
          return {
            label: text.slice(startIndex + 1, closeBracket),
            url,
            endIndex: j + 1
          };
        }
        parenDepth -= 1;
      }
    }
    return null;
  }

  function findClosingAsteriskDelim(text, startIndex, delimLen) {
    let j = startIndex;
    while (j < text.length && text[j] !== '\n') {
      const ch = text[j];
      if (ch === '\\' && j + 1 < text.length) {
        j += 2;
        continue;
      }
      if (ch === '`') {
        let tickCount = 0;
        while (text[j + tickCount] === '`') {
          tickCount += 1;
        }
        const closeTicks = findClosingBackticks(text, j + tickCount, tickCount);
        if (closeTicks !== -1) {
          j = closeTicks + tickCount;
          continue;
        }
      }
      if (ch === '[') {
        const link = parseMarkdownLink(text, j);
        if (link) {
          j = link.endIndex;
          continue;
        }
      }
      if (ch === '*') {
        let run = 0;
        while (text[j + run] === '*') {
          run += 1;
        }
        const prevCh = text[j - 1];
        const canClose = prevCh && !/\s/.test(prevCh);
        if (delimLen === 2) {
          if (run >= 2 && canClose) {
            return j + run - 2;
          }
          j += run;
          continue;
        }
        if (delimLen === 1) {
          if (run === 2) {
            const nestedEnd = findClosingAsteriskDelim(text, j + 2, 2);
            if (nestedEnd !== -1) {
              j = nestedEnd + 2;
              continue;
            }
          }
          if (run === 1 && canClose) {
            return j;
          }
          if (run >= 3 && canClose) {
            return j;
          }
          j += run;
          continue;
        }
      }
      j += 1;
    }
    return -1;
  }

  function appendInlineNodes(parent, text) {
    let buffer = '';
    const flushBuffer = () => {
      if (buffer) {
        parent.appendChild(document.createTextNode(buffer));
        buffer = '';
      }
    };

    let i = 0;
    while (i < text.length) {
      const ch = text[i];

      if (ch === '`') {
        let tickCount = 0;
        while (text[i + tickCount] === '`') {
          tickCount += 1;
        }
        const closeTicks = findClosingBackticks(text, i + tickCount, tickCount);
        if (closeTicks !== -1 && closeTicks > i + tickCount) {
          flushBuffer();
          const code = document.createElement('code');
          code.textContent = text.slice(i + tickCount, closeTicks);
          parent.appendChild(code);
          i = closeTicks + tickCount;
          continue;
        }
        buffer += text.slice(i, i + tickCount);
        i += tickCount;
        continue;
      }

      if (ch === '[') {
        const linkMatch = parseMarkdownLink(text, i);
        if (linkMatch) {
          flushBuffer();
          const link = document.createElement('a');
          link.href = linkMatch.url;
          link.addEventListener('click', (event) => {
            event.preventDefault();
            vscode.postMessage({ type: 'openExternal', url: linkMatch.url });
          });
          appendInlineNodes(link, linkMatch.label);
          parent.appendChild(link);
          i = linkMatch.endIndex;
          continue;
        }
      }

      if (ch === '*') {
        let run = 0;
        while (text[i + run] === '*') {
          run += 1;
        }
        const prevCh = i > 0 ? text[i - 1] : '';
        const nextCh = text[i + (run >= 2 ? 2 : 1)];
        const canOpen = Boolean(nextCh && !/\s/.test(nextCh));

        if (run >= 2 && canOpen) {
          const closePos = findClosingAsteriskDelim(text, i + 2, 2);
          if (closePos !== -1 && closePos > i + 2) {
            flushBuffer();
            const strong = document.createElement('strong');
            appendInlineNodes(strong, text.slice(i + 2, closePos));
            parent.appendChild(strong);
            i = closePos + 2;
            continue;
          }
        } else if (run === 1 && canOpen && (!prevCh || !/[A-Za-z0-9]/.test(prevCh))) {
          const closePos = findClosingAsteriskDelim(text, i + 1, 1);
          if (closePos !== -1 && closePos > i + 1) {
            flushBuffer();
            const em = document.createElement('em');
            appendInlineNodes(em, text.slice(i + 1, closePos));
            parent.appendChild(em);
            i = closePos + 1;
            continue;
          }
        }

        buffer += text.slice(i, i + run);
        i += run;
        continue;
      }

      buffer += ch;
      i += 1;
    }

    flushBuffer();
  }

  function appendToken(parent, cls, text) {
    if (!text) {
      return;
    }
    if (!cls) {
      parent.appendChild(document.createTextNode(text));
      return;
    }
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = text;
    parent.appendChild(span);
  }

  function renderHighlightedCode(codeEl, codeText, language) {
    const text = String(codeText ?? '');
    codeEl.textContent = '';
    const lang = String(language || '').trim().toLowerCase();

    if (!text || text.length > 12000 || !lang || lang === 'text' || lang === 'plaintext') {
      codeEl.textContent = text;
      return;
    }

    let regex;
    let classify;

    if (lang === 'json' || lang === 'jsonc') {
      regex = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*")(\s*:)|\b(true|false|null)\b|("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
      classify = (m) => {
        if (m[1]) return [['tok-comment', m[1]]];
        if (m[2]) return [['tok-key', m[2]], ['', m[3]]];
        if (m[4]) return [['tok-keyword', m[4]]];
        if (m[5]) return [['tok-string', m[5]]];
        if (m[6]) return [['tok-number', m[6]]];
        return [['', m[0]]];
      };
    } else if (lang === 'html' || lang === 'xml' || lang === 'svg') {
      regex = /(<!--[\s\S]*?-->)|(<\/?)([A-Za-z][\w:-]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|([A-Za-z_:][\w:.-]*)(\s*=)/g;
      classify = (m) => {
        if (m[1]) return [['tok-comment', m[1]]];
        if (m[2]) return [['', m[2]], ['tok-tag', m[3]]];
        if (m[4]) return [['tok-string', m[4]]];
        if (m[5]) return [['tok-attr', m[5]], ['', m[6]]];
        return [['', m[0]]];
      };
    } else if (lang === 'css' || lang === 'scss') {
      regex = /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[A-Za-z-]+)|(#[0-9a-fA-F]{3,8}\b|-?\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|s|ms|deg|fr|lh|ch)?\b)|([a-zA-Z-]+)(\s*:)/g;
      classify = (m) => {
        if (m[1]) return [['tok-comment', m[1]]];
        if (m[2]) return [['tok-string', m[2]]];
        if (m[3]) return [['tok-keyword', m[3]]];
        if (m[4]) return [['tok-number', m[4]]];
        if (m[5]) return [['tok-attr', m[5]], ['', m[6]]];
        return [['', m[0]]];
      };
    } else if (lang === 'sh' || lang === 'bash' || lang === 'zsh' || lang === 'shell') {
      regex = /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^']*')|(\$\{[^}]+\}|\$[A-Za-z_]\w*)|(\s)(--?[A-Za-z0-9_-]+)|\b(if|then|else|elif|fi|for|in|do|done|while|case|esac|function|export|local|return|exit|echo|cd|set|unset)\b/g;
      classify = (m) => {
        if (m[1]) return [['tok-comment', m[1]]];
        if (m[2]) return [['tok-string', m[2]]];
        if (m[3]) return [['tok-var', m[3]]];
        if (m[5]) return [['', m[4]], ['tok-attr', m[5]]];
        if (m[6]) return [['tok-keyword', m[6]]];
        return [['', m[0]]];
      };
    } else if (lang === 'yaml' || lang === 'yml') {
      regex = /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^']*')|(^|\n)([ \t]*[\w.-]+)(\s*:)|\b(true|false|null|yes|no)\b|\b(-?\d+(?:\.\d+)?)\b/g;
      classify = (m) => {
        if (m[1]) return [['tok-comment', m[1]]];
        if (m[2]) return [['tok-string', m[2]]];
        if (m[4]) return [['', m[3]], ['tok-key', m[4]], ['', m[5]]];
        if (m[6]) return [['tok-keyword', m[6]]];
        if (m[7]) return [['tok-number', m[7]]];
        return [['', m[0]]];
      };
    } else if (lang === 'md' || lang === 'markdown') {
      regex = /(^|\n)(#{1,6}(?:[ \t]+[^\n]*)?)|(^|\n)(```[^\n]*|~~~[^\n]*)|(^|\n)(>[ \t]?[^\n]*)|(`[^`\n]+`)|(\*\*[^*\n]+\*\*|\*[^*\n]+\*)|(\[[^\]\n]+\]\([^\s)]+\))/g;
      classify = (m) => {
        if (m[2]) return [['', m[1]], ['tok-keyword', m[2]]];
        if (m[4]) return [['', m[3]], ['tok-attr', m[4]]];
        if (m[6]) return [['', m[5]], ['tok-string', m[6]]];
        if (m[7]) return [['tok-string', m[7]]];
        if (m[8]) return [['tok-type', m[8]]];
        if (m[9]) return [['tok-fn', m[9]]];
        return [['', m[0]]];
      };
    } else if (lang === 'py' || lang === 'python') {
      regex = /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(def|class|return|import|from|as|if|elif|else|for|while|in|is|not|and|or|try|except|finally|with|yield|async|await|raise|pass|break|continue|lambda|True|False|None|self)\b|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b([A-Z][A-Za-z0-9_]*)\b|\b([a-zA-Z_]\w*)(\s*\()/g;
      classify = (m) => {
        if (m[1]) return [['tok-comment', m[1]]];
        if (m[2]) return [['tok-string', m[2]]];
        if (m[3]) return [['tok-keyword', m[3]]];
        if (m[4]) return [['tok-number', m[4]]];
        if (m[5]) return [['tok-type', m[5]]];
        if (m[6]) return [['tok-fn', m[6]], ['', m[7]]];
        return [['', m[0]]];
      };
    } else if (lang === 'jsx' || lang === 'tsx') {
      regex = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(<\/?)([A-Za-z][\w.]*)|\b(import|from|export|default|type|interface|class|extends|implements|function|const|let|var|return|if|else|switch|case|break|continue|for|of|in|while|do|try|catch|finally|throw|new|async|await|yield|typeof|keyof|as|true|false|null|undefined|void)\b|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b([A-Z][A-Za-z0-9_]*)\b|\b([a-zA-Z_$][\w$]*)(\s*\()/g;
      classify = (m) => {
        if (m[1]) return [['tok-comment', m[1]]];
        if (m[2]) return [['tok-string', m[2]]];
        if (m[3]) {
          const isComponent = /^[A-Z]/.test(m[4]);
          return [['', m[3]], [isComponent ? 'tok-type' : 'tok-tag', m[4]]];
        }
        if (m[5]) return [['tok-keyword', m[5]]];
        if (m[6]) return [['tok-number', m[6]]];
        if (m[7]) return [['tok-type', m[7]]];
        if (m[8]) return [['tok-fn', m[8]], ['', m[9]]];
        return [['', m[0]]];
      };
    } else {
      regex = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(import|from|export|default|type|interface|class|extends|implements|function|const|let|var|return|if|else|switch|case|break|continue|for|of|in|while|do|try|catch|finally|throw|new|async|await|yield|typeof|keyof|as|true|false|null|undefined|void|pub|fn|struct|enum|impl|match|use|mod|package|func|defer|SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|JOIN|ON|AND|OR|AS|ORDER|BY|LIMIT)\b|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b|\b([A-Z][A-Za-z0-9_]*)\b|\b([a-zA-Z_$][\w$]*)(\s*\()/g;
      classify = (m) => {
        if (m[1]) return [['tok-comment', m[1]]];
        if (m[2]) return [['tok-string', m[2]]];
        if (m[3]) return [['tok-keyword', m[3]]];
        if (m[4]) return [['tok-number', m[4]]];
        if (m[5]) return [['tok-type', m[5]]];
        if (m[6]) return [['tok-fn', m[6]], ['', m[7]]];
        return [['', m[0]]];
      };
    }

    let lastIndex = 0;
    let match;
    while ((match = regex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        appendToken(codeEl, '', text.slice(lastIndex, match.index));
      }
      for (const [cls, part] of classify(match)) {
        appendToken(codeEl, cls, part);
      }
      lastIndex = regex.lastIndex;
      if (match[0].length === 0) {
        regex.lastIndex += 1;
      }
    }
    if (lastIndex < text.length) {
      appendToken(codeEl, '', text.slice(lastIndex));
    }
  }

  function legacyCopyText(text) {
    if (typeof document.execCommand !== 'function' || !document.body) {
      return false;
    }
    const previousFocus = document.activeElement;
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.setAttribute('aria-hidden', 'true');
    field.style.position = 'fixed';
    field.style.insetBlockStart = '0';
    field.style.left = '-9999px';
    field.style.opacity = '0';
    document.body.appendChild(field);
    if (typeof field.select === 'function') {
      field.select();
    }
    try {
      return Boolean(document.execCommand('copy'));
    } catch {
      return false;
    } finally {
      if (field.parentNode) {
        field.parentNode.removeChild(field);
      }
      if (previousFocus && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true });
      }
    }
  }

  function createCodeBlockElement(language, codeText) {
    const wrapper = document.createElement('div');
    wrapper.className = 'code-block';

    const header = document.createElement('div');
    header.className = 'code-block-header';

    const langLabel = document.createElement('span');
    langLabel.textContent = language || 'text';
    header.appendChild(langLabel);

    const actions = document.createElement('div');
    actions.className = 'code-block-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'code-action-btn';
    copyBtn.textContent = 'Copy';
    let copyResetTimer = null;
    const scheduleCopyLabelReset = (delayMs) => {
      if (copyResetTimer !== null) {
        clearTimeout(copyResetTimer);
      }
      copyResetTimer = setTimeout(() => {
        copyResetTimer = null;
        copyBtn.textContent = 'Copy';
      }, delayMs);
    };
    copyBtn.addEventListener('click', async () => {
      let copied = false;
      try {
        if (
          typeof navigator !== 'undefined' &&
          navigator.clipboard &&
          typeof navigator.clipboard.writeText === 'function'
        ) {
          await navigator.clipboard.writeText(codeText);
          copied = true;
        }
      } catch {
        copied = false;
      }
      if (!copied) {
        copied = legacyCopyText(codeText);
      }
      if (copied) {
        copyBtn.textContent = 'Copied';
        scheduleCopyLabelReset(1200);
      } else {
        copyBtn.textContent = 'Copy failed';
        scheduleCopyLabelReset(1500);
      }
    });
    actions.appendChild(copyBtn);

    const insertBtn = document.createElement('button');
    insertBtn.type = 'button';
    insertBtn.className = 'code-action-btn';
    insertBtn.textContent = 'Insert';
    insertBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'insertCode', code: codeText });
    });
    actions.appendChild(insertBtn);

    const saveFileBtn = document.createElement('button');
    saveFileBtn.type = 'button';
    saveFileBtn.className = 'code-action-btn';
    saveFileBtn.textContent = 'Save File';
    saveFileBtn.addEventListener('click', () => {
      vscode.postMessage({
        type: 'createFileFromCode',
        code: codeText,
        language
      });
    });
    actions.appendChild(saveFileBtn);

    header.appendChild(actions);
    wrapper.appendChild(header);

    const pre = document.createElement('pre');
    const code = document.createElement('code');
    renderHighlightedCode(code, codeText, language);
    pre.appendChild(code);
    wrapper.appendChild(pre);

    return wrapper;
  }

  function parseFenceOpen(line, minIndent = 0, maxIndent = 3) {
    const match = /^(\s*)(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
    if (!match) {
      return null;
    }
    const indent = match[1].replace(/\t/g, '  ').length;
    if (indent < minIndent || indent > maxIndent) {
      return null;
    }
    const fenceToken = match[2];
    const fenceChar = fenceToken[0];
    const info = match[3];
    if (fenceChar === '`' && info.includes('`')) {
      return null;
    }
    return {
      indent,
      char: fenceChar,
      length: fenceToken.length,
      language: info.trim().split(/\s+/)[0] || ''
    };
  }

  function isFenceClose(line, openFence, maxStripIndent = 3) {
    const match = /^(\s*)(?:(`+)|(~+))\s*$/.exec(line);
    if (!match) {
      return false;
    }
    const indent = match[1].replace(/\t/g, '  ').length;
    if (indent > maxStripIndent) {
      return false;
    }
    const closeToken = match[2] || match[3] || '';
    return (
      closeToken &&
      closeToken[0] === openFence.char &&
      closeToken.length >= openFence.length
    );
  }

  function stripIndentSpaces(line, maxSpaces) {
    let expanded = line.replace(/^\t+/, (tabs) => '  '.repeat(tabs.length));
    let removed = 0;
    while (removed < maxSpaces && expanded[removed] === ' ') {
      removed += 1;
    }
    return expanded.slice(removed);
  }

  function splitTableRow(line) {
    const cells = [];
    let current = '';
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '\\' && line[i + 1] === '|') {
        current += '|';
        i += 1;
        continue;
      }
      if (ch === '|') {
        cells.push(current);
        current = '';
        continue;
      }
      current += ch;
    }
    cells.push(current);

    if (cells.length > 0 && /^\s*$/.test(cells[0])) {
      cells.shift();
    }
    if (cells.length > 0 && /^\s*$/.test(cells[cells.length - 1])) {
      cells.pop();
    }
    return cells.map((cell) => cell.trim());
  }

  function parseTableAlignments(line) {
    if (!line || !line.includes('|')) {
      return null;
    }
    const cells = splitTableRow(line);
    if (!cells.length) {
      return null;
    }
    const alignments = [];
    for (const cell of cells) {
      if (!/^:?-{1,}:?$/.test(cell)) {
        return null;
      }
      const left = cell.startsWith(':');
      const right = cell.endsWith(':');
      if (left && right) {
        alignments.push('center');
      } else if (right) {
        alignments.push('right');
      } else if (left) {
        alignments.push('left');
      } else {
        alignments.push('');
      }
    }
    return alignments;
  }

  function isHorizontalRuleLine(line) {
    return /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line);
  }

  function renderBlocksToContainer(container, lines) {
    let paragraphLines = [];
    let listStack = []; // Array<{ el, type: 'ul' | 'ol', indent: number, lastLi: HTMLLIElement | null, activeP: HTMLParagraphElement | null, sawBlankInItem: boolean }>

    const flushParagraph = () => {
      if (!paragraphLines.length) {
        return;
      }
      const p = document.createElement('p');
      for (let i = 0; i < paragraphLines.length; i += 1) {
        if (i > 0) {
          p.appendChild(document.createElement('br'));
        }
        appendInlineNodes(p, paragraphLines[i]);
      }
      container.appendChild(p);
      paragraphLines = [];
    };

    const flushList = () => {
      if (listStack.length > 0) {
        container.appendChild(listStack[0].el);
        listStack = [];
      }
    };

    const createListElement = (type, startNumber) => {
      const el = document.createElement(type);
      if (type === 'ol' && Number.isFinite(startNumber) && startNumber > 1) {
        el.start = startNumber;
      }
      return el;
    };

    const appendListItem = (type, indent, itemText, orderedNumber) => {
      while (
        listStack.length > 0 &&
        indent < listStack[listStack.length - 1].indent
      ) {
        listStack.pop();
      }

      const top = listStack[listStack.length - 1];
      if (!top) {
        listStack.push({
          el: createListElement(type, orderedNumber),
          type,
          indent,
          lastLi: null,
          activeP: null,
          sawBlankInItem: false
        });
      } else if (indent > top.indent && top.lastLi) {
        const nestedEl = createListElement(type, orderedNumber);
        top.lastLi.appendChild(nestedEl);
        listStack.push({
          el: nestedEl,
          type,
          indent,
          lastLi: null,
          activeP: null,
          sawBlankInItem: false
        });
      } else if (top.type !== type) {
        if (listStack.length === 1) {
          flushList();
          listStack.push({
            el: createListElement(type, orderedNumber),
            type,
            indent,
            lastLi: null,
            activeP: null,
            sawBlankInItem: false
          });
        } else {
          listStack.pop();
          const parent = listStack[listStack.length - 1];
          const siblingEl = createListElement(type, orderedNumber);
          (parent.lastLi || container).appendChild(siblingEl);
          listStack.push({
            el: siblingEl,
            type,
            indent,
            lastLi: null,
            activeP: null,
            sawBlankInItem: false
          });
        }
      }

      const currentList = listStack[listStack.length - 1];
      const li = document.createElement('li');
      if (type === 'ol' && Number.isFinite(orderedNumber)) {
        li.value = orderedNumber;
      }
      appendInlineNodes(li, itemText);
      currentList.el.appendChild(li);
      currentList.lastLi = li;
      currentList.activeP = null;
      currentList.sawBlankInItem = false;
    };

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];

      // Indented fenced code block inside an active list item (e.g. 4-space indented ```js)
      if (listStack.length > 0) {
        const indentedFence = parseFenceOpen(line, 2, 64);
        if (indentedFence) {
          const codeLines = [];
          let j = i + 1;
          for (; j < lines.length; j += 1) {
            if (isFenceClose(lines[j], indentedFence, 64)) {
              break;
            }
            codeLines.push(stripIndentSpaces(lines[j], indentedFence.indent));
          }
          const currentList = listStack[listStack.length - 1];
          if (currentList.lastLi) {
            currentList.lastLi.appendChild(
              createCodeBlockElement(indentedFence.language, codeLines.join('\n'))
            );
            currentList.activeP = null;
            currentList.sawBlankInItem = true;
          }
          i = j < lines.length ? j : lines.length - 1;
          continue;
        }
      }

      // Top-level fenced code block (0-3 leading spaces)
      const topFence = parseFenceOpen(line, 0, 3);
      if (topFence) {
        flushParagraph();
        flushList();
        const codeLines = [];
        let j = i + 1;
        for (; j < lines.length; j += 1) {
          if (isFenceClose(lines[j], topFence, 3)) {
            break;
          }
          codeLines.push(lines[j]);
        }
        container.appendChild(
          createCodeBlockElement(topFence.language, codeLines.join('\n'))
        );
        i = j < lines.length ? j : lines.length - 1;
        continue;
      }

      // Horizontal rule
      if (isHorizontalRuleLine(line)) {
        flushParagraph();
        flushList();
        container.appendChild(document.createElement('hr'));
        continue;
      }

      // Heading
      const headingMatch = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
      if (headingMatch) {
        flushParagraph();
        flushList();
        const level = Math.min(6, headingMatch[1].length);
        const heading = document.createElement(`h${level}`);
        appendInlineNodes(heading, headingMatch[2]);
        container.appendChild(heading);
        continue;
      }

      // Blockquote
      if (/^ {0,3}>\s?/.test(line)) {
        flushParagraph();
        flushList();
        const quoteLines = [];
        let j = i;
        while (j < lines.length && /^ {0,3}>\s?/.test(lines[j])) {
          quoteLines.push(lines[j].replace(/^ {0,3}>\s?/, ''));
          j += 1;
        }
        const blockquote = document.createElement('blockquote');
        renderBlocksToContainer(blockquote, quoteLines);
        container.appendChild(blockquote);
        i = j - 1;
        continue;
      }

      // GFM Pipe Table
      if (i + 1 < lines.length && line.includes('|')) {
        const alignments = parseTableAlignments(lines[i + 1]);
        const headers = alignments ? splitTableRow(line) : null;
        if (alignments && headers && headers.length === alignments.length) {
          flushParagraph();
          flushList();

          const wrap = document.createElement('div');
          wrap.className = 'table-wrap scroller';
          wrap.setAttribute('tabindex', '0');
          wrap.setAttribute('role', 'region');
          wrap.setAttribute('aria-label', 'Table');

          const table = document.createElement('table');
          const thead = document.createElement('thead');
          const headerRow = document.createElement('tr');
          headers.forEach((cellText, colIdx) => {
            const th = document.createElement('th');
            th.setAttribute('scope', 'col');
            if (alignments[colIdx]) {
              th.style.textAlign = alignments[colIdx];
            }
            appendInlineNodes(th, cellText);
            headerRow.appendChild(th);
          });
          thead.appendChild(headerRow);
          table.appendChild(thead);

          const tbody = document.createElement('tbody');
          let j = i + 2;
          while (j < lines.length) {
            const rowLine = lines[j];
            if (
              !rowLine.trim() ||
              !rowLine.includes('|') ||
              parseFenceOpen(rowLine, 0, 3) ||
              isHorizontalRuleLine(rowLine) ||
              /^ {0,3}(?:#{1,6}\s|>\s?)/.test(rowLine)
            ) {
              break;
            }
            const cells = splitTableRow(rowLine);
            const tr = document.createElement('tr');
            for (let colIdx = 0; colIdx < headers.length; colIdx += 1) {
              const td = document.createElement('td');
              if (alignments[colIdx]) {
                td.style.textAlign = alignments[colIdx];
              }
              appendInlineNodes(td, cells[colIdx] ?? '');
              tr.appendChild(td);
            }
            tbody.appendChild(tr);
            j += 1;
          }
          table.appendChild(tbody);
          wrap.appendChild(table);
          container.appendChild(wrap);
          i = j - 1;
          continue;
        }
      }

      // Unordered list item
      const ulMatch = /^(\s*)[-*]\s+(.+)$/.exec(line);
      if (ulMatch) {
        flushParagraph();
        appendListItem(
          'ul',
          ulMatch[1].replace(/\t/g, '  ').length,
          ulMatch[2],
          null
        );
        continue;
      }

      // Ordered list item
      const olMatch = /^(\s*)(\d+)\.\s+(.+)$/.exec(line);
      if (olMatch) {
        flushParagraph();
        appendListItem(
          'ol',
          olMatch[1].replace(/\t/g, '  ').length,
          olMatch[3],
          Number(olMatch[2])
        );
        continue;
      }

      // Blank line
      if (!line.trim()) {
        flushParagraph();
        if (listStack.length > 0) {
          let nextNonBlank = '';
          for (let k = i + 1; k < lines.length; k += 1) {
            if (lines[k].trim()) {
              nextNonBlank = lines[k];
              break;
            }
          }
          const continuesList =
            Boolean(nextNonBlank) &&
            !isHorizontalRuleLine(nextNonBlank) &&
            (/^\s*[-*]\s+/.test(nextNonBlank) ||
              /^\s*\d+\.\s+/.test(nextNonBlank) ||
              Boolean(parseFenceOpen(nextNonBlank, 2, 64)) ||
              /^\s{2,}\S/.test(nextNonBlank));
          if (continuesList) {
            listStack[listStack.length - 1].sawBlankInItem = true;
            listStack[listStack.length - 1].activeP = null;
          } else {
            flushList();
          }
        }
        continue;
      }

      // Continuation line inside an active list item
      if (listStack.length > 0) {
        const currentList = listStack[listStack.length - 1];
        const isIndentedContinuation = /^\s{2,}\S/.test(line);
        if (currentList.lastLi && (isIndentedContinuation || !currentList.sawBlankInItem)) {
          const trimmedLine = line.trim();
          if (currentList.sawBlankInItem) {
            const p = document.createElement('p');
            appendInlineNodes(p, trimmedLine);
            currentList.lastLi.appendChild(p);
            currentList.activeP = p;
            currentList.sawBlankInItem = false;
          } else if (currentList.activeP) {
            currentList.activeP.appendChild(document.createTextNode(' '));
            appendInlineNodes(currentList.activeP, trimmedLine);
          } else {
            currentList.lastLi.appendChild(document.createTextNode(' '));
            appendInlineNodes(currentList.lastLi, trimmedLine);
          }
          continue;
        }
        flushList();
      }

      paragraphLines.push(line);
    }

    flushParagraph();
    flushList();
  }

  function renderMarkdownToFragment(markdownText) {
    const fragment = document.createDocumentFragment();
    const lines = String(markdownText || '').split(/\r?\n/);
    renderBlocksToContainer(fragment, lines);
    return fragment;
  }

  function toolRowIcon(status) {
    switch (status) {
      case 'done':
        return '✓';
      case 'error':
      case 'rejected':
        return '✕';
      case 'running':
        return '◌';
      default:
        return '•';
    }
  }

  function summarizeToolGroup(toolCalls, isActiveAssistant, hasPendingApproval) {
    let edits = 0;
    let reads = 0;
    let commands = 0;
    let errors = 0;
    let runningTool = null;

    for (const tc of toolCalls) {
      if (tc.status === 'running') {
        runningTool = tc;
      }
      if (tc.status === 'error' || tc.status === 'rejected') {
        errors += 1;
      }
      if (
        tc.name === 'write_file' ||
        tc.name === 'edit_file' ||
        tc.name === 'delete_file'
      ) {
        edits += 1;
      } else if (
        tc.name === 'read_file' ||
        tc.name === 'list_files' ||
        tc.name === 'search_files' ||
        tc.name === 'get_diagnostics'
      ) {
        reads += 1;
      } else if (tc.name === 'run_command') {
        commands += 1;
      }
    }

    const stepCount = toolCalls.length;
    const stepWord = stepCount === 1 ? 'step' : 'steps';

    if (runningTool) {
      return {
        title: `${runningTool.summary || runningTool.name} · ${stepCount} ${stepWord}`,
        indicator: 'spinner',
        errors
      };
    }

    if (hasPendingApproval) {
      return {
        title: `Waiting for approval · ${stepCount} ${stepWord}`,
        indicator: 'wait',
        errors
      };
    }

    if (isActiveAssistant) {
      return {
        title: `Working · ${stepCount} ${stepWord} done…`,
        indicator: 'spinner',
        errors
      };
    }

    const parts = [];
    if (edits > 0) {
      parts.push(`${edits} ${edits === 1 ? 'edit' : 'edits'}`);
    }
    if (commands > 0) {
      parts.push(`${commands} ${commands === 1 ? 'command' : 'commands'}`);
    }
    if (reads > 0) {
      parts.push(`${reads} ${reads === 1 ? 'read' : 'reads'}`);
    }

    return {
      title: `Used ${stepCount} ${stepWord}${parts.length ? ` (${parts.join(', ')})` : ''}`,
      indicator: 'none',
      errors
    };
  }

  function detectLanguageFromPathClient(filePath) {
    const extMatch = /\.([a-zA-Z0-9]+)$/.exec(String(filePath || '').trim());
    if (!extMatch) return 'text';
    const ext = extMatch[1].toLowerCase();
    const map = {
      ts: 'ts',
      mts: 'ts',
      cts: 'ts',
      tsx: 'tsx',
      js: 'js',
      mjs: 'js',
      cjs: 'js',
      jsx: 'jsx',
      py: 'python',
      css: 'css',
      scss: 'scss',
      html: 'html',
      htm: 'html',
      svg: 'svg',
      xml: 'xml',
      json: 'json',
      md: 'markdown',
      sh: 'bash',
      bash: 'bash',
      zsh: 'bash',
      yaml: 'yaml',
      yml: 'yaml',
      go: 'go',
      rs: 'rust',
      sql: 'sql'
    };
    return map[ext] || 'text';
  }

  function fallbackPreviewFromArgs(tc) {
    if (!tc.argsPreview) {
      return [];
    }
    try {
      const parsed = JSON.parse(tc.argsPreview);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const lang = detectLanguageFromPathClient(parsed.path);
        const labelPath = parsed.path || tc.name;
        if (typeof parsed.content === 'string') {
          return [{ label: labelPath, language: lang, code: parsed.content, kind: 'code' }];
        }
        if (typeof parsed.old_text === 'string' && typeof parsed.new_text === 'string') {
          return [
            { label: `Remove · ${labelPath}`, language: lang, code: parsed.old_text, kind: 'remove' },
            { label: `Add · ${labelPath}`, language: lang, code: parsed.new_text, kind: 'add' }
          ];
        }
        if (typeof parsed.command === 'string') {
          return [{ label: 'Shell command', language: 'bash', code: parsed.command, kind: 'code' }];
        }
      }
    } catch {
      // Fallback to raw JSON preview
    }
    return [{ label: tc.name, language: 'json', code: tc.argsPreview, kind: 'json' }];
  }

  function renderToolPreviewBlocks(tc) {
    const blocks =
      Array.isArray(tc.preview) && tc.preview.length > 0
        ? tc.preview
        : fallbackPreviewFromArgs(tc);
    if (!blocks.length) {
      return null;
    }

    const container = document.createElement('div');
    container.className = 'tool-preview-blocks';

    for (const block of blocks) {
      const card = document.createElement('div');
      card.className = `tool-preview-block${block.kind ? ` kind-${block.kind}` : ''}`;

      const hdr = document.createElement('div');
      hdr.className = 'tool-preview-header';

      const lbl = document.createElement('span');
      lbl.className = 'tool-preview-label';
      lbl.textContent = block.label || tc.name;
      hdr.appendChild(lbl);

      const langBadge = document.createElement('span');
      langBadge.className = 'tool-preview-lang';
      langBadge.textContent = block.language || 'text';
      hdr.appendChild(langBadge);

      card.appendChild(hdr);

      const pre = document.createElement('pre');
      pre.className = 'tool-preview-pre scroller';
      const codeEl = document.createElement('code');
      renderHighlightedCode(codeEl, block.code || '', block.language);
      pre.appendChild(codeEl);
      card.appendChild(pre);

      if (block.note) {
        const note = document.createElement('div');
        note.className = 'tool-preview-note';
        note.textContent = block.note;
        card.appendChild(note);
      }

      container.appendChild(card);
    }

    return container;
  }

  function createToolRowDetailsElement(tc) {
    const extra = document.createElement('div');
    extra.className = 'tool-row-details';

    if (tc.resultPreview) {
      const resultLine = document.createElement('div');
      resultLine.className = 'tool-result-preview';
      resultLine.textContent = tc.resultPreview;
      extra.appendChild(resultLine);
    }

    const previewEl = renderToolPreviewBlocks(tc);
    if (previewEl) {
      extra.appendChild(previewEl);
    }

    return extra;
  }

  function createToolGroupElement(
    msg,
    groupTools,
    isActiveAssistant,
    hasPendingApproval
  ) {
    const details = document.createElement('details');
    details.className = 'tool-group';
    details.open = Boolean(msg.toolsExpanded);
    details.addEventListener('toggle', () => {
      msg.toolsExpanded = details.open;
    });

    const summaryInfo = summarizeToolGroup(
      groupTools,
      isActiveAssistant,
      hasPendingApproval
    );
    const summaryEl = document.createElement('summary');
    summaryEl.className = 'tool-group-summary';

    const chevron = document.createElement('span');
    chevron.className = 'tool-group-chevron';
    chevron.textContent = '▸';
    summaryEl.appendChild(chevron);

    if (summaryInfo.indicator === 'spinner') {
      const spinner = document.createElement('span');
      spinner.className = 'agw-spinner';
      summaryEl.appendChild(spinner);
    } else if (summaryInfo.indicator === 'wait') {
      const waitDot = document.createElement('span');
      waitDot.className = 'status-dot-wait';
      summaryEl.appendChild(waitDot);
    }

    const titleSpan = document.createElement('span');
    titleSpan.className = 'tool-group-title';
    titleSpan.textContent = summaryInfo.title;
    summaryEl.appendChild(titleSpan);

    if (summaryInfo.errors > 0) {
      const errPill = document.createElement('span');
      errPill.className = 'tool-group-errors';
      errPill.textContent = `${summaryInfo.errors} failed`;
      summaryEl.appendChild(errPill);
    }

    details.appendChild(summaryEl);

    const timeline = document.createElement('div');
    timeline.className = 'tool-timeline';

    for (const tc of groupTools) {
      const wrap = document.createElement('div');
      wrap.className = 'tool-row-wrap';

      const rowBtn = document.createElement('button');
      rowBtn.type = 'button';
      rowBtn.className = 'tool-row';
      rowBtn.setAttribute('aria-expanded', String(Boolean(tc.expanded)));

      const icon = document.createElement('span');
      icon.className = `tool-row-icon status-${tc.status}`;
      if (tc.status === 'running') {
        const spin = document.createElement('span');
        spin.className = 'agw-spinner agw-spinner-sm';
        icon.appendChild(spin);
      } else {
        icon.textContent = toolRowIcon(tc.status);
      }
      rowBtn.appendChild(icon);

      const textSpan = document.createElement('span');
      textSpan.className = 'tool-row-summary';
      textSpan.textContent = tc.summary || tc.name;
      rowBtn.appendChild(textSpan);

      if (tc.resultPreview) {
        const metaSpan = document.createElement('span');
        metaSpan.className = 'tool-row-meta';
        metaSpan.textContent = tc.resultPreview;
        rowBtn.appendChild(metaSpan);
      }

      wrap.appendChild(rowBtn);

      let detailsEl = null;
      const syncRowDetails = () => {
        rowBtn.setAttribute('aria-expanded', String(Boolean(tc.expanded)));
        if (tc.expanded) {
          if (!detailsEl) {
            detailsEl = createToolRowDetailsElement(tc);
            wrap.appendChild(detailsEl);
          }
        } else if (detailsEl) {
          if (detailsEl.parentNode === wrap) {
            wrap.removeChild(detailsEl);
          }
          detailsEl = null;
        }
      };

      if (tc.expanded) {
        syncRowDetails();
      }

      rowBtn.addEventListener('click', () => {
        tc.expanded = !tc.expanded;
        syncRowDetails();
      });

      timeline.appendChild(wrap);
    }

    details.appendChild(timeline);
    return details;
  }

  function createToolApprovalCardElement(tc) {
    const card = document.createElement('div');
    card.className = 'tool-approval-card';

    const header = document.createElement('div');
    header.className = 'tool-card-header';

    const summary = document.createElement('span');
    summary.className = 'tool-summary';
    summary.textContent = tc.summary || tc.name;
    header.appendChild(summary);

    const badge = document.createElement('span');
    badge.className = 'tool-status';
    badge.textContent = 'Needs approval';
    header.appendChild(badge);

    card.appendChild(header);

    const previewEl = renderToolPreviewBlocks(tc);
    if (previewEl) {
      const details = document.createElement('details');
      details.className = 'tool-details';
      details.open = tc.argsExpanded !== false;
      details.addEventListener('toggle', () => {
        tc.argsExpanded = details.open;
      });
      const summaryEl = document.createElement('summary');
      summaryEl.textContent = `Arguments (${tc.name})`;
      details.appendChild(summaryEl);
      details.appendChild(previewEl);
      card.appendChild(details);
    }

    if (tc.approvalId) {
      const bar = document.createElement('div');
      bar.className = 'tool-approval-bar';

      if (tc.canPreviewDiff) {
        const diffBtn = document.createElement('button');
        diffBtn.type = 'button';
        diffBtn.className = 'secondary-btn';
        diffBtn.textContent = 'Preview Diff';
        diffBtn.addEventListener('click', () => {
          vscode.postMessage({
            type: 'previewToolDiff',
            approvalId: tc.approvalId
          });
        });
        bar.appendChild(diffBtn);
      }

      const approveBtn = document.createElement('button');
      approveBtn.type = 'button';
      approveBtn.className = 'primary-btn';
      approveBtn.textContent = 'Approve';

      const rejectBtn = document.createElement('button');
      rejectBtn.type = 'button';
      rejectBtn.className = 'secondary-btn';
      rejectBtn.textContent = 'Reject';

      const decide = (approved) => {
        approveBtn.disabled = true;
        rejectBtn.disabled = true;
        vscode.postMessage({
          type: 'toolApprovalResponse',
          approvalId: tc.approvalId,
          approved
        });
      };

      approveBtn.addEventListener('click', () => decide(true));
      rejectBtn.addEventListener('click', () => decide(false));

      bar.appendChild(approveBtn);
      bar.appendChild(rejectBtn);
      card.appendChild(bar);
    }

    return card;
  }

  const articleSlots = new WeakMap();

  function placeOrderedChildren(parent, orderedNodes, managedNodes) {
    for (const node of managedNodes) {
      if (node && !orderedNodes.includes(node) && node.parentNode === parent) {
        parent.removeChild(node);
      }
    }
    for (let i = 0; i < orderedNodes.length; i += 1) {
      const node = orderedNodes[i];
      if (!node || node.parentNode === parent) {
        continue;
      }
      let ref = null;
      for (let k = i + 1; k < orderedNodes.length; k += 1) {
        if (orderedNodes[k] && orderedNodes[k].parentNode === parent) {
          ref = orderedNodes[k];
          break;
        }
      }
      parent.insertBefore(node, ref);
    }
  }

  function syncMessageArticle(article, msg, isActiveAssistant) {
    let slots = articleSlots.get(article);
    if (!slots) {
      slots = {
        msg,
        header: null,
        roleSpan: null,
        stepBadge: null,
        lastStepBadgeKey: '',
        attInfo: null,
        skillsRow: null,
        reasoningDetails: null,
        reasoningBody: null,
        lastReasoning: null,
        toolGroupEl: null,
        lastToolGroupKey: '',
        approvalListEl: null,
        lastApprovalKey: '',
        body: null,
        lastDisplayText: null,
        activityBar: null,
        activityTextEl: null,
        errorEl: null,
        continueBar: null
      };
      articleSlots.set(article, slots);
    } else {
      slots.msg = msg;
    }

    const pendingApprovals = (msg.toolCalls || []).filter(
      (tc) => tc.status === 'awaiting_approval'
    );
    const groupTools = (msg.toolCalls || []).filter(
      (tc) => tc.status !== 'awaiting_approval'
    );

    const nextClassName = `message ${msg.role}${
      isActiveAssistant ? ' is-streaming' : ''
    }`;
    if (article.className !== nextClassName) {
      article.className = nextClassName;
    }

    if (!slots.header) {
      const header = document.createElement('div');
      header.className = 'message-header';

      const roleSpan = document.createElement('span');
      roleSpan.className = 'message-role';
      roleSpan.textContent =
        msg.role === 'user' ? 'You' : msg.model ? msg.model : 'Assistant';
      header.appendChild(roleSpan);

      slots.header = header;
      slots.roleSpan = roleSpan;

      if (msg.attachments && msg.attachments.length) {
        const attInfo = document.createElement('span');
        attInfo.className = 'message-attachments';
        attInfo.textContent = msg.attachments.map((a) => a.label).join(', ');
        header.appendChild(attInfo);
        slots.attInfo = attInfo;
      }
    }

    if (isActiveAssistant) {
      const stepBadgeKey =
        pendingApprovals.length > 0
          ? 'awaiting_approval'
          : `working:${msg.currentStep || 0}:${msg.maxSteps || 0}`;
      if (!slots.stepBadge) {
        slots.stepBadge = document.createElement('span');
        slots.stepBadge.className = 'step-badge';
        slots.header.insertBefore(slots.stepBadge, slots.attInfo || null);
      }
      if (slots.lastStepBadgeKey !== stepBadgeKey) {
        slots.stepBadge.textContent = '';
        if (pendingApprovals.length > 0) {
          const waitDot = document.createElement('span');
          waitDot.className = 'status-dot-wait';
          slots.stepBadge.appendChild(waitDot);
          slots.stepBadge.appendChild(document.createTextNode('Awaiting approval'));
        } else {
          const spin = document.createElement('span');
          spin.className = 'agw-spinner agw-spinner-sm';
          slots.stepBadge.appendChild(spin);
          let stepLabel = 'Working';
          if (msg.currentStep > 0) {
            stepLabel =
              msg.maxSteps > 0
                ? `Step ${msg.currentStep}/${msg.maxSteps}`
                : `Step ${msg.currentStep}`;
          }
          slots.stepBadge.appendChild(document.createTextNode(stepLabel));
        }
        slots.lastStepBadgeKey = stepBadgeKey;
      }
    } else if (slots.stepBadge) {
      if (slots.stepBadge.parentNode === slots.header) {
        slots.header.removeChild(slots.stepBadge);
      }
      slots.stepBadge = null;
      slots.lastStepBadgeKey = '';
    }

    if (!slots.skillsRow && msg.skills && msg.skills.length) {
      const skillsRow = document.createElement('div');
      skillsRow.className = 'message-skills-row';
      for (const sk of msg.skills) {
        const tag = document.createElement('span');
        tag.className = 'message-skill-tag';
        tag.textContent = `⚡ ${sk.name} (${sk.scope})`;
        skillsRow.appendChild(tag);
      }
      slots.skillsRow = skillsRow;
    }

    const oldReasoningDetails = slots.reasoningDetails;
    if (msg.reasoning) {
      if (!slots.reasoningDetails) {
        const details = document.createElement('details');
        details.className = 'reasoning-details';
        details.open = Boolean(msg.reasoningExpanded);
        details.addEventListener('toggle', () => {
          msg.reasoningExpanded = details.open;
        });

        const summary = document.createElement('summary');
        summary.textContent = 'Thought';
        details.appendChild(summary);

        const rBody = document.createElement('div');
        rBody.className = 'reasoning-body';
        details.appendChild(rBody);

        slots.reasoningDetails = details;
        slots.reasoningBody = rBody;
      }
      if (slots.lastReasoning !== msg.reasoning) {
        slots.reasoningBody.textContent = msg.reasoning;
        slots.lastReasoning = msg.reasoning;
      }
    } else {
      slots.reasoningDetails = null;
      slots.reasoningBody = null;
      slots.lastReasoning = null;
    }

    const oldToolGroupEl = slots.toolGroupEl;
    if (groupTools.length > 0) {
      const toolGroupKey = JSON.stringify({
        isActiveAssistant,
        hasPendingApproval: pendingApprovals.length > 0,
        tools: groupTools.map((tc) => [
          tc.toolCallId,
          tc.name,
          tc.summary,
          tc.status,
          tc.resultPreview,
          tc.argsPreview,
          tc.preview
        ])
      });
      if (!slots.toolGroupEl || slots.lastToolGroupKey !== toolGroupKey) {
        slots.toolGroupEl = createToolGroupElement(
          msg,
          groupTools,
          isActiveAssistant,
          pendingApprovals.length > 0
        );
        slots.lastToolGroupKey = toolGroupKey;
      }
    } else {
      slots.toolGroupEl = null;
      slots.lastToolGroupKey = '';
    }

    const oldApprovalListEl = slots.approvalListEl;
    if (pendingApprovals.length > 0) {
      const approvalKey = JSON.stringify(
        pendingApprovals.map((tc) => [
          tc.toolCallId,
          tc.name,
          tc.summary,
          tc.status,
          tc.approvalId,
          tc.canPreviewDiff,
          tc.argsPreview,
          tc.preview
        ])
      );
      if (!slots.approvalListEl || slots.lastApprovalKey !== approvalKey) {
        const approvalList = document.createElement('div');
        approvalList.className = 'tool-approval-list';
        for (const tc of pendingApprovals) {
          approvalList.appendChild(createToolApprovalCardElement(tc));
        }
        slots.approvalListEl = approvalList;
        slots.lastApprovalKey = approvalKey;
      }
    } else {
      slots.approvalListEl = null;
      slots.lastApprovalKey = '';
    }

    const oldBody = slots.body;
    if (msg.role === 'user') {
      if (!slots.body) {
        const body = document.createElement('div');
        body.className = 'message-body';
        const p = document.createElement('p');
        p.style.whiteSpace = 'pre-wrap';
        p.textContent = msg.displayText;
        body.appendChild(p);
        slots.body = body;
        slots.lastDisplayText = msg.displayText;
      }
    } else if (msg.displayText) {
      if (!slots.body) {
        const body = document.createElement('div');
        body.className = 'message-body';
        slots.body = body;
        slots.lastDisplayText = null;
      }
      if (slots.lastDisplayText !== msg.displayText) {
        const prevScrolls = Array.from(
          slots.body.querySelectorAll('pre'),
          (pre) => pre.scrollLeft
        );
        slots.body.textContent = '';
        slots.body.appendChild(renderMarkdownToFragment(msg.displayText));
        if (prevScrolls.length > 0) {
          const newPres = slots.body.querySelectorAll('pre');
          const count = Math.min(prevScrolls.length, newPres.length);
          for (let i = 0; i < count; i += 1) {
            if (prevScrolls[i]) {
              newPres[i].scrollLeft = prevScrolls[i];
            }
          }
        }
        slots.lastDisplayText = msg.displayText;
      }
    } else {
      slots.body = null;
      slots.lastDisplayText = null;
    }

    const oldActivityBar = slots.activityBar;
    if (isActiveAssistant && pendingApprovals.length === 0) {
      const runningTool = groupTools.find((tc) => tc.status === 'running');
      let statusText = 'Thinking…';
      if (runningTool) {
        statusText = `Running: ${runningTool.summary || runningTool.name}…`;
      } else if (msg.toolCalls && msg.toolCalls.length > 0) {
        const stepInfo =
          msg.currentStep > 0
            ? ` (Step ${msg.currentStep}${msg.maxSteps > 0 ? `/${msg.maxSteps}` : ''})`
            : '';
        statusText = `Thinking next step${stepInfo}…`;
      } else if (msg.displayText) {
        statusText = 'Streaming response…';
      }

      if (!slots.activityBar) {
        const activityBar = document.createElement('div');
        activityBar.className = 'live-activity-bar';

        const spin = document.createElement('span');
        spin.className = 'agw-spinner';
        activityBar.appendChild(spin);

        const textEl = document.createElement('span');
        textEl.className = 'live-activity-text';
        activityBar.appendChild(textEl);

        const elapsedEl = document.createElement('span');
        elapsedEl.id = 'live-elapsed';
        elapsedEl.className = 'live-elapsed';
        elapsedEl.textContent = formatElapsed(state.streamStartedAt);
        activityBar.appendChild(elapsedEl);

        slots.activityBar = activityBar;
        slots.activityTextEl = textEl;
      }
      if (slots.activityTextEl.textContent !== statusText) {
        slots.activityTextEl.textContent = statusText;
      }
    } else {
      slots.activityBar = null;
      slots.activityTextEl = null;
    }

    const oldErrorEl = slots.errorEl;
    if (msg.error) {
      if (!slots.errorEl) {
        const err = document.createElement('div');
        err.className = 'message-error';
        slots.errorEl = err;
      }
      if (slots.errorEl.textContent !== msg.error) {
        slots.errorEl.textContent = msg.error;
      }
    } else {
      slots.errorEl = null;
    }

    const oldContinueBar = slots.continueBar;
    if (msg.stepLimit && !state.streaming) {
      if (!slots.continueBar) {
        const bar = document.createElement('div');
        bar.className = 'continue-bar';

        const label = document.createElement('span');
        label.textContent = `Paused after ${msg.stepLimit.maxSteps} agent steps.`;
        bar.appendChild(label);

        const continueBtn = document.createElement('button');
        continueBtn.type = 'button';
        continueBtn.className = 'primary-btn';
        continueBtn.textContent = `Continue (+${msg.stepLimit.maxSteps} steps)`;
        continueBtn.addEventListener('click', () => {
          if (state.streaming) {
            return;
          }
          const model = currentModelId() || msg.model;
          if (!model) {
            showBanner('Select a model from the bottom bar or enter a custom model ID.', true);
            return;
          }
          msg.stepLimit = undefined;
          msg.error = '';
          const requestId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
          state.activeRequestId = requestId;
          setStreaming(true);
          updateActiveAssistantMessage();
          scrollToBottom(true);
          vscode.postMessage({
            type: 'continueAgent',
            requestId,
            model,
            agentMode: state.agentMode,
            autoApproveEdits: state.autoApproveEdits
          });
        });
        bar.appendChild(continueBtn);
        slots.continueBar = bar;
      }
    } else {
      slots.continueBar = null;
    }

    const desiredNodes = [
      slots.header,
      slots.skillsRow,
      slots.reasoningDetails,
      slots.toolGroupEl,
      slots.approvalListEl,
      slots.body,
      slots.activityBar,
      slots.errorEl,
      slots.continueBar
    ].filter(Boolean);

    const managedNodes = [
      slots.header,
      slots.skillsRow,
      oldReasoningDetails,
      slots.reasoningDetails,
      oldToolGroupEl,
      slots.toolGroupEl,
      oldApprovalListEl,
      slots.approvalListEl,
      oldBody,
      slots.body,
      oldActivityBar,
      slots.activityBar,
      oldErrorEl,
      slots.errorEl,
      oldContinueBar,
      slots.continueBar
    ].filter(Boolean);

    placeOrderedChildren(article, desiredNodes, managedNodes);
  }

  function renderMessages() {
    state.renderScheduled = false;
    const stickToBottom = isNearBottom(messagesList);
    messagesList.textContent = '';

    if (!state.messages.length) {
      updateEmptyHistoryButton();
      messagesList.appendChild(emptyState);
      return;
    }

    for (const msg of state.messages) {
      const isActiveAssistant =
        state.streaming &&
        msg === state.messages[state.messages.length - 1] &&
        msg.role === 'assistant';
      const article = document.createElement('article');
      syncMessageArticle(article, msg, isActiveAssistant);
      messagesList.appendChild(article);
    }

    if (stickToBottom) {
      messagesList.scrollTop = messagesList.scrollHeight;
    }
  }

  function appendMessagesFrom(startIndex) {
    if (emptyState.parentNode === messagesList) {
      messagesList.removeChild(emptyState);
    }
    if (messagesList.children.length !== startIndex) {
      renderMessages();
      return;
    }
    for (let i = startIndex; i < state.messages.length; i += 1) {
      const msg = state.messages[i];
      const isActiveAssistant =
        state.streaming &&
        i === state.messages.length - 1 &&
        msg.role === 'assistant';
      const article = document.createElement('article');
      syncMessageArticle(article, msg, isActiveAssistant);
      messagesList.appendChild(article);
    }
  }

  function updateActiveAssistantMessage() {
    state.renderScheduled = false;
    if (!state.messages.length) {
      renderMessages();
      return;
    }
    const active = state.messages[state.messages.length - 1];
    const lastArticle =
      messagesList.children && messagesList.children.length > 0
        ? messagesList.children[messagesList.children.length - 1]
        : null;
    const slots = lastArticle ? articleSlots.get(lastArticle) : null;
    if (!lastArticle || !slots || slots.msg !== active) {
      renderMessages();
      return;
    }
    const stickToBottom = isNearBottom(messagesList);
    const isActiveAssistant = state.streaming && active.role === 'assistant';
    syncMessageArticle(lastArticle, active, isActiveAssistant);
    if (stickToBottom) {
      messagesList.scrollTop = messagesList.scrollHeight;
    }
  }

  function scheduleRender() {
    if (state.renderScheduled) {
      return;
    }
    state.renderScheduled = true;
    requestAnimationFrame(() => {
      if (!state.renderScheduled) {
        return;
      }
      state.renderScheduled = false;
      updateActiveAssistantMessage();
    });
  }

  function buildApiContent(userPrompt, attachments) {
    if (!attachments.length) {
      return userPrompt;
    }
    const blocks = attachments.map((att) => {
      const header = att.lineRange
        ? `File: ${att.filePath} (${att.lineRange})`
        : `File: ${att.filePath}`;
      const maxTicks = Math.max(
        0,
        ...(att.content.match(/`+/g) || []).map((m) => m.length)
      );
      const fence = '`'.repeat(Math.max(3, maxTicks + 1));
      return `${header}\n${fence}${att.languageId}\n${att.content}\n${fence}`;
    });
    return `${blocks.join('\n\n')}\n\n${userPrompt}`;
  }

  function sendPrompt(promptText, extraAttachments = []) {
    const trimmed = promptText.trim();
    if (!trimmed || state.streaming) {
      return false;
    }

    const model = currentModelId();
    if (!model) {
      showBanner('Select a model from the bottom bar or enter a custom model ID.', true);
      return false;
    }

    closeSkillMenu();
    showBanner('');

    const combinedAttachments = [...state.pendingAttachments, ...extraAttachments];
    const combinedSkills = [...state.pendingSkills];
    state.pendingAttachments = [];
    state.pendingSkills = [];
    renderAttachments();

    const apiContent = buildApiContent(trimmed, combinedAttachments);
    const attachmentMeta = combinedAttachments.map((att) => ({
      label: att.label,
      filePath: att.filePath,
      lineRange: att.lineRange
    }));

    const startIndex = state.messages.length;
    state.messages.push({
      role: 'user',
      displayText: trimmed,
      attachments: attachmentMeta,
      skills: combinedSkills.map((s) => ({ name: s.name, scope: s.scope }))
    });

    const requestId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    state.activeRequestId = requestId;

    state.messages.push({
      role: 'assistant',
      model,
      displayText: '',
      reasoning: '',
      error: '',
      toolCalls: []
    });

    setStreaming(true);
    appendMessagesFrom(startIndex);
    scrollToBottom(true);

    vscode.postMessage({
      type: 'sendMessage',
      requestId,
      model,
      userContent: apiContent,
      userDisplayText: trimmed,
      attachmentMeta,
      skillIds: combinedSkills.map((s) => s.id),
      agentMode: state.agentMode,
      autoApproveEdits: state.autoApproveEdits
    });
    return true;
  }

  chatForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = promptInput.value;
    if (sendPrompt(text)) {
      promptInput.value = '';
    }
  });

  promptInput.addEventListener('input', () => {
    syncSlashMenuFromCursor();
  });

  promptInput.addEventListener('click', () => {
    syncSlashMenuFromCursor();
  });

  promptInput.addEventListener('keyup', (event) => {
    if (
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown' ||
      event.key === 'Enter' ||
      event.key === 'Tab' ||
      event.key === 'Escape'
    ) {
      return;
    }
    syncSlashMenuFromCursor();
  });

  promptInput.addEventListener('keydown', (event) => {
    if (state.skillMenuOpen) {
      const filtered = getFilteredSkills();
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (filtered.length > 0) {
          state.skillMenuActiveIndex =
            (state.skillMenuActiveIndex + 1) % filtered.length;
          renderSkillMenu();
        }
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (filtered.length > 0) {
          state.skillMenuActiveIndex =
            (state.skillMenuActiveIndex - 1 + filtered.length) % filtered.length;
          renderSkillMenu();
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeSkillMenu();
        return;
      }
      if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
        if (event.isComposing || event.keyCode === 229) {
          return;
        }
        if (filtered.length > 0) {
          event.preventDefault();
          selectSkill(filtered[state.skillMenuActiveIndex] || filtered[0]);
          return;
        }
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      chatForm.requestSubmit();
    }
  });

  attachSkillBtn.addEventListener('click', () => {
    if (state.skillMenuOpen) {
      closeSkillMenu();
      return;
    }
    closeModeMenu();
    closeModelMenu();
    state.skillMenuOpen = true;
    state.skillMenuManual = true;
    state.skillMenuQuery = '';
    state.skillMenuTriggerStart = -1;
    state.skillMenuActiveIndex = 0;
    renderSkillMenu();
    promptInput.focus();
  });

  refreshSkillsBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'refreshSkills' });
  });

  document.addEventListener('click', (event) => {
    if (!state.skillMenuOpen) {
      return;
    }
    const target = event.target;
    if (
      target instanceof Node &&
      !skillPickerMenu.contains(target) &&
      !attachSkillBtn.contains(target) &&
      target !== promptInput
    ) {
      closeSkillMenu();
    }
  });

  if (!supportsCommandFor) {
    modeMenuTrigger.removeAttribute('commandfor');
    modeMenuTrigger.removeAttribute('command');
    if (supportsPopover) {
      modeMenuTrigger.setAttribute('popovertarget', 'mode-menu-popover');
    } else {
      modeMenuTrigger.addEventListener('click', () => {
        const nextOpen = !isModeMenuOpen();
        modeMenuPopover.classList.toggle('is-open', nextOpen);
        handleModePopoverToggle(nextOpen);
      });
    }
  }

  if (!('focusGroup' in HTMLElement.prototype)) {
    modeMenu.setAttribute('role', 'menu');
    modeMenu.addEventListener(
      'keydown',
      (event) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          return;
        }
        const items = modeOptions.filter((item) => !item.disabled);
        if (!items.length) {
          return;
        }
        const current = items.indexOf(document.activeElement);
        let next = 0;
        if (event.key === 'Home') {
          next = 0;
        } else if (event.key === 'End') {
          next = items.length - 1;
        } else if (current < 0) {
          next = event.key === 'ArrowUp' ? items.length - 1 : 0;
        } else {
          next =
            (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) %
            items.length;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        items[next].focus({ preventScroll: true });
      },
      true
    );
  }

  modeMenuTrigger.addEventListener('pointerdown', () => {
    enterMenuOnOpen = false;
    lastMenuInputWasPointer = true;
  });

  modeMenuTrigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      enterMenuOnOpen = true;
      lastMenuInputWasPointer = false;
      if (isModeMenuOpen()) {
        const targetOption =
          modeOptions.find((opt) => opt.dataset.mode === state.mode) || modeOptions[0];
        targetOption?.focus({ preventScroll: true });
        enterMenuOnOpen = false;
      } else {
        modeMenuTrigger.click();
      }
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      enterMenuOnOpen = true;
      lastMenuInputWasPointer = false;
    }
  });

  if (supportsPopover) {
    modeMenuPopover.addEventListener('toggle', (event) => {
      handleModePopoverToggle(event.newState === 'open');
    });
  }

  modeMenu.addEventListener('pointerdown', () => {
    lastMenuInputWasPointer = true;
  });

  modeMenu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeModeMenu({ restoreFocus: true });
      return;
    }
    if (event.key === 'Tab') {
      closeModeMenu();
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      const option =
        document.activeElement instanceof HTMLElement
          ? document.activeElement.closest('.mode-option')
          : null;
      if (option instanceof HTMLElement) {
        event.preventDefault();
        lastMenuInputWasPointer = false;
        selectMode(option.dataset.mode, { fromPointer: false });
      }
    }
  });

  for (const option of modeOptions) {
    option.addEventListener('pointermove', (event) => {
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      if (hit && option.contains(hit) && document.activeElement !== option) {
        option.focus({ preventScroll: true });
      }
    });

    option.addEventListener('click', () => {
      selectMode(option.dataset.mode, { fromPointer: lastMenuInputWasPointer });
      lastMenuInputWasPointer = false;
    });
  }

  document.addEventListener('focusin', (event) => {
    if (!isModeMenuOpen()) {
      return;
    }
    const target = event.target;
    if (
      target instanceof Node &&
      !modeMenuTrigger.contains(target) &&
      !modeMenuPopover.contains(target)
    ) {
      closeModeMenu();
    }
  });

  if (!supportsPopover) {
    document.addEventListener('click', (event) => {
      if (!isModeMenuOpen()) {
        return;
      }
      const target = event.target;
      if (
        target instanceof Node &&
        !modeMenuTrigger.contains(target) &&
        !modeMenuPopover.contains(target)
      ) {
        closeModeMenu();
      }
    });
  }

  if (!supportsCommandFor) {
    modelMenuTrigger.removeAttribute('commandfor');
    modelMenuTrigger.removeAttribute('command');
    if (supportsPopover) {
      modelMenuTrigger.setAttribute('popovertarget', 'model-menu-popover');
    } else {
      modelMenuTrigger.addEventListener('click', () => {
        const nextOpen = !isModelMenuOpen();
        modelMenuPopover.classList.toggle('is-open', nextOpen);
        handleModelPopoverToggle(nextOpen);
      });
    }
  }

  modelMenuTrigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (isModelMenuOpen()) {
        modelSearchInput.focus({ preventScroll: true });
      } else {
        modelMenuTrigger.click();
      }
    }
  });

  if (supportsPopover) {
    modelMenuPopover.addEventListener('toggle', (event) => {
      handleModelPopoverToggle(event.newState === 'open');
    });
  }

  modelSearchInput.addEventListener('input', () => {
    state.modelSearchQuery = modelSearchInput.value;
    state.modelActiveIndex = 0;
    renderModelList();
  });

  modelMenuPopover.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeModelMenu({ restoreFocus: true });
      return;
    }
    const entries = getModelPickerEntries();
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (entries.length > 0) {
        state.modelActiveIndex = (state.modelActiveIndex + 1) % entries.length;
        renderModelList();
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (entries.length > 0) {
        state.modelActiveIndex =
          (state.modelActiveIndex - 1 + entries.length) % entries.length;
        renderModelList();
      }
      return;
    }
    if (event.key === 'Enter') {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      const target = event.target;
      const isNonOptionButton =
        target === refreshModelsBtn ||
        (target &&
          ((typeof target.closest === 'function' &&
            (target.closest('#refresh-models-btn') ||
              (target.closest('button') && !target.closest('.model-option')))) ||
            (target.tagName === 'BUTTON' &&
              !(target.classList && target.classList.contains('model-option')))));
      if (isNonOptionButton) {
        return;
      }
      const chosen = entries[state.modelActiveIndex];
      const fallbackId = modelSearchInput.value.trim();
      if (chosen) {
        event.preventDefault();
        selectModelById(chosen.id, { close: true });
      } else if (fallbackId) {
        event.preventDefault();
        selectModelById(fallbackId, { close: true });
      }
    }
  });

  document.addEventListener('focusin', (event) => {
    if (!isModelMenuOpen()) {
      return;
    }
    const target = event.target;
    if (
      target instanceof Node &&
      !modelMenuTrigger.contains(target) &&
      !modelMenuPopover.contains(target)
    ) {
      closeModelMenu();
    }
  });

  if (!supportsPopover) {
    document.addEventListener('click', (event) => {
      if (!isModelMenuOpen()) {
        return;
      }
      const target = event.target;
      if (
        target instanceof Node &&
        !modelMenuTrigger.contains(target) &&
        !modelMenuPopover.contains(target)
      ) {
        closeModelMenu();
      }
    });
  }

  refreshModelsBtn.addEventListener('click', () => {
    state.modelsLoading = true;
    refreshModelsBtn.classList.add('is-spinning');
    setConnectionStatus('Refreshing models...');
    vscode.postMessage({
      type: 'refreshModels',
      baseUrl: baseUrlInput.value.trim()
    });
  });

  historyToggleBtn.addEventListener('click', () => {
    const isHidden = historyPanel.classList.contains('hidden');
    setHistoryOpen(isHidden);
  });

  emptyHistoryBtn.addEventListener('click', () => {
    setHistoryOpen(true);
  });

  historySearchInput.addEventListener('input', () => {
    renderHistoryList();
  });

  clearHistoryBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'clearHistory' });
  });

  settingsToggleBtn.addEventListener('click', () => {
    const isHidden = settingsPanel.classList.contains('hidden');
    setSettingsOpen(isHidden);
  });

  newChatBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'newChat' });
    state.messages = [];
    state.pendingAttachments = [];
    state.pendingSkills = [];
    state.activeSessionId = null;
    state.activeRequestId = null;
    closeSkillMenu();
    setStreaming(false);
    setHistoryOpen(false);
    syncChatTitle('New Chat');
    showBanner('');
    renderAttachments();
    renderMessages();
  });

  function parseNumericInput(inputEl, fallback) {
    const raw = inputEl.value.trim();
    if (raw === '') {
      return fallback;
    }
    const num = Number(raw);
    return Number.isFinite(num) ? num : fallback;
  }

  saveSettingsBtn.addEventListener('click', () => {
    setConnectionStatus('Saving and connecting...');
    vscode.postMessage({
      type: 'saveSettings',
      baseUrl: baseUrlInput.value.trim(),
      defaultModel: defaultModelInput.value.trim(),
      apiKey: apiKeyInput.value,
      maxAgentSteps: parseNumericInput(maxAgentStepsInput, 25),
      commandTimeoutSeconds: parseNumericInput(commandTimeoutInput, 120)
    });
    apiKeyInput.value = '';
  });

  clearKeyBtn.addEventListener('click', () => {
    apiKeyInput.value = '';
    vscode.postMessage({
      type: 'saveSettings',
      baseUrl: baseUrlInput.value.trim(),
      defaultModel: defaultModelInput.value.trim(),
      clearApiKey: true,
      maxAgentSteps: parseNumericInput(maxAgentStepsInput, 25),
      commandTimeoutSeconds: parseNumericInput(commandTimeoutInput, 120)
    });
  });

  attachFileBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'attachActiveFile' });
  });

  attachSelectionBtn.addEventListener('click', () => {
    vscode.postMessage({ type: 'attachSelection' });
  });

  stopBtn.addEventListener('click', () => {
    if (state.activeRequestId) {
      vscode.postMessage({
        type: 'stopGeneration',
        requestId: state.activeRequestId
      });
    }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') {
      return;
    }

    switch (msg.type) {
      case 'init':
      case 'settingsSaved': {
        baseUrlInput.value = msg.settings.baseUrl || '';
        defaultModelInput.value = msg.settings.defaultModel || '';
        maxAgentStepsInput.value = String(msg.settings.maxAgentSteps ?? 25);
        commandTimeoutInput.value = String(msg.settings.commandTimeoutSeconds ?? 120);
        state.defaultModel = msg.settings.defaultModel || '';
        apiKeyBadge.textContent = msg.hasApiKey ? 'Stored' : 'Not set';
        if (msg.type === 'settingsSaved') {
          setConnectionStatus('Settings saved. Fetching models...');
        }
        break;
      }

      case 'modelsLoaded': {
        state.modelsLoading = false;
        refreshModelsBtn.classList.remove('is-spinning');
        state.models = msg.models || [];
        populateModelOptions(state.models);
        setConnectionStatus(
          `Connected (${state.models.length} models via ${msg.resolvedUrl})`
        );
        showBanner('');
        break;
      }

      case 'modelsError': {
        state.modelsLoading = false;
        refreshModelsBtn.classList.remove('is-spinning');
        state.models = [];
        populateModelOptions([]);
        if (!currentModelId() && state.defaultModel) {
          state.selectedModel = state.defaultModel;
          syncModelTrigger();
        }
        setConnectionStatus(msg.error, true);
        break;
      }

      case 'skillsLoaded': {
        state.skills = msg.skills || [];
        attachSkillBtn.title = `Pick a project or global skill (${state.skills.length} available, or type / in prompt)`;
        if (state.skillMenuOpen) {
          renderSkillMenu();
        }
        break;
      }

      case 'historyUpdated': {
        state.historySessions = msg.sessions || [];
        state.activeSessionId = msg.activeSessionId ?? null;
        syncChatTitle();
        updateEmptyHistoryButton();
        if (!historyPanel.classList.contains('hidden')) {
          renderHistoryList();
        }
        break;
      }

      case 'sessionLoaded': {
        const session = msg.session;
        if (!session) {
          return;
        }
        state.activeSessionId = session.id;
        state.messages = (session.uiMessages || []).map((m) => ({
          role: m.role,
          model: m.model,
          displayText: m.displayText || '',
          reasoning: m.reasoning || '',
          error: m.error || '',
          attachments: m.attachments || [],
          skills: m.skills || [],
          toolCalls: m.toolCalls || []
        }));
        state.pendingAttachments = [];
        state.pendingSkills = [];
        state.activeRequestId = null;
        closeSkillMenu();
        setStreaming(false);
        if (session.model) {
          selectModelById(session.model, { persist: true });
        }
        syncChatTitle(session.title);
        showBanner('');
        renderAttachments();
        renderMessages();
        scrollToBottom(true);
        break;
      }

      case 'sessionCleared': {
        state.activeSessionId = null;
        state.messages = [];
        state.pendingAttachments = [];
        state.pendingSkills = [];
        state.activeRequestId = null;
        closeSkillMenu();
        setStreaming(false);
        syncChatTitle('New Chat');
        renderAttachments();
        renderMessages();
        break;
      }

      case 'openHistoryPanel': {
        setHistoryOpen(true);
        break;
      }

      case 'attachmentAdded': {
        if (msg.attachment) {
          state.pendingAttachments.push(msg.attachment);
          renderAttachments();
        }
        break;
      }

      case 'statusNotice': {
        showBanner(msg.text, msg.level === 'error');
        break;
      }

      case 'agentStep': {
        if (msg.requestId !== state.activeRequestId) {
          return;
        }
        const active = state.messages[state.messages.length - 1];
        if (active && active.role === 'assistant') {
          active.currentStep = msg.step;
          active.maxSteps = msg.maxSteps;
          if (
            msg.step > 1 &&
            active.displayText &&
            !active.displayText.endsWith('\n\n')
          ) {
            active.displayText += active.displayText.endsWith('\n') ? '\n' : '\n\n';
          }
          scheduleRender();
        }
        break;
      }

      case 'stepLimitReached': {
        if (msg.requestId !== state.activeRequestId) {
          return;
        }
        const active = state.messages[state.messages.length - 1];
        if (active && active.role === 'assistant') {
          active.stepLimit = {
            stepsRun: msg.stepsRun,
            maxSteps: msg.maxSteps
          };
        }
        break;
      }

      case 'streamReasoning': {
        if (msg.requestId !== state.activeRequestId) {
          return;
        }
        const active = state.messages[state.messages.length - 1];
        if (active && active.role === 'assistant') {
          active.reasoning += msg.delta;
          scheduleRender();
        }
        break;
      }

      case 'streamDelta': {
        if (msg.requestId !== state.activeRequestId) {
          return;
        }
        const active = state.messages[state.messages.length - 1];
        if (active && active.role === 'assistant') {
          active.displayText += msg.delta;
          scheduleRender();
        }
        break;
      }

      case 'toolCallUpdate': {
        if (msg.requestId !== state.activeRequestId) {
          return;
        }
        const active = state.messages[state.messages.length - 1];
        if (!active || active.role !== 'assistant') {
          return;
        }
        if (!active.toolCalls) {
          active.toolCalls = [];
        }
        const existing = active.toolCalls.find(
          (item) => item.toolCallId === msg.toolCallId
        );
        const payload = {
          toolCallId: msg.toolCallId,
          name: msg.name,
          summary: msg.summary,
          argsPreview: msg.argsPreview,
          preview: msg.preview,
          status: msg.status,
          approvalId: msg.approvalId,
          canPreviewDiff: msg.canPreviewDiff,
          resultPreview: msg.resultPreview
        };
        if (existing) {
          Object.assign(existing, payload);
        } else {
          active.toolCalls.push(payload);
        }
        updateActiveAssistantMessage();
        scrollToBottom(false);
        break;
      }

      case 'streamEnd': {
        if (msg.requestId !== state.activeRequestId) {
          return;
        }
        state.activeRequestId = null;
        setStreaming(false);
        updateActiveAssistantMessage();
        break;
      }

      case 'streamError': {
        if (msg.requestId !== state.activeRequestId) {
          return;
        }
        const active = state.messages[state.messages.length - 1];
        if (active && active.role === 'assistant') {
          active.error = msg.aborted ? 'Stopped by user.' : msg.error;
        }
        state.activeRequestId = null;
        setStreaming(false);
        updateActiveAssistantMessage();
        break;
      }

      case 'triggerPrompt': {
        const attachments = msg.attachment ? [msg.attachment] : [];
        sendPrompt(msg.prompt, attachments);
        break;
      }
    }
  });

  syncModeControls();
  syncModelTrigger();
  syncChatTitle();
  vscode.postMessage({ type: 'ready' });
})();
