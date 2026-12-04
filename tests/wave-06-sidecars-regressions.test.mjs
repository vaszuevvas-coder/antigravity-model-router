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

// =========================================================================
// AUD-1029: runGuardAudit respects open Setup Doctor (no dual open drawers)
// =========================================================================
test('AUD-1029: runGuardAudit does not force #fullGuardDrawer open when Setup Doctor is active', async () => {
  const dockSrc = readRepo('sidecars/panel/ui-src/js/04b-guard-dock.js');
  const auditFn = extractBlock(
    dockSrc,
    /async function runGuardAudit\(/,
    /\n\s*async function refreshGuardPulseSilent\(/
  );

  let resolveFetch = null;
  let doctorBtnActive = false;
  let doctorBoxDisplay = 'none';
  let renderCalls = 0;

  const ctx = vm.createContext({
    GUARD_TABS: ['bugs', 'shield', 'instincts', 'risks', 'env'],
    _gdAuditBusy: false,
    _gdResetEpoch: 1,
    _gdPulseReqSeq: 0,
    _gdActiveTab: { lite: null, full: null },
    _lastGuardPulse: null,
    lastPayloadCache: {},
    currentState: {},
    document: {
      getElementById: (id) => {
        if (id === 'smartBannerDoctorBtn') {
          return { classList: { contains: (c) => c === 'is-active' && doctorBtnActive } };
        }
        if (id === 'setupDoctorBox') {
          return { style: { display: doctorBoxDisplay } };
        }
        return null;
      },
    },
    closeAllGuardMenus: () => {},
    syncGuardScanButtons: () => {},
    flashStatus: () => {},
    L: (_ru, en) => en,
    renderGuardDock: () => { renderCalls += 1; },
    panelFetch: () => new Promise((resolve) => {
      resolveFetch = () => resolve({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, guardPulse: { shield: { count: 2, severity: 'warn' } } }),
      });
    }),
  });
  vm.runInContext(auditFn + '\nthis.runGuardAudit = runGuardAudit;', ctx);

  // 1) User starts scoped 'shield' audit and switches to Setup Doctor while scan is running
  const p1 = ctx.runGuardAudit('shield');
  doctorBtnActive = true;
  doctorBoxDisplay = 'block';
  resolveFetch();
  await p1;

  assert.equal(ctx._gdActiveTab.full, null, 'Guard drawer must stay closed when Setup Doctor is open');
  assert.equal(renderCalls, 1, 'Guard rail badges must still refresh via renderGuardDock');

  // 2) When Setup Doctor is closed, scoped audit still opens the matching drawer tab
  doctorBtnActive = false;
  doctorBoxDisplay = 'none';
  const p2 = ctx.runGuardAudit('shield');
  resolveFetch();
  await p2;

  assert.equal(ctx._gdActiveTab.full, 'shield', 'Scoped audit should open its drawer tab when Setup Doctor is closed');
});

