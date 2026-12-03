import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function readRepo(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function extractBlock(src, startRe, endRe) {
  const startMatch = startRe.exec(src);
  assert.ok(startMatch, `Start pattern not found: ${startRe}`);
  const rest = src.slice(startMatch.index);
  const endMatch = endRe.exec(rest);
  assert.ok(endMatch, `End pattern not found: ${endRe}`);
  return rest.slice(0, endMatch.index);
}

// =========================================================================
// AUD-1035: resetStaleProgressChats failure preservation & concurrent poll race
// =========================================================================
test('AUD-1035: resetStaleProgressChats preserves state on failure and prevents concurrent poll resurrection on success', async () => {
  const hudSrc = readRepo('sidecars/panel/ui-src/js/05-progress-hud.js');
  const resetFn = extractBlock(
    hudSrc,
    /async function resetStaleProgressChats\(/,
    /\n\s*function agDoesTaskMatchWorkspaceFilter/
  );
  const archiveBlock = extractBlock(
    hudSrc,
    /const _agClearedCompletedKeys = new Set\(\);/,
    /\n\s*function renderRecentCompletedUi/
  );

  // Part 1: Failure (HTTP 500 and network throw) must NOT wipe local pinned or tracked state
  {
    const statuses = [];
    let throwErr = false;
    const pinnedTask = {
      key: 'chat-1:1000',
      conversationId: 'chat-1',
      finishedAt: 1000,
      status: 'completed',
    };
    const tracked = Object.create(null);
    tracked['chat-1'] = { conversationId: 'chat-1', status: 'completed', completedAt: 1000, percent: 100 };

    const ctx = vm.createContext({
      Set,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Math,
      Date,
      JSON,
      _agPinnedCompletedTask: pinnedTask,
      _agLastTrackedChatsByCid: tracked,
      _agRecentCompletedTasks: [pinnedTask],
      AG_RECENT_COMPLETED_MAX: 12,
      _selectedWorkspaceMode: '__auto__',
      _autoWorkspaceResolved: '',
      _activeWorkspaceResolved: '',
      renderTaskProgressAndHud: () => {},
      flashStatus: (m) => statuses.push(m),
      L: (_ru, en) => en,
      panelFetch: async () => {
        if (throwErr) throw new Error('offline');
        return { ok: false, status: 500, json: async () => ({ ok: false, error: 'boom' }) };
      },
    });
    vm.runInContext(
      archiveBlock + '\n' + resetFn + '\nthis.resetStaleProgressChats = resetStaleProgressChats;',
      ctx
    );

    await ctx.resetStaleProgressChats();
    assert.equal(ctx._agPinnedCompletedTask, pinnedTask, 'HTTP failure must not wipe _agPinnedCompletedTask on reset_stale');
    assert.ok(ctx._agLastTrackedChatsByCid['chat-1'], 'HTTP failure must not wipe _agLastTrackedChatsByCid on reset_stale');

    throwErr = true;
    await ctx.resetStaleProgressChats('chat-1');
    assert.equal(ctx._agPinnedCompletedTask, pinnedTask, 'Network throw must not wipe _agPinnedCompletedTask on dismiss_chat');
    assert.ok(ctx._agLastTrackedChatsByCid['chat-1'], 'Network throw must not wipe _agLastTrackedChatsByCid on dismiss_chat');
    assert.equal(statuses.length, 2);
  }

  // Part 2: Concurrent telemetry poll during in-flight POST /api/hud must NOT resurrect dismissed chat
  for (const mode of ['reset_stale', 'dismiss_chat']) {
    let resolveHudPost = null;
    const chatObj = {
      conversationId: 'chat-42',
      status: 'completed',
      percent: 100,
      completedAt: 1700000000000,
      updatedAt: 1700000000000,
      topicLabel: 'Fix auth race',
    };

    const ctx = vm.createContext({
      Set,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Math,
      Date,
      JSON,
      _agPinnedCompletedTask: null,
      _agLastTrackedChatsByCid: Object.create(null),
      _agRecentCompletedTasks: [],
      AG_RECENT_COMPLETED_MAX: 12,
      _selectedWorkspaceMode: '__auto__',
      _autoWorkspaceResolved: '',
      _activeWorkspaceResolved: '',
      flashStatus: () => {},
      L: (_ru, en) => en,
      panelFetch: () => new Promise((resolve) => {
        resolveHudPost = () => resolve({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, taskProgress: { activeChats: [] } }),
        });
      }),
    });

    // Simulate renderTaskProgressAndHud's exact tracking/archiving pass (L748-765)
    ctx.renderTaskProgressAndHud = function simulateRenderTracking(progress) {
      const rawChats = Array.isArray(progress && progress.activeChats) ? progress.activeChats : [];
      const rawChatByCid = Object.create(null);
      rawChats.forEach((c) => {
        if (!c || !c.conversationId) return;
        rawChatByCid[c.conversationId] = c;
        ctx._agLastTrackedChatsByCid[c.conversationId] = c;
        if (c.status === 'completed' || Number(c.percent || 0) >= 100) {
          ctx.agArchiveCompletedChat(c);
        }
      });
      Object.keys(ctx._agLastTrackedChatsByCid).forEach((prevCid) => {
        if (!rawChatByCid[prevCid]) {
          const prevChat = ctx._agLastTrackedChatsByCid[prevCid];
          delete ctx._agLastTrackedChatsByCid[prevCid];
          if (prevChat && prevChat.status !== 'idle') {
            ctx.agArchiveCompletedChat({
              ...prevChat,
              status: prevChat.status === 'error' ? 'error' : 'completed',
              percent: 100,
            });
          }
        }
      });
    };

    vm.runInContext(
      archiveBlock +
        '\n' +
        resetFn +
        '\nthis.agArchiveCompletedChat = agArchiveCompletedChat;\nthis.resetStaleProgressChats = resetStaleProgressChats;',
      ctx
    );

    // Initial state: chat-42 is tracked & pinned
    ctx.renderTaskProgressAndHud({ activeChats: [chatObj] });
    assert.equal(ctx._agPinnedCompletedTask && ctx._agPinnedCompletedTask.conversationId, 'chat-42');

    // User initiates reset/dismiss -> POST /api/hud in flight
    const resetPromise = mode === 'dismiss_chat'
      ? ctx.resetStaleProgressChats('chat-42')
      : ctx.resetStaleProgressChats();
    assert.ok(typeof resolveHudPost === 'function', 'POST /api/hud should be in flight');

    // Concurrent in-flight telemetry poll resolves before POST /api/hud finishes
    ctx.renderTaskProgressAndHud({ activeChats: [chatObj] });
    assert.ok(ctx._agLastTrackedChatsByCid['chat-42'], 'Concurrent poll repopulates tracked map');

    // POST /api/hud now succeeds with activeChats: []
    resolveHudPost();
    await resetPromise;

    assert.equal(
      ctx._agPinnedCompletedTask,
      null,
      `[${mode}] Dismissed chat must NOT be resurrected into _agPinnedCompletedTask after POST /api/hud`
    );
    assert.equal(
      ctx._agLastTrackedChatsByCid['chat-42'],
      undefined,
      `[${mode}] Dismissed chat must be cleared from _agLastTrackedChatsByCid`
    );

    // Late stale telemetry poll arriving after POST /api/hud must also not re-pin chat-42
    ctx.renderTaskProgressAndHud({ activeChats: [chatObj] });
    assert.equal(
      ctx._agPinnedCompletedTask,
      null,
      `[${mode}] Late stale telemetry poll with same completedAt must not re-pin dismissed chat`
    );
  }
});