// =========================================================================
// AUD-1032 & AUD-1031: runHealthDoctorFixFromDock stale guard & failure priority
// =========================================================================
test('AUD-1032 & AUD-1031: runHealthDoctorFixFromDock suppresses stale toasts/banners and prioritizes failures in fix_all', async () => {
  const dockSrc = readRepo('sidecars/panel/ui-src/js/04b-guard-dock.js');
  const fixBlock = extractBlock(
    dockSrc,
    /function gdDescribeDoctorFixAction\(/,
    /\n\s*async function clearPitfallsFromDock\(/
  );

  // Part A (AUD-1032): Fallback path workspace switch suppresses stale flashStatus & refreshGuardPulseSilent
  {
    const toasts = [];
    let refreshCalls = 0;
    let resolveFetch = null;
    const ctx = vm.createContext({
      _gdDoctorFixBusyAction: '',
      _gdDoctorFixStatus: null,
      _gdDoctorFixClearTimer: null,
      _gdResetEpoch: 1,
      _gdActiveTab: { full: 'env' },
      L: (_ru, en) => en,
      flashStatus: (msg, opts) => toasts.push({ msg, opts }),
      renderGuardDrawer: () => {},
      refreshGuardPulseSilent: async () => { refreshCalls += 1; },
      clearTimeout,
      setTimeout,
      console: { error: () => {} },
      panelFetch: () => new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    });
    vm.runInContext(fixBlock + '\nthis.runHealthDoctorFixFromDock = runHealthDoctorFixFromDock;', ctx);

    const pFallbackOk = ctx.runHealthDoctorFixFromDock('fix_all');
    assert.equal(toasts.length, 1, 'Initial running toast emitted before workspace switch');
    ctx._gdResetEpoch = 2; // workspace switched
    resolveFetch({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, applied: 1, log: [{ ok: true, messageEn: 'Fixed ws A' }] }),
    });
    await pFallbackOk;
    assert.equal(toasts.length, 1, 'Must not emit stale completion flashStatus after workspace switch');
    assert.equal(refreshCalls, 0, 'Must not refresh guard pulse after workspace switch');
  }

  // Part B (AUD-1032): Catch path workspace switch suppresses stale error toast
  {
    const toasts = [];
    let rejectFetch = null;
    const ctx = vm.createContext({
      _gdDoctorFixBusyAction: '',
      _gdDoctorFixStatus: null,
      _gdDoctorFixClearTimer: null,
      _gdResetEpoch: 1,
      _gdActiveTab: { full: 'env' },
      L: (_ru, en) => en,
      flashStatus: (msg, opts) => toasts.push({ msg, opts }),
      renderGuardDrawer: () => {},
      refreshGuardPulseSilent: async () => {},
      clearTimeout,
      setTimeout,
      console: { error: () => {} },
      panelFetch: () => new Promise((_res, reject) => {
        rejectFetch = reject;
      }),
    });
    vm.runInContext(fixBlock + '\nthis.runHealthDoctorFixFromDock = runHealthDoctorFixFromDock;', ctx);

    const pErr = ctx.runHealthDoctorFixFromDock('warm_ram_cache');
    ctx._gdResetEpoch = 2; // workspace switched
    rejectFetch(new Error('old workspace boom'));
    await pErr;
    assert.equal(toasts.length, 1, 'Catch path must not flash stale error toast after workspace switch');
  }

  // Part C (AUD-1032): outcome.stale clears running status instead of showing red error banner
  {
    let refreshCalls = 0;
    const ctx = vm.createContext({
      _gdDoctorFixBusyAction: '',
      _gdDoctorFixStatus: null,
      _gdDoctorFixClearTimer: null,
      _gdResetEpoch: 1,
      _gdActiveTab: { full: 'env' },
      L: (_ru, en) => en,
      renderGuardDrawer: () => {},
      refreshGuardPulseSilent: async () => { refreshCalls += 1; },
      runHealthDoctorFix: async () => ({ ok: false, stale: true, applied: 0, log: [] }),
      clearTimeout,
      setTimeout,
      console: { error: () => {} },
    });
    vm.runInContext(fixBlock + '\nthis.runHealthDoctorFixFromDock = runHealthDoctorFixFromDock;', ctx);

    await ctx.runHealthDoctorFixFromDock('fix_all');
    assert.equal(ctx._gdDoctorFixStatus, null, 'outcome.stale must clear status instead of rendering red error banner');
    assert.equal(refreshCalls, 0, 'outcome.stale must skip refreshGuardPulseSilent');
  }

  // Part D (AUD-1031): 5th entry failing after 4 successes surfaces failure as headline + guards null entries
  {
    const timers = [];
    const ctx = vm.createContext({
      _gdDoctorFixBusyAction: '',
      _gdDoctorFixStatus: null,
      _gdDoctorFixClearTimer: null,
      _gdResetEpoch: 1,
      _gdActiveTab: { full: 'env' },
      L: (_ru, en) => en,
      renderGuardDrawer: () => {},
      refreshGuardPulseSilent: async () => {},
      runHealthDoctorFix: async () => ({
        ok: true,
        applied: 4,
        hasFailures: true,
        log: [
          null,
          { ok: true, action: 'clean_stale_locks', messageEn: 'Cleaned locks' },
          { ok: true, action: 'prune_orphan_worktrees', messageEn: 'Pruned worktrees' },
          { ok: true, action: 'start_ollama', messageEn: 'Started Ollama' },
          { ok: true, action: 'apply_vram_fallback', messageEn: 'Applied VRAM fallback' },
          { ok: false, action: 'warm_ram_cache', messageEn: 'RAM warmup failed (daemon-offline)' },
        ],
      }),
      clearTimeout,
      setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms }); return id; },
      console: { error: () => {} },
    });
    vm.runInContext(fixBlock + '\nthis.runHealthDoctorFixFromDock = runHealthDoctorFixFromDock;', ctx);

    await ctx.runHealthDoctorFixFromDock('fix_all');
    assert.equal(ctx._gdDoctorFixStatus.kind, 'warn');
    assert.ok(
      ctx._gdDoctorFixStatus.text.startsWith('✕ ') && ctx._gdDoctorFixStatus.text.includes('RAM warmup failed'),
      `Headline must surface the failed 5th action, got: ${ctx._gdDoctorFixStatus.text}`
    );
    assert.equal(ctx._gdDoctorFixStatus.details.length, 3);
    assert.ok(ctx._gdDoctorFixStatus.details.every((line) => line.startsWith('✓ ')));
  }
});