// =========================================================================
// AUD-1034: Multi-project -> single-project transition cleans up animations
// =========================================================================
test('AUD-1034: multi-project to single-project transition cleans up departed project chat animations before removing .ag-project-group', () => {
  const hudSrc = readRepo('sidecars/panel/ui-src/js/05-progress-hud.js');
  const cleanupFn = extractBlock(
    hudSrc,
    /function cleanupChatRowAnimState\(/,
    /\n\s*\/\/ Always keep at least 1 stable status-bar capsule/
  );
  // Extract the exact single-project else branch of renderTaskProgressAndHud
  const elseBranchBlock = extractBlock(
    hudSrc,
    /Array\.from\(stackEl\.querySelectorAll\('\.ag-project-group:not\(\.closing\)'\)\)/,
    /\n\s*syncActiveChatsStackFade\(stackEl\);/
  );
  const singleProjectBody = elseBranchBlock.slice(elseBranchBlock.indexOf('} else {') + '} else {'.length);
  const singleProjectTrimmed = singleProjectBody.replace(/\}\s*$/, '');

  // Minimal live DOM tree where removing a parent .ag-project-group truly detaches its descendants from stackEl
  function makeNode(classes, attrs = {}) {
    const classSet = new Set(classes);
    const node = {
      parentNode: null,
      children: [],
      classList: {
        contains: (c) => classSet.has(c),
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c),
      },
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
      appendChild(child) {
        if (child.parentNode) child.remove();
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      closest(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : sel;
        let cur = this;
        while (cur) {
          if (cur.classList && cur.classList.contains(cls)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (root) => {
          for (const ch of root.children) {
            if (matchesSel(ch, sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
    };
    return node;
  }

  function matchesSel(node, sel) {
    if (sel === '.ag-project-group') return node.classList.contains('ag-project-group');
    if (sel === '.ag-chat-task-item:not(.closing)') {
      return node.classList.contains('ag-chat-task-item') && !node.classList.contains('closing');
    }
    if (sel === '.ag-subagent-item[data-sub-cid]') {
      return node.classList.contains('ag-subagent-item') && node.getAttribute('data-sub-cid') !== null;
    }
    return false;
  }

  const stackEl = makeNode(['ag-active-chats-stack']);
  const grpA = makeNode(['ag-project-group'], { 'data-project': 'ProjA' });
  const chatA = makeNode(['ag-chat-task-item'], { 'data-cid': 'chat-A' });
  grpA.appendChild(chatA);

  const grpB = makeNode(['ag-project-group'], { 'data-project': 'ProjB' });
  const chatB = makeNode(['ag-chat-task-item'], { 'data-cid': 'chat-B' });
  const subB = makeNode(['ag-subagent-item'], { 'data-sub-cid': 'sub-B' });
  chatB.appendChild(subB);
  grpB.appendChild(chatB);

  stackEl.appendChild(grpA);
  stackEl.appendChild(grpB);

  const cancelledFrames = [];
  const ctx = vm.createContext({
    Array,
    Set,
    stackEl,
    chats: [{ conversationId: 'chat-A' }],
    activeIds: new Set(['chat-A']),
    _agPctAnimFrameByChat: { 'chat-A': 101, 'chat-B': 202, 'sub:sub-B': 303 },
    _agDisplayedPctByChat: { 'chat-A': 40, 'chat-B': 75, 'sub:sub-B': 55 },
    _agExpandedSubagentsByChat: { 'chat-A': true, 'chat-B': true },
    _agExpandedBgTasksByChat: { 'chat-B': true },
    _agShowAllBgTasksByChat: { 'chat-B': true },
    _agExpandedStepsByChat: { 'chat-B': new Set(['step-1']) },
    cancelChatPctAnim(key) {
      if (ctx._agPctAnimFrameByChat[key]) {
        cancelledFrames.push(key);
        delete ctx._agPctAnimFrameByChat[key];
      }
    },
    renderSingleChatRow(container, _prev, c) {
      if (c.conversationId === 'chat-A') {
        container.appendChild(chatA); // moves active chat-A out of grpA into stackEl
        return chatA;
      }
      return null;
    },
    agSmoothCollapseAndRemoveNode(node) {
      node.remove();
    },
  });

  vm.runInContext(cleanupFn + '\n' + singleProjectTrimmed, ctx);

  assert.deepEqual(
    cancelledFrames.sort(),
    ['chat-B', 'sub:sub-B'],
    'Departed project chat and its subagent rAF loops must be cancelled before removing .ag-project-group'
  );
  assert.equal(ctx._agDisplayedPctByChat['chat-B'], undefined);
  assert.equal(ctx._agDisplayedPctByChat['sub:sub-B'], undefined);
  assert.equal(ctx._agExpandedSubagentsByChat['chat-B'], undefined);
  assert.equal(ctx._agExpandedBgTasksByChat['chat-B'], undefined);
  assert.equal(ctx._agShowAllBgTasksByChat['chat-B'], undefined);
  assert.equal(ctx._agExpandedStepsByChat['chat-B'], undefined);
  // Active chat-A state & DOM must survive
  assert.equal(ctx._agDisplayedPctByChat['chat-A'], 40);
  assert.equal(ctx._agPctAnimFrameByChat['chat-A'], 101);
  assert.equal(stackEl.querySelectorAll('.ag-project-group').length, 0);
  assert.equal(chatA.parentNode, stackEl);
});

// =========================================================================
// AUD-1041 & AUD-1040: Autocomplete / @-suggest workspace epoch + ghost accept
// =========================================================================
test('AUD-1041 & AUD-1040: workspace epoch guards autocomplete & @-suggest, clearLocalRagChat cancels pending ops, and partial accept cancels in-flight GPU', async () => {
  const compSrc = readRepo('sidecars/panel/ui-src/js/06-smart-composer.js');
  const blockSchedule = extractBlock(
    compSrc,
    /function cancelSmartComposerPendingRequests\(\)/,
    /\n\s*let _smartComposerStatusTimer = null;/
  );
  const blockClearRag = extractBlock(
    compSrc,
    /function clearLocalRagChat\(\)/,
    /\n\s*async function askLocalRagChat\(/
  );
  const blockAt = extractBlock(
    compSrc,
    /let _composerAtTimer = null;/,
    /\n\s*function selectComposerAtItem\(/
  );

  let wsEpoch = 1;
  const renderedChips = [];
  const atMenuEl = { style: { display: 'none' }, innerHTML: '' };
  const inputEl = {
    value: 'fix @foo',
    selectionStart: 8,
    selectionEnd: 8,
    focus() {},
    setSelectionRange(a, b) {
      this.selectionStart = a;
      this.selectionEnd = b;
    },
  };

  let pendingFast = [];
  let pendingGpu = [];
  let pendingAt = [];
  let lastGpuSignal = null;

  const ctx = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    Promise,
    AbortController,
    RegExp,
    setTimeout,
    clearTimeout,
    _smartReqSeq: 0,
    _smartFastTimer: null,
    _smartGpuTimer: null,
    _smartGpuAbortCtrl: null,
    _smartGhostText: '',
    _smartGhostSource: '',
    _smartLastDraft: '',
    _localRagHistory: [],
    _localRagEpoch: 0,
    _localRagActiveReqId: '',
    _localRagAbortCtrl: null,
    _localRagBusy: false,
    _localRagLastHeaderMeta: null,
    _localRagShowZeroTokBadge: false,
    currentState: { gpuEnabled: true },
    document: {
      getElementById(id) {
        if (id === 'smartComposerInput') return inputEl;
        if (id === 'composerAtMenu') return atMenuEl;
        return null;
      },
      querySelector: () => null,
    },
    getPanelWorkspaceEpoch: () => wsEpoch,
    L: (_ru, en) => en,
    isRu: () => false,
    pickText: (o, a, b, fb) => (o && (o[b] || o[a])) || fb || '',
    escapeHtml: (s) => String(s || ''),
    renderSmartComposerChips: (chips) => renderedChips.push(chips),
    renderSmartComposerMirror: () => {},
    updateComposerEngineBadge: () => {},
    flashComposerStatus: () => {},
    renderLocalRagMessages: () => {},
    cancelPendingComposerAuxOps: () => {},
    setAskLocalRagButtonLabel: () => {},
    panelFetch(url, opts = {}) {
      if (url === '/api/autocomplete') {
        const body = JSON.parse(opts.body || '{}');
        if (body.stage === 'fast') {
          return new Promise((resolve) => pendingFast.push(resolve));
        }
        if (body.stage === 'gpu') {
          lastGpuSignal = opts.signal || null;
          return new Promise((resolve) => pendingGpu.push(resolve));
        }
      }
      if (url === '/api/composer/at-suggest') {
        return new Promise((resolve) => pendingAt.push(resolve));
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    },
  });

  vm.runInContext(
    blockSchedule +
      '\n' +
      blockClearRag +
      '\n' +
      blockAt +
      '\nthis.scheduleSmartAutocomplete = scheduleSmartAutocomplete;' +
      '\nthis.acceptSmartComposerGhost = acceptSmartComposerGhost;' +
      '\nthis.clearLocalRagChat = clearLocalRagChat;' +
      '\nthis.checkSmartComposerAtTrigger = checkSmartComposerAtTrigger;' +
      '\nthis.getGhost = () => _smartGhostText;' +
      '\nthis.getReqSeq = () => _smartReqSeq;' +
      '\nthis.getGpuAbortCtrl = () => _smartGpuAbortCtrl;',
    ctx
  );

  // --- AUD-1041 Part A: Workspace epoch switch drops in-flight fast, GPU, and @-suggest responses ---
  ctx.scheduleSmartAutocomplete('fix @foo');
  ctx.checkSmartComposerAtTrigger('fix @foo');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(pendingFast.length, 1, 'Fast autocomplete fetch should be in flight');
  assert.equal(pendingGpu.length, 1, 'GPU autocomplete fetch should be in flight');
  assert.equal(pendingAt.length, 1, '@-suggest fetch should be in flight');

  // Switch workspace from 1 -> 2 (even without clearLocalRagChat, wsEpoch guard must block stale responses)
  wsEpoch = 2;
  pendingFast.shift()({
    ok: true,
    json: async () => ({ ok: true, chips: ['WS1_FAST_CHIP'], continuation: ' ws1_fast' }),
  });
  pendingGpu.shift()({
    ok: true,
    json: async () => ({ ok: true, chips: ['WS1_GPU_CHIP'], continuation: ' ws1_gpu', source: 'gpu', latencyMs: 12 }),
  });
  pendingAt.shift()({
    ok: true,
    json: async () => ({ ok: true, items: [{ token: '@file:ws1.mjs', labelEn: 'ws1' }] }),
  });
  await new Promise((r) => setTimeout(r, 25));

  assert.deepEqual(renderedChips, [], 'Stale Workspace A chips must not overwrite Workspace B chips');
  assert.equal(ctx.getGhost(), '', 'Stale Workspace A ghost text must not leak into Workspace B');
  assert.equal(atMenuEl.style.display, 'none', 'Stale Workspace A @-suggest must not open menu in Workspace B');

  // --- AUD-1041 Part B: clearLocalRagChat aborts pending autocomplete & @-suggest and increments _smartReqSeq ---
  ctx.scheduleSmartAutocomplete('fix @foo');
  ctx.checkSmartComposerAtTrigger('fix @foo');
  await new Promise((r) => setTimeout(r, 250));
  const seqBeforeClear = ctx.getReqSeq();
  const gpuSigBeforeClear = lastGpuSignal;
  assert.ok(gpuSigBeforeClear && gpuSigBeforeClear.aborted === false, 'GPU signal active before clearLocalRagChat');

  ctx.clearLocalRagChat();
  assert.equal(gpuSigBeforeClear.aborted, true, 'clearLocalRagChat must abort in-flight GPU autocomplete');
  assert.ok(ctx.getReqSeq() > seqBeforeClear, 'clearLocalRagChat must bump _smartReqSeq');
  // Drain stale promises from before clearLocalRagChat
  while (pendingFast.length) {
    pendingFast.shift()({ ok: true, json: async () => ({ ok: true, chips: ['STALE'], continuation: ' stale' }) });
  }
  while (pendingGpu.length) {
    pendingGpu.shift()({ ok: true, json: async () => ({ ok: true, chips: ['STALE_GPU'], continuation: ' stale_gpu' }) });
  }
  while (pendingAt.length) {
    pendingAt.shift()({ ok: true, json: async () => ({ ok: true, items: [{ token: '@file:stale.mjs' }] }) });
  }
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(renderedChips, []);
  assert.equal(atMenuEl.style.display, 'none');

  // --- AUD-1040 Part A: partial word accept (Ctrl+Right) cancels in-flight GPU and prevents duplicate text ---
  inputEl.value = 'fix ';
  inputEl.selectionStart = 4;
  inputEl.selectionEnd = 4;
  ctx.scheduleSmartAutocomplete('fix ');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(pendingFast.length, 1);
  assert.equal(pendingGpu.length, 1);
  const partialGpuSignal = lastGpuSignal;

  // Fast RAM resolves first with multi-word ghost text
  pendingFast.shift()({
    ok: true,
    json: async () => ({ ok: true, continuation: 'the auth middleware' }),
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctx.getGhost(), 'the auth middleware');

  const seqBeforePartial = ctx.getReqSeq();
  // User accepts first word ("the") via Ctrl+ArrowRight
  ctx.acceptSmartComposerGhost(true);
  assert.equal(inputEl.value, 'fix the');
  assert.equal(ctx.getGhost(), ' auth middleware');
  assert.equal(partialGpuSignal.aborted, true, 'Partial ghost accept must abort in-flight GPU autocomplete');
  assert.ok(ctx.getReqSeq() > seqBeforePartial, 'Partial ghost accept must increment _smartReqSeq');

  // Even if stale GPU fetch resolves with old continuation for "fix ", it must NOT overwrite remaining ghost text
  pendingGpu.shift()({
    ok: true,
    json: async () => ({ ok: true, continuation: 'the router config', source: 'gpu', latencyMs: 10 }),
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    ctx.getGhost(),
    ' auth middleware',
    'Stale GPU response for pre-accept draft must not corrupt remaining ghost text into duplicated words'
  );

  // --- AUD-1040 Part B: full accept yielding >1200 chars still aborts in-flight GPU and bumps _smartReqSeq ---
  inputEl.value = 'a'.repeat(1195);
  inputEl.selectionStart = 1195;
  inputEl.selectionEnd = 1195;
  ctx.scheduleSmartAutocomplete(inputEl.value);
  await new Promise((r) => setTimeout(r, 250));
  const longGpuSignal = lastGpuSignal;
  pendingFast.shift()({
    ok: true,
    json: async () => ({ ok: true, continuation: 'bcdefghij' }),
  });
  await new Promise((r) => setTimeout(r, 15));
  const seqBeforeLong = ctx.getReqSeq();
  ctx.acceptSmartComposerGhost(false);
  assert.equal(inputEl.value.length, 1204);
  assert.equal(longGpuSignal.aborted, true, 'Full accept >1200 chars must still abort in-flight GPU request');
  assert.ok(ctx.getReqSeq() > seqBeforeLong, 'Full accept >1200 chars must still bump _smartReqSeq');
  pendingGpu.shift()({
    ok: true,
    json: async () => ({ ok: true, continuation: 'SHOULD_IGNORE', source: 'gpu' }),
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctx.getGhost(), '');
});

// =========================================================================
// AUD-1039: toggleComposerVoice manual stop finalizes transcript & guards stale/workspace
// =========================================================================
test('AUD-1039: toggleComposerVoice manual stop keeps transcript, stale session skips GPU call, and workspace switch drops result', async () => {
  const compSrc = readRepo('sidecars/panel/ui-src/js/06-smart-composer.js');
  const voiceBlock = extractBlock(
    compSrc,
    /let _composerVoiceSeq = 0;/,
    /\n\s*function initSmartComposerWidget/
  );

  const instances = [];
  class FakeRec {
    constructor() {
      this.stopped = false;
      instances.push(this);
    }
    start() {}
    stop() {
      this.stopped = true;
    }
  }

  const btn = {
    classes: new Set(),
    classList: {
      add(c) { btn.classes.add(c); },
      remove(c) { btn.classes.delete(c); },
    },
  };
  const inputEl = { value: '' };
  let wsEpoch = 1;
  let fetchCalls = 0;
  let pendingFetchResolve = null;
  const appliedChips = [];

  const ctx = vm.createContext({
    _composerVoiceRec: null,
    _smartReqSeq: 0,
    window: { SpeechRecognition: FakeRec },
    document: {
      getElementById: (id) => (id === 'btnVoiceComposer' ? btn : (id === 'smartComposerInput' ? inputEl : null)),
    },
    getPanelWorkspaceEpoch: () => wsEpoch,
    isRu: () => false,
    L: (_ru, en) => en,
    flashComposerStatus: () => {},
    applyComposerChip: (t) => appliedChips.push(t),
    panelFetch: (url, opts) => {
      fetchCalls += 1;
      const body = JSON.parse((opts && opts.body) || '{}');
      return new Promise((resolve) => {
        pendingFetchResolve = () => resolve({
          ok: true,
          json: async () => ({ ok: true, structuredPrompt: 'STRUCTURED: ' + body.rawTranscript }),
        });
      });
    },
  });
  vm.runInContext(voiceBlock + '\nthis.toggleComposerVoice = toggleComposerVoice;', ctx);

  // 1) Start recording, speak, click mic to stop -> onresult fires -> transcript structured & inserted
  ctx.toggleComposerVoice();
  const rec1 = instances[0];
  ctx.toggleComposerVoice(); // manual stop
  assert.equal(rec1.stopped, true);
  assert.equal(btn.classes.has('active'), false);

  const p1 = rec1.onresult({ results: [[{ transcript: 'fix login race' }]] });
  assert.equal(fetchCalls, 1, 'Manual stop must still send finalized transcript to /api/composer/voice-structure');
  pendingFetchResolve();
  await p1;
  assert.deepEqual(
    appliedChips,
    ['STRUCTURED: fix login race'],
    'Manual stop must insert the dictated transcript instead of silently discarding it'
  );

  // 2) Starting a new recording rec2 before a delayed rec1.onresult fires must skip GPU fetch completely
  ctx.toggleComposerVoice(); // start rec2
  const rec2 = instances[1];
  const callsBeforeStale = fetchCalls;
  await rec1.onresult({ results: [[{ transcript: 'stale from rec1' }]] });
  assert.equal(
    fetchCalls,
    callsBeforeStale,
    'Stale rec1.onresult after rec2 started must NOT waste a GPU /api/composer/voice-structure call'
  );
  assert.equal(appliedChips.length, 1);

  // 3) Workspace switch BEFORE onresult skips GPU fetch completely
  wsEpoch = 2;
  await rec2.onresult({ results: [[{ transcript: 'old workspace dictation' }]] });
  assert.equal(
    fetchCalls,
    callsBeforeStale,
    'Voice onresult after workspace switch must NOT call /api/composer/voice-structure'
  );
  assert.equal(appliedChips.length, 1);

  // 4) Workspace switch DURING in-flight /api/composer/voice-structure discards result
  ctx.toggleComposerVoice(); // stop rec2
  ctx.toggleComposerVoice(); // start rec3 at wsEpoch = 2
  const rec3 = instances[2];
  const p3 = rec3.onresult({ results: [[{ transcript: 'mid-flight ws switch' }]] });
  assert.equal(fetchCalls, callsBeforeStale + 1);
  wsEpoch = 3; // switch workspace while GPU request is in flight
  pendingFetchResolve();
  await p3;
  assert.equal(
    appliedChips.length,
    1,
    'Voice result resolving after workspace switch must NOT be applied to new workspace draft'
  );
});