// =========================================================================
// AUD-1033: All 6 dock action wrappers check _gdResetEpoch before pulse refresh
// =========================================================================
test('AUD-1033: dock action wrappers skip refreshGuardPulseSilent(true) after workspace switch', async () => {
  const dockSrc = readRepo('sidecars/panel/ui-src/js/04b-guard-dock.js');
  const instBlock = extractBlock(
    dockSrc,
    /async function promoteInstinctFromDock\(/,
    /\n\s*function fixGuardItemInChat\(/
  );
  const actionsBlock = extractBlock(
    dockSrc,
    /async function clearPitfallsFromDock\(/,
    /\n\s*function jumpGuardFullSection\(/
  );

  let pulseCalls = 0;
  let bumpEpochInAction = true;
  const makeMutator = () => async () => {
    if (bumpEpochInAction) ctx._gdResetEpoch += 1;
  };

  const ctx = vm.createContext({
    _gdResetEpoch: 1,
    promoteInstinct: makeMutator(),
    deleteInstinct: makeMutator(),
    clearPitfalls: makeMutator(),
    resetWorkspaceFragility: makeMutator(),
    resetCircuitBreaker: makeMutator(),
    initGatesMd: makeMutator(),
    refreshGuardPulseSilent: async (force) => {
      if (force) pulseCalls += 1;
    },
  });
  vm.runInContext(
    instBlock +
      '\n' +
      actionsBlock +
      '\nthis.wrappers = { promoteInstinctFromDock, deleteInstinctFromDock, clearPitfallsFromDock, resetFragilityFromDock, resetCircuitFromDock, initGatesFromDock };',
    ctx
  );

  // 1) Workspace switch during every wrapper must suppress refreshGuardPulseSilent(true)
  bumpEpochInAction = true;
  await ctx.wrappers.promoteInstinctFromDock('inst-1');
  await ctx.wrappers.deleteInstinctFromDock('inst-1');
  await ctx.wrappers.clearPitfallsFromDock();
  await ctx.wrappers.resetFragilityFromDock();
  await ctx.wrappers.resetCircuitFromDock();
  await ctx.wrappers.initGatesFromDock();
  assert.equal(pulseCalls, 0, 'None of the 6 dock wrappers may force pulse refresh after workspace switch');

  // 2) Same workspace must still refresh pulse
  bumpEpochInAction = false;
  await ctx.wrappers.promoteInstinctFromDock('inst-1');
  await ctx.wrappers.deleteInstinctFromDock('inst-1');
  await ctx.wrappers.clearPitfallsFromDock();
  await ctx.wrappers.resetFragilityFromDock();
  await ctx.wrappers.resetCircuitFromDock();
  await ctx.wrappers.initGatesFromDock();
  assert.equal(pulseCalls, 6, 'All 6 dock wrappers must refresh pulse when workspace epoch is unchanged');
});

// =========================================================================
// AUD-1038: animateChatPctNode clamps t >= 0 when rAF timestamp precedes performance.now()
// =========================================================================
test('AUD-1038: animateChatPctNode never flashes negative or >100% values when rAF now < startTime', () => {
  const hudSrc = readRepo('sidecars/panel/ui-src/js/05-progress-hud.js');
  const animBlock = extractBlock(
    hudSrc,
    /function cancelChatPctAnim\(/,
    /\n\s*function normalizeSidecarUriToWsKey\(/
  );

  const rafQueue = [];
  let nextId = 1;
  const ctx = vm.createContext({
    Number,
    Math,
    String,
    _agDisplayedPctByChat: Object.create(null),
    _agPctAnimFrameByChat: Object.create(null),
    performance: { now: () => 1000 },
    requestAnimationFrame: (cb) => {
      const id = nextId++;
      rafQueue.push({ id, cb });
      return id;
    },
    cancelAnimationFrame: () => {},
  });
  vm.runInContext(animBlock + '\nthis.animateChatPctNode = animateChatPctNode;', ctx);

  // 0 -> 100 transition with VSync timestamp 15ms earlier than performance.now()
  const numUp = { textContent: '0' };
  ctx._agDisplayedPctByChat['c-up'] = 0;
  ctx.animateChatPctNode('c-up', numUp, 100);
  rafQueue.pop().cb(985);
  assert.equal(Number(numUp.textContent), 0, '0 -> 100 transition must clamp at 0%, never negative');
  rafQueue.length = 0;

  // 100 -> 0 transition with VSync timestamp 15ms earlier than performance.now()
  const numDown = { textContent: '100' };
  ctx._agDisplayedPctByChat['c-down'] = 100;
  ctx.animateChatPctNode('c-down', numDown, 0);
  rafQueue.pop().cb(985);
  assert.equal(Number(numDown.textContent), 100, '100 -> 0 transition must clamp at 100%, never >100%');

  // Completing animation reaches exact targetPct
  rafQueue.pop().cb(1500);
  assert.equal(Number(numDown.textContent), 0);
});

// =========================================================================
// AUD-1036: _agPinnedCompletedTask isolated per workspace & never re-pinned after dismissal
// =========================================================================
test('AUD-1036: foreign-workspace and already-archived completed chats never clobber or resurrect pinned task', () => {
  const hudSrc = readRepo('sidecars/panel/ui-src/js/05-progress-hud.js');
  const filterFn = extractBlock(
    hudSrc,
    /function agDoesTaskMatchWorkspaceFilter\(/,
    /\n\s*function agFormatRecentAgo\(/
  );
  const archiveBlock = extractBlock(
    hudSrc,
    /const _agClearedCompletedKeys = new Set\(\);/,
    /\n\s*function renderRecentCompletedUi\(/
  );
  const dismissFn = extractBlock(
    hudSrc,
    /function dismissLastCompletedTask\(/,
    /\n\s*function clearRecentCompletedTasks\(/
  );

  const ctx = vm.createContext({
    Set,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    Date,
    AG_RECENT_COMPLETED_MAX: 12,
    _agRecentCompletedTasks: [],
    _agPinnedCompletedTask: null,
    _agLastTrackedChatsByCid: Object.create(null),
    _agLastProgressPayload: { status: 'idle', activeChats: [] },
    _selectedWorkspaceMode: 'C:\\ws-a',
    normalizeWsClientKey: (s) => String(s || '').trim().replace(/\\/g, '/').toLowerCase(),
    renderTaskProgressAndHud: () => {},
    resetStaleProgressChats: () => {},
  });
  vm.runInContext(
    filterFn +
      '\n' +
      archiveBlock +
      '\n' +
      dismissFn +
      '\nthis.agArchiveCompletedChat = agArchiveCompletedChat;\nthis.dismissLastCompletedTask = dismissLastCompletedTask;\nthis.getPinnedByWs = () => _agPinnedCompletedByWs;',
    ctx
  );

  const chatA1 = {
    conversationId: 'chat-a1',
    workspaceRoot: 'C:\\ws-a',
    status: 'completed',
    percent: 100,
    completedAt: 1700000100000,
    topicLabel: 'Workspace A task',
  };
  const chatB1 = {
    conversationId: 'chat-b1',
    workspaceRoot: 'C:\\ws-b',
    status: 'completed',
    percent: 100,
    completedAt: 1700000200000,
    topicLabel: 'Workspace B task',
  };

  const wsAFilter = { pinnedWsKey: 'c:/ws-a', autoOpenWsKeys: new Set() };

  // 1) Chat A1 completes in active Workspace A -> pinned
  ctx.agArchiveCompletedChat(chatA1, wsAFilter);
  assert.equal(ctx._agPinnedCompletedTask && ctx._agPinnedCompletedTask.conversationId, 'chat-a1');

  // 2) Foreign Workspace B chat completes on next poll -> must NOT clobber Workspace A's pinned task
  ctx.agArchiveCompletedChat(chatB1, wsAFilter);
  assert.equal(
    ctx._agPinnedCompletedTask && ctx._agPinnedCompletedTask.conversationId,
    'chat-a1',
    'Foreign-workspace completed chat must not overwrite active workspace _agPinnedCompletedTask'
  );
  assert.equal(
    ctx.getPinnedByWs()['c:/ws-b'] && ctx.getPinnedByWs()['c:/ws-b'].conversationId,
    'chat-b1',
    'Foreign workspace completion should still be tracked in per-workspace map'
  );

  // 3) User dismisses A1; next poll still contains already-archived A1 -> must NOT re-pin A1
  ctx.dismissLastCompletedTask('chat-a1');
  assert.equal(ctx._agPinnedCompletedTask, null);
  assert.equal(ctx.getPinnedByWs()['c:/ws-a'], undefined);

  ctx.agArchiveCompletedChat(chatA1, wsAFilter);
  assert.equal(ctx._agPinnedCompletedTask, null, 'Already-archived chat must not re-pin after dismissal');
  assert.equal(ctx.getPinnedByWs()['c:/ws-a'], undefined, 'Dismissed per-workspace pin must not be resurrected');
});

// =========================================================================
// AUD-1037: dismissLastCompletedTask dismisses legacy single-chat fallback payload
// =========================================================================
test('AUD-1037: dismissLastCompletedTask clears legacy single-chat completed payload when activeChats is empty', () => {
  const hudSrc = readRepo('sidecars/panel/ui-src/js/05-progress-hud.js');
  const dismissFn = extractBlock(
    hudSrc,
    /function dismissLastCompletedTask\(/,
    /\n\s*function clearRecentCompletedTasks\(/
  );

  const renderedPayloads = [];
  const resetCids = [];
  const ctx = vm.createContext({
    Object,
    Array,
    String,
    Number,
    _agPinnedCompletedTask: null,
    _agLastTrackedChatsByCid: { 'legacy-1': { conversationId: 'legacy-1', status: 'completed' } },
    _agLastProgressPayload: {
      status: 'completed',
      totalSteps: 4,
      currentStep: 4,
      percent: 100,
      activeConversationId: 'legacy-1',
      activeChats: [],
    },
    renderTaskProgressAndHud: (p) => renderedPayloads.push(p),
    resetStaleProgressChats: (cid) => resetCids.push(cid),
  });
  vm.runInContext(dismissFn + '\nthis.dismissLastCompletedTask = dismissLastCompletedTask;', ctx);

  // Non-matching cid must not dismiss the legacy task
  ctx.dismissLastCompletedTask('unrelated-cid');
  assert.equal(ctx._agLastProgressPayload.status, 'completed');
  assert.equal(resetCids.length, 0);

  // Matching cid must reset legacy payload to idle and notify backend
  ctx.dismissLastCompletedTask('legacy-1');
  assert.equal(ctx._agLastProgressPayload.status, 'idle');
  assert.equal(ctx._agLastProgressPayload.totalSteps, 0);
  assert.deepEqual(resetCids, ['legacy-1']);
  assert.equal(renderedPayloads[renderedPayloads.length - 1].status, 'idle');

  // Also test missing activeChats + missing activeConversationId (defaults to 'default')
  ctx._agLastProgressPayload = {
    status: 'completed',
    totalSteps: 2,
    currentStep: 2,
    percent: 100,
  };
  ctx.dismissLastCompletedTask('default');
  assert.equal(ctx._agLastProgressPayload.status, 'idle');
  assert.deepEqual(resetCids, ['legacy-1', 'default']);
});

// =========================================================================
// AUD-1044, AUD-1042, AUD-1043: 06-smart-composer.js scroll, ghost dismiss, @-menu
// =========================================================================
test('AUD-1044, AUD-1042, AUD-1043: scroll avoids reflow, dismissSmartComposerGhost cancels pending GPU, and @-menu closes on caret move/blur', async () => {
  const compSrc = readRepo('sidecars/panel/ui-src/js/06-smart-composer.js');
  const scrollAndGhostBlock = extractBlock(
    compSrc,
    /function syncSmartComposerScrollOnly\(/,
    /\n\s*function handleSmartComposerInput\(/
  );
  const atBlock = extractBlock(
    compSrc,
    /let _composerAtTimer = null;/,
    /\n\s*function clearComposerScreenshot\(/
  );
  const initBlock = extractBlock(
    compSrc,
    /function initSmartComposerWidget\(/,
    /\n\s*document\.addEventListener\('input'/
  );

  const listeners = new Map();
  let heightWrites = 0;
  let scrollHeightReads = 0;
  let currentHeight = '148px';
  const inputEl = {
    value: 'check @ser',
    selectionStart: 10,
    selectionEnd: 10,
    scrollTop: 42,
    clientWidth: 320,
    get scrollHeight() {
      scrollHeightReads += 1;
      return 220;
    },
    style: {
      get height() { return currentHeight; },
      set height(v) { heightWrites += 1; currentHeight = v; },
    },
    focus() {},
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  const mirrorEl = { scrollTop: 0, style: {} };
  const menuEl = {
    style: { display: 'none' },
    innerHTML: '',
    addEventListener() {},
    querySelectorAll: () => [],
  };

  let sendCalls = 0;
  let gpuResolve = null;
  let gpuAborted = false;
  const FakeAbortController = class {
    constructor() { this.signal = { aborted: false }; }
    abort() { this.signal.aborted = true; gpuAborted = true; }
  };

  const ctx = vm.createContext({
    AbortController: FakeAbortController,
    Array,
    Boolean,
    JSON,
    Math,
    Number,
    RegExp,
    String,
    clearTimeout,
    setTimeout,
    _smartComposerBound: false,
    _smartReqSeq: 0,
    _smartFastTimer: null,
    _smartGpuTimer: null,
    _smartGpuAbortCtrl: null,
    _smartGhostText: '',
    _smartGhostSource: '',
    _smartLastDraft: '',
    _smartChipsLastList: [],
    _smartChipsLastSig: '',
    _localRagHistory: [],
    currentState: { gpuEnabled: true },
    document: {
      activeElement: inputEl,
      getElementById: (id) => {
        if (id === 'smartComposerInput') return inputEl;
        if (id === 'composerMirror') return mirrorEl;
        if (id === 'composerAtMenu') return menuEl;
        return null;
      },
    },
    L: (_ru, en) => en,
    escapeHtml: (s) => String(s || ''),
    pickText: (o, k1, k2, fb) => (o && (o[k2] || o[k1])) || fb || '',
    getUiLanguage: () => 'en',
    getPanelWorkspaceEpoch: () => 1,
    updateComposerEngineBadge: () => {},
    sendSmartComposer: () => { sendCalls += 1; },
    askLocalRagChat: () => {},
    acceptSmartComposerGhost: () => {},
    panelFetch: (url, opts) => {
      const body = JSON.parse((opts && opts.body) || '{}');
      if (url === '/api/autocomplete' && body.stage === 'gpu') {
        return new Promise((resolve) => {
          gpuResolve = () => resolve({
            ok: true,
            json: async () => ({ ok: true, continuation: ' resurrected ghost', source: 'gpu', latencyMs: 12 }),
          });
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, continuation: '' }) });
    },
  });

  vm.runInContext(
    scrollAndGhostBlock +
      '\n' +
      atBlock +
      '\n' +
      initBlock +
      '\nthis.initSmartComposerWidget = initSmartComposerWidget;' +
      '\nthis.dismissSmartComposerGhost = dismissSmartComposerGhost;' +
      '\nthis.scheduleSmartAutocomplete = scheduleSmartAutocomplete;' +
      '\nthis.renderComposerAtMenu = renderComposerAtMenu;' +
      '\nthis.isComposerAtMenuOpen = isComposerAtMenuOpen;',
    ctx
  );

  ctx.initSmartComposerWidget();

  // 1) AUD-1044: scroll event syncs mirror scrollTop WITHOUT mutating style.height or reading scrollHeight
  heightWrites = 0;
  scrollHeightReads = 0;
  inputEl.scrollTop = 77;
  for (const fn of listeners.get('scroll') || []) fn();
  assert.equal(mirrorEl.scrollTop, 77, 'Scroll listener must sync mirrorEl.scrollTop');
  assert.equal(heightWrites, 0, 'Scroll listener must NOT mutate inputEl.style.height');
  assert.equal(scrollHeightReads, 0, 'Scroll listener must NOT force reflow via scrollHeight');

  // 2) AUD-1042: dismissSmartComposerGhost cancels pending GPU timer/fetch and blocks ghost resurrection
  ctx.scheduleSmartAutocomplete('fix auth race in server', { afterAccept: true });
  ctx._smartGhostText = ' fast ram ghost';
  ctx._smartGhostSource = 'ram';
  // Wait for GPU timer (85ms when afterAccept=true) to fire so GPU fetch is in-flight
  await new Promise((r) => setTimeout(r, 110));
  assert.ok(typeof gpuResolve === 'function', 'GPU autocomplete request should be in-flight');
  const seqBeforeDismiss = ctx._smartReqSeq;
  ctx.dismissSmartComposerGhost();
  assert.equal(ctx._smartGhostText, '');
  assert.equal(ctx._smartReqSeq, seqBeforeDismiss + 1, 'dismissSmartComposerGhost must bump _smartReqSeq');
  assert.equal(gpuAborted, true, 'dismissSmartComposerGhost must abort in-flight GPU fetch');
  gpuResolve();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctx._smartGhostText, '', 'Resolved stale GPU autocomplete must NOT resurrect dismissed ghost text');

  // 3) AUD-1043: #composerAtMenu closes on Home keyup / click away / blur and does not hijack Enter send
  inputEl.value = 'check @ser';
  inputEl.selectionStart = 10;
  inputEl.selectionEnd = 10;
  ctx.renderComposerAtMenu([{ token: '@file:server.mjs', labelEn: 'server.mjs' }]);
  assert.equal(ctx.isComposerAtMenuOpen(), true);

  // Move caret to 0 via Home -> keyup closes menu
  inputEl.selectionStart = 0;
  inputEl.selectionEnd = 0;
  for (const fn of listeners.get('keyup') || []) fn({ key: 'Home' });
  assert.equal(ctx.isComposerAtMenuOpen(), false, 'Moving caret away via Home keyup must close #composerAtMenu');

  // Pressing Enter now sends the prompt instead of being swallowed
  let prevented = false;
  for (const fn of listeners.get('keydown') || []) {
    fn({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, isComposing: false, preventDefault: () => { prevented = true; } });
  }
  assert.equal(prevented, true);
  assert.equal(sendCalls, 1, 'Enter after moving caret away from @token must invoke sendSmartComposer');

  // Reopen menu -> click away from @token closes menu
  ctx.renderComposerAtMenu([{ token: '@file:server.mjs', labelEn: 'server.mjs' }]);
  inputEl.selectionStart = 2;
  inputEl.selectionEnd = 2;
  for (const fn of listeners.get('click') || []) fn();
  assert.equal(ctx.isComposerAtMenuOpen(), false, 'Clicking away from @token must close #composerAtMenu');

  // Reopen menu -> blur closes menu
  inputEl.selectionStart = 10;
  inputEl.selectionEnd = 10;
  ctx.renderComposerAtMenu([{ token: '@file:server.mjs', labelEn: 'server.mjs' }]);
  for (const fn of listeners.get('blur') || []) fn();
  assert.equal(ctx.isComposerAtMenuOpen(), false, 'Blurring textarea must close #composerAtMenu');

  // Keeping caret on @ser and pressing Enter selects the @file token as expected
  ctx.renderComposerAtMenu([{ token: '@file:server.mjs', labelEn: 'server.mjs' }]);
  for (const fn of listeners.get('keydown') || []) {
    fn({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, isComposing: false, preventDefault: () => {} });
  }
  assert.equal(inputEl.value, 'check @file:server.mjs ', 'Enter while caret is on @ser must still select item');
  assert.equal(sendCalls, 1, 'Selecting @-item must not trigger sendSmartComposer');
});
