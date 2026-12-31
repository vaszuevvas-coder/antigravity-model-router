/**
 * @file post-tool.mjs
 * @description PostToolUse lifecycle hook handler extracted from core/hook-runner.mjs.
 * Handles ask_question decision pinning/pause fallback, run_command verification/triage/distillation,
 * and edit_file/write_file cascade verification, diff gates, Blast Radius, contracts, micro-tests,
 * telemetry, handoff, PostInvocation guard, and semantic mutation checks.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { safeReadJsonSync, updateJsonAtomicSync } from '../safe-json.mjs';
import { pruneObjectMapByTimestamp } from '../cache-dir.mjs';
import { isGpuModelDisabled } from '../gpu/gpu-shared-state.mjs';
import { commitVerifiedEditTrace, isEphemeralWorkspace } from '../trace-feedback.mjs';
import {
  MAX_TURN_ENTRIES,
  MODEL_SWITCH_PAUSE_REPLY_RE,
  POST_TOOL_SOFT_DEADLINE_MS,
  TURN_ENTRY_TTL_MS,
  applyHookProfileOverrides,
  enqueuePostCommandHint,
  ensureHookDeps,
  extractFilePath,
  extractToolArgs,
  extractWorkspacePath,
  getCacheDir,
  getPreEditSnapshotFile,
  hookDeps,
  loadDepsByNames,
  queryRamDaemon,
  resolveTaskProgressWorkspace,
  resolveToolFilePath,
  resolveUserLanguage,
} from './hook-context.mjs';
import {
  TEST_OUTPUT_FAIL_RE,
  TEST_RUNNER_CMD_RE,
  filterPassingTestOutputLines,
  normalizeTrackedPath,
  recordTurnCriticalCheck,
  resolvePostInvocationTurnKey,
  resolveTestPitfallsFromCommand,
} from './hook-pure-helpers.mjs';

/**
 * Extracts known symbol names from a warm RepoMap cache object for diff reuse metrics.
 * @param {object|null} cachedMap
 * @returns {string[]}
 */
function collectKnownSymbolsFromRepoMap(cachedMap) {
  const knownSyms = [];
  if (Array.isArray(cachedMap?.filesIndex)) {
    for (const fInfo of cachedMap.filesIndex) {
      if (Array.isArray(fInfo?.exportedSymbols)) {
        for (const s of fInfo.exportedSymbols) {
          if (s) knownSyms.push(String(s));
        }
      }
      if (Array.isArray(fInfo?.symbolsWithRanges)) {
        for (const sr of fInfo.symbolsWithRanges) {
          if (sr?.name) knownSyms.push(sr.name);
        }
      }
    }
  } else if (cachedMap?.files && typeof cachedMap.files === 'object') {
    for (const fInfo of Object.values(cachedMap.files)) {
      if (Array.isArray(fInfo?.symbols)) {
        for (const s of fInfo.symbols) {
          if (s?.name) knownSyms.push(s.name);
          else if (typeof s === 'string') knownSyms.push(s);
        }
      }
    }
  }
  return knownSyms;
}

/**
 * Infers a coarse routing domain from a modified file path for Bayesian outcome telemetry.
 * @param {string} targetPostPath
 * @returns {string}
 */
function inferFileDomain(targetPostPath) {
  const fpLower = targetPostPath.toLowerCase();
  if (/(?:security|auth|guard|secret|token|crypt|firewall)/i.test(fpLower)) {
    return 'security';
  }
  if (/\.(?:css|scss|less|html|vue|svelte|jsx|tsx)$|(?:view|ui|component|style|theme|modal|panel|particle|anim)/i.test(fpLower)) {
    return 'ui_browser';
  }
  if (/\.(?:md|txt|rst)$/i.test(fpLower)) {
    return 'docs';
  }
  if (/\.(?:sql|prisma)$|(?:schema|migration|controller|route|db|database)/i.test(fpLower)) {
    return 'backend_db';
  }
  if (/(?:dockerfile|\.ya?ml|\.sh|\.ps1|compose)/i.test(fpLower)) {
    return 'devops';
  }
  return 'algo_refactor';
}

/**
 * Handles PostToolUse for ask_question: IDE cancellation fallback, Variant 1B model-switch pause,
 * and automatic decision pinning into Session Handoff.
 * @param {object} ctx
 * @returns {object}
 */
function processAskQuestionPostHook(ctx) {
  const { payload, state, args, wsPath, postConvoKey } = ctx;

  if (payload.error) {
    const errText = String(payload.error || '');
    if (/(?:user\s+cancelled\s+ask_question|cancel|abort)/i.test(errText)) {
      const isEnHook = resolveUserLanguage(state) === 'en';
      try {
        const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
        updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (tState) => {
          const turns = tState?.turns && typeof tState.turns === 'object' ? tState.turns : {};
          const prev = Object.hasOwn(turns, postConvoKey) ? turns[postConvoKey] : { hash: '', ts: Date.now() };
          turns[postConvoKey] = {
            ...prev,
            askQuestionCalled: true,
            askQuestionCancelledFallback: true,
            preTaskGateRequired: false,
          };
          return { turns };
        });
      } catch {}
      return {
        systemMessage: isEnHook
          ? '⚠️ [ask_question Fallback] The IDE cancelled the popup (`user cancelled ask_question`). Do NOT claim edits were cancelled unless the user explicitly cancelled them; print the 3 numbered options directly in chat, ask the user to reply with `1`, `2`, or `3`, and end the turn.'
          : '⚠️ [ask_question Fallback] IDE сбросила всплывающее окно (`user cancelled ask_question`). НЕ пиши «Запуск правок отменён» — выведи 3 пронумерованных варианта прямо в чат, попроси пользователя ответить цифрой `1`, `2` или `3` и заверши ход.',
      };
    }
    return {};
  }

  const tr = payload.toolResponse && typeof payload.toolResponse === 'object' ? payload.toolResponse : null;
  const rawOutput = String(
    payload.output ||
    payload.result ||
    payload.response ||
    (typeof payload.toolResponse === 'string'
      ? payload.toolResponse
      : (tr?.output || tr?.result || tr?.response || tr?.text || tr?.content || ''))
  );
  const isModelSwitchPauseReply = MODEL_SWITCH_PAUSE_REPLY_RE.test(rawOutput);
  if (isModelSwitchPauseReply) {
    try {
      const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
      updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (tState) => {
        const turns = tState?.turns && typeof tState.turns === 'object' ? tState.turns : {};
        const prev = Object.hasOwn(turns, postConvoKey) ? turns[postConvoKey] : { hash: '', ts: Date.now() };
        turns[postConvoKey] = {
          ...prev,
          modelSwitchPending: true,
          askQuestionCalled: false,
          preTaskGateRequired: true,
        };
        return { turns };
      });
    } catch (err) {
      console.error('[hook] modelSwitchPending update failed in PostToolUse:', err);
    }
  }
  if (hookDeps.sessionHandoff?.recordUserDecision) {
    try {
      let parsedQuestions = args.questions;
      if (typeof parsedQuestions === 'string') {
        try { parsedQuestions = JSON.parse(parsedQuestions); } catch { parsedQuestions = []; }
      }
      const questions = Array.isArray(parsedQuestions) ? parsedQuestions : [];
      const answerLines = rawOutput
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^A\d+\s*:/i.test(l));

      for (let i = 0; i < questions.length; i++) {
        const qText = String(questions[i]?.question || '').trim();
        const ansLine = answerLines[i] ? answerLines[i].replace(/^A\d+\s*:\s*/i, '').trim() : '';
        const fallbackAns = !ansLine && answerLines.length === 1 ? answerLines[0].replace(/^A\d+\s*:\s*/i, '').trim() : '';
        const finalAns = ansLine || fallbackAns;
        if (qText && finalAns) {
          hookDeps.sessionHandoff.recordUserDecision({
            workspaceRoot: wsPath,
            conversationId: payload.conversationId || '',
            question: qText.slice(0, 120),
            answer: finalAns.slice(0, 140),
            category: /дизайн|стил|визуал|палитр|анимац|design|style|visual|palette|animat/i.test(qText) ? 'ui_style' : 'autopilot_plan',
          });
        }
      }
    } catch (err) {
      console.error('[hook] recordUserDecision failed in PostToolUse:', err);
    }
  }
  return {};
}

/**
 * Handles PostToolUse for run_command: circuit breaker, wiretap, quota cooldown, pitfall clearing,
 * task progress, completion gates, stall/friction detection, RAM output memoization, failure triage,
 * CPU Drain3/Crusher, GPU Auto-Distill, and ObsMasking fallback.
 * @param {object} ctx
 * @returns {Promise<object>}
 */
async function processCommandPostHook(ctx) {
  const { payload, state, args, wsPath, postConvoKey, isEphemeralPostWs, remainingBudgetMs } = ctx;

  const errStr = payload.error ? String(payload.error) : '';
  const tr = payload.toolResponse && typeof payload.toolResponse === 'object' ? payload.toolResponse : null;
  const rawParts = [];
  const seenParts = new Set();
  for (const part of [
    errStr,
    payload.stdout,
    payload.stderr,
    payload.output,
    payload.result,
    payload.response,
    tr?.stdout,
    tr?.stderr,
    tr?.output,
    tr?.result,
    typeof payload.toolResponse === 'string' ? payload.toolResponse : '',
  ]) {
    const s = part === undefined || part === null ? '' : String(part).trim();
    if (s && !seenParts.has(s)) {
      seenParts.add(s);
      rawParts.push(s);
    }
  }
  const rawCmdOutput = rawParts.join('\n');
  const safeCmdOutput = hookDeps.securityGuard?.redactSecretsInText
    ? hookDeps.securityGuard.redactSecretsInText(rawCmdOutput)
    : rawCmdOutput;
  const safeErrStr = hookDeps.securityGuard?.redactSecretsInText
    ? hookDeps.securityGuard.redactSecretsInText(errStr)
    : errStr;

  if (payload.error) {
    if (state.circuitBreaker !== false && hookDeps.circuitBreaker?.recordErrorFingerprint) {
      try {
        hookDeps.circuitBreaker.recordErrorFingerprint({
          source: 'run_command',
          errorText: safeErrStr,
          workspaceRoot: wsPath,
          conversationId: postConvoKey,
        });
      } catch (err) {
        console.error('[hook] recordErrorFingerprint failed in PostToolUse:', err);
      }
    }
    try {
      hookDeps.executionTracker?.recordTaskStep?.({
        workspaceRoot: wsPath,
        conversationId: postConvoKey,
        verifyOk: false,
        errorText: safeErrStr,
      });
    } catch {}
    if (state.runtimeWiretapEnabled !== false) {
      try {
        const [wiretapMod] = await loadDepsByNames(['runtimeWiretap']);
        wiretapMod?.ingestRuntimeFault?.({
          workspaceRoot: wsPath,
          source: 'hook_run_command',
          command: String(args.CommandLine || args.command || args.cmd || ''),
          rawError: safeCmdOutput || safeErrStr,
          exitCode: Number.isFinite(Number(payload.exitCode)) ? Number(payload.exitCode) : 1,
          state,
        });
      } catch {}
    }
    if (state.quotaPacerEnabled !== false && /\b429\b|RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|rate[\s_-]*limit/i.test(`${safeCmdOutput}\n${safeErrStr}`)) {
      try {
        await loadDepsByNames(['quotaPacer']);
        hookDeps.quotaPacerMod?.recordComboProviderCooldown?.({
          modelOrTier: payload.modelName || 'helium',
          reason: 'quota_429',
        });
      } catch {}
    }
  } else {
    const cmdLine = String(args.CommandLine || args.command || args.cmd || '');
    if (TEST_RUNNER_CMD_RE.test(cmdLine)) {
      const filteredCmdTestOut = filterPassingTestOutputLines(safeCmdOutput);
      const hasTestOutputFailures = Boolean(filteredCmdTestOut && TEST_OUTPUT_FAIL_RE.test(filteredCmdTestOut));
      if (!hasTestOutputFailures) {
        try {
          const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
          updateJsonAtomicSync(turnFile, () => ({ turns: {} }), (tState) => {
            const rawTurns = tState?.turns && typeof tState.turns === 'object' ? { ...tState.turns } : {};
            const prev = Object.hasOwn(rawTurns, postConvoKey) ? rawTurns[postConvoKey] : { hash: '', ts: Date.now() };
            rawTurns[postConvoKey] = {
              ...prev,
              pendingPhaseTransition: 'verify_passed',
              ts: Date.now(),
            };
            const turns = pruneObjectMapByTimestamp(rawTurns, {
              maxEntries: MAX_TURN_ENTRIES,
              maxAgeMs: TURN_ENTRY_TTL_MS,
              getTs: (v) => Number(v?.ts || 0),
            });
            return { turns };
          }, { spaces: 0 });
        } catch {}
      }
      if (state.pitfallLedger !== false) {
        try {
          await loadDepsByNames(['pitfallLedger']);
          const resolvedRes = resolveTestPitfallsFromCommand({
            commandLine: cmdLine,
            output: safeCmdOutput,
            workspaceRoot: wsPath,
            pitfallLedgerMod: hookDeps.pitfallLedger,
          });
          if (!hasTestOutputFailures && resolvedRes?.resolved > 0 && state.sqliteKnowledgeEnabled !== false && !isEphemeralPostWs) {
            try {
              await loadDepsByNames(['knowledgeHub', 'sessionHandoff']);
              const handoff = hookDeps.sessionHandoff?.getSessionHandoff?.(wsPath, { createDir: false });
              const touched = Array.isArray(handoff?.touchedFiles)
                ? handoff.touchedFiles.slice(0, 6).map((tf) => (typeof tf === 'string' ? tf : tf?.file || tf?.path)).filter(Boolean)
                : resolvedRes.targets;
              hookDeps.knowledgeHubMod?.knowledgeHub?.recordVictoryRecipe?.({
                workspaceRoot: wsPath,
                errorExcerpt: resolvedRes.targets.join(', '),
                touchedFiles: touched,
                fixSummary: `Passing verification (${cmdLine.slice(0, 72)}) cleared ${resolvedRes.resolved} pitfall(s)`,
              });
            } catch {}
          }
        } catch {}
      }
    }
  }

  if (hookDeps.taskProgress?.recordTaskProgressOnPostTool) {
    try {
      hookDeps.taskProgress.recordTaskProgressOnPostTool({
        conversationId: String(payload.conversationId || 'default'),
        workspaceRoot: resolveTaskProgressWorkspace(payload),
        transcriptPath: payload.transcriptPath || '',
        toolName: 'run_command',
        commandLine: args.CommandLine || args.command || args.cmd || '',
        toolSummary: String(args.toolSummary || '').trim(),
        hasError: Boolean(payload.error),
        verifyOk: !payload.error,
      });
    } catch {}
  }

  if (state.completionGates !== false && hookDeps.completionGates?.isVerificationTestCommand) {
    try {
      const cmdLineForGate = String(args.CommandLine || args.command || args.cmd || '');
      if (hookDeps.completionGates.isVerificationTestCommand(cmdLineForGate)) {
        hookDeps.completionGates.recordSessionTestExecution?.({
          conversationId: postConvoKey,
          workspaceRoot: wsPath,
          commandLine: cmdLineForGate,
          output: safeCmdOutput,
          exitCode: payload.error ? 1 : 0,
        });
      }
    } catch {}
  }

  if (state.circuitBreaker !== false && hookDeps.circuitBreaker?.recordAndCheckStalledToolRound) {
    try {
      const stallRes = hookDeps.circuitBreaker.recordAndCheckStalledToolRound({
        conversationId: postConvoKey,
        toolName: 'run_command',
        args: { CommandLine: String(args.CommandLine || args.command || args.cmd || '') },
        resultText: safeCmdOutput || safeErrStr,
        isError: Boolean(payload.error),
        lang: resolveUserLanguage(state),
      });
      if (stallRes?.stalled && stallRes.formattedAlert) {
        enqueuePostCommandHint(postConvoKey, stallRes.formattedAlert);
      }
    } catch {}
  }

  if (
    state.skillCrystallizer !== false &&
    state.sqliteKnowledgeEnabled !== false &&
    !isEphemeralPostWs &&
    hookDeps.frictionObserver?.detectCliFailRecoveryFriction &&
    wsPath
  ) {
    try {
      const cliCmdStr = String(args.CommandLine || args.command || args.cmd || '');
      const cliRec = hookDeps.frictionObserver.detectCliFailRecoveryFriction({
        conversationId: postConvoKey,
        commandLine: cliCmdStr,
        exitCode: payload.error ? 1 : 0,
        errorOutput: payload.error ? `${safeErrStr}\n${safeCmdOutput.slice(0, 600)}` : '',
      });
      if (cliRec?.detected && cliRec.candidatePattern && hookDeps.frictionObserver.recordFrictionObservation) {
        const obs = hookDeps.frictionObserver.recordFrictionObservation({
          workspaceRoot: wsPath,
          signalType: 'cli_correction',
          pattern: cliRec.candidatePattern,
          hub: hookDeps.knowledgeHubMod?.knowledgeHub,
          lang: resolveUserLanguage(state),
        });
        if (obs?.readyForPromotion && obs.promotionHint) {
          enqueuePostCommandHint(postConvoKey, obs.promotionHint);
        }
      }
    } catch {}
  }

  if (state.ramCacheEnabled !== false && state.ramSotaEngines !== false && !payload.error && safeCmdOutput.length >= 600) {
    try {
      const cmdStr = String(args.CommandLine || args.command || args.cmd || '');
      const cmdSha1 = createHash('sha1').update(`${cmdStr}|${safeCmdOutput}`).digest('hex');
      const stepIdx = (payload.stepIdx !== undefined && payload.stepIdx !== null && Number.isFinite(Number(payload.stepIdx)))
        ? Number(payload.stepIdx)
        : -1;
      const targetKey = cmdStr.slice(0, 120);
      const memoRes = await queryRamDaemon('/hook/memo-check', {
        convoId: postConvoKey,
        toolName: 'run_command',
        targetKey,
        currentSha1: cmdSha1,
        stepIdx,
      }, 35);
      if (memoRes?.hit && memoRes.memoNotice) {
        return { modifiedOutput: memoRes.memoNotice };
      }
      if (memoRes !== null) {
        await queryRamDaemon('/hook/memo-record', {
          convoId: postConvoKey,
          toolName: 'run_command',
          targetKey,
          contentSha1: cmdSha1,
          charLen: safeCmdOutput.length,
          stepIdx,
        }, 35);
      }
    } catch {}
  }

  const rawExitCode = payload.exitCode ?? tr?.exitCode;
  const parsedExitCode = (
    rawExitCode !== undefined &&
    rawExitCode !== null &&
    rawExitCode !== '' &&
    Number.isFinite(Number(rawExitCode))
  )
    ? Number(rawExitCode)
    : null;
  const exitCodeMatch = /\bCommand exited with code ([1-9]\d*)\b/i.exec(safeCmdOutput.slice(0, 600));
  const effectiveExitCode = parsedExitCode !== null && parsedExitCode !== 0
    ? parsedExitCode
    : (exitCodeMatch ? Number(exitCodeMatch[1]) : (payload.error ? 1 : 0));
  const isFailedCmd = Boolean(payload.error) || effectiveExitCode !== 0;

  if (isFailedCmd && hookDeps.obsMasker?.formatFailureTriagePacket) {
    try {
      const cmdStr = String(args.CommandLine || args.command || args.cmd || '');
      const rawFaultText = safeCmdOutput || safeErrStr;
      if (rawFaultText) {
        const enableCcr = state.sqliteKnowledgeEnabled !== false && !isEphemeralPostWs;
        const maskedRes = hookDeps.obsMasker.maskTerminalOutput
          ? hookDeps.obsMasker.maskTerminalOutput(rawFaultText, effectiveExitCode || 1, {
              enabled: state.obsMasking !== false,
              commandLine: cmdStr,
              enableCcr,
              workspaceRoot: wsPath,
            })
          : null;
        const maskedFault = maskedRes?.masked || rawFaultText.slice(0, 1200);
        let ccrHash = maskedRes?.ccrHash || '';

        const frames = typeof hookDeps.obsMasker.extractStackTraceFrames === 'function'
          ? hookDeps.obsMasker.extractStackTraceFrames(rawFaultText, { workspaceRoot: wsPath, maxFrames: 3 })
          : [];
        let slices = [];
        if (frames.length > 0 && wsPath) {
          let daemonSlicesRes = null;
          if (state.ramCacheEnabled !== false) {
            daemonSlicesRes = await queryRamDaemon('/hook/failure-slices', {
              wsPath,
              frames,
              radius: 8,
              maxTotalChars: 1600,
            }, 80);
          }
          if (daemonSlicesRes?.warm && Array.isArray(daemonSlicesRes.slices) && daemonSlicesRes.slices.length > 0) {
            slices = daemonSlicesRes.slices;
          } else if (typeof hookDeps.obsMasker.sliceFailureFramesFromDiskFallback === 'function') {
            slices = hookDeps.obsMasker.sliceFailureFramesFromDiskFallback(frames, {
              workspaceRoot: wsPath,
              radius: 8,
              maxTotalChars: 1600,
            });
          }
        }

        let gpuSummary = '';
        if (
          rawFaultText.length > 4096 &&
          Boolean(state.gpuEnabled) &&
          !isGpuModelDisabled(state.gpuChatModel) &&
          state.gpuAutoDistillLogs !== false &&
          remainingBudgetMs() >= 3200
        ) {
          try {
            if (!ccrHash && enableCcr) {
              const [hubMod] = await loadDepsByNames(['knowledgeHub']);
              const ccrRes = hubMod?.knowledgeHub?.storeCcrBlob?.({
                text: rawFaultText,
                workspaceRoot: wsPath,
                source: 'failure_triage',
                commandHint: cmdStr,
                compressedChars: 900,
              });
              if (ccrRes?.ok && ccrRes.hash) ccrHash = ccrRes.hash;
            }
            const gpuBudgetMs = Math.min(2000, Math.max(800, remainingBudgetMs() - 1200));
            const distillReq = {
              text: rawFaultText,
              workspaceRoot: wsPath,
              mode: 'error_log',
              query: cmdStr.slice(0, 160),
              maxOutputTokens: 160,
              minFreeVramMb: 5500,
              strictTimeout: true,
              timeoutMs: gpuBudgetMs,
            };
            let distillRes = await queryRamDaemon('/gpu/distill', distillReq, gpuBudgetMs);
            const localGpuMod = hookDeps.localGpuMod;
            if (!distillRes?.ok && localGpuMod?.distillText && remainingBudgetMs() >= 2600) {
              const fbMs = Math.min(2000, Math.max(800, remainingBudgetMs() - 1000));
              distillRes = await localGpuMod.distillText({ ...distillReq, timeoutMs: fbMs });
            }
            if (distillRes?.ok && distillRes.summary) {
              gpuSummary = String(distillRes.summary).trim();
            }
          } catch {}
        }

        const shouldEmitPacket = slices.length > 0
          || Boolean(gpuSummary)
          || (state.obsMasking !== false && rawFaultText.length > 600 && maskedFault.length < rawFaultText.length);
        if (shouldEmitPacket) {
          if (maskedRes?.cpuCompressed && maskedRes.savedChars > 0) {
            try {
              const poolMod = await loadDepsByNames(['cpuWorkerPool']).then((r) => r[0]);
              const cpuSavingKind = maskedRes.compressionKind === 'json' || maskedRes.wasCrushed ? 'json' : 'drain';
              poolMod?.recordCpuCompressionSaving?.({
                kind: cpuSavingKind,
                savedChars: maskedRes.savedChars,
              });
            } catch {}
          }
          const packet = hookDeps.obsMasker.formatFailureTriagePacket({
            commandLine: cmdStr,
            exitCode: effectiveExitCode || 1,
            maskedFault,
            ccrHash,
            slices,
            gpuSummary,
            maxTotalChars: 2600,
          });
          enqueuePostCommandHint(postConvoKey, packet);
        }
        return {};
      }
    } catch {}
  }

  if (state.obsMasking !== false && safeCmdOutput.length > 700 && hookDeps.obsMasker?.maskTerminalOutput) {
    try {
      const enableCcr = state.sqliteKnowledgeEnabled !== false && !isEphemeralPostWs;
      const masked = hookDeps.obsMasker.maskTerminalOutput(safeCmdOutput, payload.error ? 1 : 0, {
        enabled: true,
        commandLine: String(args.CommandLine || args.command || args.cmd || ''),
        enableCcr,
        workspaceRoot: wsPath,
      });
      if (
        masked?.cpuCompressed &&
        masked.maskedChars <= 1150 &&
        masked.savedChars >= safeCmdOutput.length * 0.45
      ) {
        const savedTok = Math.max(0, Math.round(masked.savedChars / 3.8));
        try {
          const poolMod = await loadDepsByNames(['cpuWorkerPool']).then((r) => r[0]);
          const cpuSavingKind = masked.compressionKind === 'json' || masked.wasCrushed ? 'json' : 'drain';
          poolMod?.recordCpuCompressionSaving?.({
            kind: cpuSavingKind,
            savedChars: masked.savedChars,
          });
        } catch {}
        enqueuePostCommandHint(
          postConvoKey,
          `⚡ [CPU Drain3/Crusher ${masked.originalLines}L -> ${masked.maskedChars} chars, ~-${savedTok} tok]\n${masked.masked}`
        );
        return {};
      }
    } catch {}
  }

  if (
    (safeCmdOutput.length > 1800 || (Boolean(payload.error) && safeCmdOutput.length > 1100)) &&
    Boolean(state.gpuEnabled) &&
    !isGpuModelDisabled(state.gpuChatModel) &&
    state.gpuAutoDistillLogs !== false
  ) {
    try {
      const remBeforeDaemon = remainingBudgetMs();
      if (remBeforeDaemon >= 2000) {
        let distillCcrHash = '';
        if (state.sqliteKnowledgeEnabled !== false && !isEphemeralPostWs) {
          try {
            const [hubMod] = await loadDepsByNames(['knowledgeHub']);
            const ccrRes = hubMod?.knowledgeHub?.storeCcrBlob?.({
              text: safeCmdOutput,
              workspaceRoot: wsPath,
              source: 'gpu_distill',
              commandHint: String(args.CommandLine || args.command || ''),
              compressedChars: 900,
            });
            if (ccrRes?.ok && ccrRes.hash) distillCcrHash = ccrRes.hash;
          } catch {}
        }
        const daemonTimeoutMs = Math.min(7500, Math.max(1500, remainingBudgetMs() - 2500));
        const distillReq = {
          text: safeCmdOutput,
          workspaceRoot: wsPath,
          mode: payload.error ? 'error_log' : 'general',
          query: String(args.CommandLine || args.command || '').slice(0, 160),
          maxOutputTokens: 380,
          minFreeVramMb: 5500,
          strictTimeout: true,
          timeoutMs: daemonTimeoutMs,
        };
        let distillRes = await queryRamDaemon('/gpu/distill', distillReq, daemonTimeoutMs);
        const remForFallback = remainingBudgetMs();
        if (!distillRes && hookDeps.localGpuMod?.distillText && remForFallback >= 3000) {
          const fallbackTimeoutMs = Math.min(7500, Math.max(1500, remForFallback - 1500));
          distillRes = await hookDeps.localGpuMod.distillText({ ...distillReq, timeoutMs: fallbackTimeoutMs });
        }
        if (distillRes?.ok && distillRes.summary) {
          const crumbLine = distillCcrHash
            ? `\n[📦 CCR #${distillCcrHash} | ${safeCmdOutput.length}->${distillRes.distilledChars} chars · Retrieve: ram_ccr_retrieve(hash="${distillCcrHash}", query="...")]`
            : '';
          enqueuePostCommandHint(
            postConvoKey,
            `🎮 [GPU Auto-Distill (${distillRes.model} | ${safeCmdOutput.length} -> ${distillRes.distilledChars} chars, ~-${distillRes.savedTokensEstimate} tok)]\n${distillRes.summary}${crumbLine}`
          );
          return {};
        }
      }
    } catch {}
  }

  if (payload.error && state.obsMasking !== false && safeErrStr.length > 600 && hookDeps.obsMasker?.maskTerminalOutput) {
    try {
      const enableCcr = state.sqliteKnowledgeEnabled !== false && !isEphemeralPostWs;
      const masked = hookDeps.obsMasker.maskTerminalOutput(safeErrStr, 1, {
        enabled: true,
        commandLine: String(args.CommandLine || args.command || args.cmd || ''),
        enableCcr,
        workspaceRoot: wsPath,
      });
      if (masked?.masked && masked.maskedChars < errStr.length) {
        enqueuePostCommandHint(
          postConvoKey,
          `🧹 [ObsMasking ${masked.originalLines}L -> ${masked.maskedChars} chars] ${masked.masked}`
        );
        return {};
      }
    } catch {}
  }

  return {};
}

/**
 * Handles PostToolUse for successful edit_file / write_file operations:
 * read-dedup & RepoMap invalidation, cascade syntax verify, post-edit critic,
 * diff reuse/stub/constraint/shortcut gates, edit churn detection, RAM post-edit sync,
 * Blast Radius, import/semantic contracts, Test-Impact micro-tests, fragility & Bayesian telemetry,
 * execution tracker, task progress, Session Handoff, PostInvocation critical guard, and Mutation Guard.
 * @param {object} ctx
 * @returns {Promise<object>}
 */
async function processFileWritePostHook(ctx) {
  const { payload, state, toolName, args, filePath, wsPath, absFilePath, postConvoKey, isEphemeralPostWs, remainingBudgetMs } = ctx;

  const effectiveFileWs = (absFilePath && hookDeps.shadowGuard?.resolveEffectiveProjectRoot)
    ? hookDeps.shadowGuard.resolveEffectiveProjectRoot(absFilePath, wsPath)
    : wsPath;
  const resolvedPostPath = absFilePath || resolveToolFilePath(filePath, effectiveFileWs || wsPath);
  const targetPostPath = resolvedPostPath || absFilePath || filePath;
  const postSwarmCtx = hookDeps.swarmController?.detectSwarmExecutionRole
    ? hookDeps.swarmController.detectSwarmExecutionRole(payload)
    : { role: 'standalone', isolationKey: postConvoKey };
  if (postSwarmCtx?.role === 'swarm_worker' && !payload.error && targetPostPath && hookDeps.swarmFileLease?.commitSwarmFileLeaseWrite) {
    try {
      hookDeps.swarmFileLease.commitSwarmFileLeaseWrite({
        absPath: targetPostPath,
        ownerId: postSwarmCtx?.isolationKey || postConvoKey,
      });
    } catch {}
  }
  try {
    if (hookDeps.readDedup?.markFileEditedForDelta) {
      hookDeps.readDedup.markFileEditedForDelta(targetPostPath);
    } else {
      hookDeps.readDedup?.invalidateReadCacheForFile?.(targetPostPath);
    }
  } catch {}
  let warmRepoMapBeforeInvalidate = null;
  try {
    await loadDepsByNames(['repoMapper']);
    warmRepoMapBeforeInvalidate = hookDeps.repoMapper?.getCachedRepoMap?.(effectiveFileWs, { skipWrite: true, readOnlyIfWarm: true }) || null;
    hookDeps.repoMapper?.invalidateRepoMapCache?.(effectiveFileWs, targetPostPath);
  } catch {}

  let isSyntaxValid = true;
  let verifyErrorText = '';

  // Cascade syntax verification and Pitfall Ledger recording
  if (state.selfVerify !== false && state.cascadeVerify !== false && hookDeps.autoVerifierMod?.recordVerifyAndCheckCascade) {
    try {
      const vRes = hookDeps.autoVerifierMod.recordVerifyAndCheckCascade({
        filePath: targetPostPath,
        conversationId: postConvoKey,
        workspaceRoot: effectiveFileWs,
        modelName: payload.modelName || '',
      });
      if (vRes) {
        isSyntaxValid = !!vRes.valid;
        if (!vRes.valid && vRes.error) {
          verifyErrorText = `${targetPostPath}:1\n${String(vRes.error)}`;
        }
        if (vRes.valid) {
          try {
            hookDeps.circuitBreaker?.recordCleanSuccess?.({
              filePath: targetPostPath,
              workspaceRoot: wsPath,
              conversationId: postConvoKey,
            });
          } catch {}
        }

        if (!vRes.valid) {
          if (state.pitfallLedger !== false && hookDeps.pitfallLedger?.recordPitfall) {
            hookDeps.pitfallLedger.recordPitfall({
              type: 'syntax_error',
              fileName: basename(targetPostPath),
              summary: `Syntax error (${vRes.checker || 'syntax'}) in ${basename(targetPostPath)}: ${String(vRes.error || '').slice(0, 90)}`,
              workspaceRoot: effectiveFileWs,
            });
          }
        }
      }
    } catch (err) {
      console.error('[hook] Auto-verify failed in PostToolUse:', err);
    }
  }

  let oldTextBeforeEdit = '';
  const snapKey = resolve(targetPostPath).toLowerCase();
  try {
    const snapStore = safeReadJsonSync(getPreEditSnapshotFile(), () => ({ entries: {} }), { selfHeal: false });
    if (snapStore?.entries && Object.hasOwn(snapStore.entries, snapKey)) {
      const entry = snapStore.entries[snapKey];
      if (entry && typeof entry.text === 'string' && (Date.now() - (entry.ts || 0)) < 10 * 60 * 1000) {
        oldTextBeforeEdit = entry.text;
      }
    }
  } catch {}

  const postEditTargetVal = args.Target ?? args.TargetContent;
  if (isSyntaxValid && state.selfVerify !== false && state.gpuPostEditCritic !== false && /\.[cm]?js$/i.test(filePath)) {
    try {
      const [gpuMod] = await loadDepsByNames(['localGpuMod']);
      if (gpuMod?.scanAddedIdentifiersForRefBugs && resolvedPostPath && existsSync(resolvedPostPath)) {
        const newCode = readFileSync(resolvedPostPath, 'utf8');
        const oldReconstructed = oldTextBeforeEdit || (
          toolName === 'edit_file' && postEditTargetVal !== undefined && args.Replacement !== undefined && newCode.includes(String(args.Replacement))
            ? newCode.replace(String(args.Replacement), () => String(postEditTargetVal))
            : ''
        );
        const refRes = gpuMod.scanAddedIdentifiersForRefBugs(oldReconstructed, newCode, extname(resolvedPostPath).toLowerCase());
        if (!refRes.ok && refRes.issues.length > 0) {
          enqueuePostCommandHint(
            postConvoKey,
            `🔎 [Post-Edit Critic (${basename(filePath)})] ${refRes.issues.join('; ')}`
          );
        }
      }
    } catch {}
  }

  // Added stub / skipped test / constraint weakening checks and edit churn tracking
  if (resolvedPostPath && existsSync(resolvedPostPath)) {
    try {
      const newCodeForGate = readFileSync(resolvedPostPath, 'utf8');
      let prevEditText = oldTextBeforeEdit;
      if (!prevEditText && toolName === 'edit_file' && postEditTargetVal !== undefined && args.Replacement !== undefined && newCodeForGate.includes(String(args.Replacement))) {
        prevEditText = newCodeForGate.replace(String(args.Replacement), () => String(postEditTargetVal));
      }

      if (state.completionGates !== false) {
        hookDeps.completionGates?.recordSessionCodeEdit?.({
          conversationId: postConvoKey,
          workspaceRoot: wsPath,
          filePath: targetPostPath,
        });
        if (hookDeps.completionGates?.computeDiffReuseMetrics && prevEditText) {
          const cachedMap = warmRepoMapBeforeInvalidate || hookDeps.repoMapper?.getCachedRepoMap?.(effectiveFileWs, { skipWrite: true, readOnlyIfWarm: true });
          const knownSyms = collectKnownSymbolsFromRepoMap(cachedMap);
          const reuseRes = hookDeps.completionGates.computeDiffReuseMetrics(prevEditText, newCodeForGate, targetPostPath, knownSyms);
          if (!reuseRes?.skipped) {
            hookDeps.completionGates.recordSessionReuseMetrics?.({
              conversationId: postConvoKey,
              workspaceRoot: wsPath,
              reusedSymbols: reuseRes.reusedSymbols,
              newSymbols: reuseRes.newSymbols,
            });
          }
        }
      }

      if (state.leanMode !== 'off' && (newCodeForGate.includes('shortcut:') || newCodeForGate.includes('ponytail:'))) {
        try {
          const [debtMod] = await loadDepsByNames(['shortcutDebt']);
          const debtHits = debtMod?.extractFileShortcutMarkers?.(basename(targetPostPath), newCodeForGate) || [];
          const rotHits = debtHits.filter((h) => h.rotRisk);
          if (rotHits.length > 0) {
            const isEnDebt = resolveUserLanguage(state) === 'en';
            enqueuePostCommandHint(
              postConvoKey,
              isEnDebt
                ? `📌 [Shortcut Debt (${basename(targetPostPath)})] ${rotHits.length} marker(s) missing upgrade trigger (L${rotHits[0].line}). Use \`// shortcut: <ceiling>, <when to upgrade>\`.`
                : `📌 [Техдолг shortcut: (${basename(targetPostPath)})] ${rotHits.length} мет. без триггера апгрейда (L${rotHits[0].line}). Укажите \`// shortcut: <лимит>, <когда обновить>\`.`
            );
          }
        } catch {}
      }

      if (
        state.completionGates !== false &&
        (hookDeps.completionGates?.scanAddedStubsInDiff ||
          hookDeps.completionGates?.scanAddedSkippedTestsInDiff ||
          hookDeps.completionGates?.scanConstraintWeakeningInDiff)
      ) {
        const stubRes = hookDeps.completionGates.scanAddedStubsInDiff
          ? hookDeps.completionGates.scanAddedStubsInDiff(prevEditText, newCodeForGate, targetPostPath)
          : { ok: true, skipped: true, issues: [] };
        const skipRes = hookDeps.completionGates.scanAddedSkippedTestsInDiff
          ? hookDeps.completionGates.scanAddedSkippedTestsInDiff(prevEditText, newCodeForGate, targetPostPath)
          : { ok: true, skipped: true, issues: [] };
        const constraintRes = hookDeps.completionGates.scanConstraintWeakeningInDiff
          ? hookDeps.completionGates.scanConstraintWeakeningInDiff(prevEditText, newCodeForGate, targetPostPath)
          : { ok: true, skipped: true, issues: [] };
        const mergedIssues = [
          ...(!stubRes.skipped && !stubRes.ok ? stubRes.issues : []),
          ...(!skipRes.skipped && !skipRes.ok ? skipRes.issues : []),
          ...(!constraintRes.skipped && !constraintRes.ok ? constraintRes.issues : []),
        ].slice(0, 8);
        const anyScanned = !stubRes.skipped || !skipRes.skipped || !constraintRes.skipped;
        if (anyScanned) {
          if (mergedIssues.length > 0) {
            hookDeps.completionGates.recordSessionFileStubs?.({
              conversationId: postConvoKey,
              workspaceRoot: wsPath,
              filePath: targetPostPath,
              issues: mergedIssues,
            });
            const locList = mergedIssues.slice(0, 3).map((it) => `L${it.line} (${it.kind})`).join(', ');
            const hasSkippedTest = mergedIssues.some((it) => it.kind === 'skipped_test');
            const hasConstraintDrop = mergedIssues.some((it) => it.kind === 'lint_suppression' || it.kind === 'focused_test_only' || it.kind === 'stripped_assertions');
            const isEnPost = resolveUserLanguage(state) === 'en';
            enqueuePostCommandHint(
              postConvoKey,
              hasConstraintDrop
                ? (isEnPost
                    ? `🛡️ [Constraint Diff Guard (${basename(targetPostPath)})] Quality bar weakened in diff: ${locList}. Fix the root issue instead of silencing checks or dropping assertions.`
                    : `🛡️ [Constraint Diff Guard (${basename(targetPostPath)})] В диффе ослаблены проверки качества: ${locList}. Исправьте причину вместо подавления линтеров или удаления проверок.`)
                : hasSkippedTest
                  ? (isEnPost
                      ? `🚧 [Unlazy Test Gate (${basename(targetPostPath)})] Skipped tests or stubs added in diff: ${locList}. Remove skip/todo before final reply.`
                      : `🚧 [Unlazy Test Gate (${basename(targetPostPath)})] В диффе добавлены отключённые тесты или заглушки: ${locList}. Уберите skip/todo до финального ответа.`)
                  : (isEnPost
                      ? `🚧 [Unlazy Stub Check (${basename(targetPostPath)})] New stubs/TODOs detected: ${locList}. Finish the implementation before final reply.`
                      : `🚧 [Unlazy Stub Check (${basename(targetPostPath)})] Обнаружены новые заглушки/TODO: ${locList}. Доведите реализацию до конца до финального ответа.`)
            );
          } else if (toolName === 'write_file' || toolName === 'edit_file') {
            const prevStubSnap = hookDeps.completionGates.getSessionStubSummary?.({ conversationId: postConvoKey, workspaceRoot: wsPath });
            const normTargetRaw = normalizeTrackedPath(filePath);
            const normTargetAbs = normalizeTrackedPath(targetPostPath);
            const prevEntry = prevStubSnap?.files?.find((f) => {
              const nf = normalizeTrackedPath(f.filePath || '');
              return nf && (nf === normTargetRaw || (normTargetAbs && nf === normTargetAbs));
            });
            if (prevEntry && Array.isArray(prevEntry.issues)) {
              const stillPresent = prevEntry.issues.some((iss) => iss?.excerpt && newCodeForGate.includes(iss.excerpt));
              if (!stillPresent) {
                hookDeps.completionGates.clearSessionFileStubs?.({ conversationId: postConvoKey, workspaceRoot: wsPath, filePath: prevEntry.filePath || targetPostPath });
              }
            }
          }
        }
      }

      if (
        toolName === 'edit_file' &&
        state.skillCrystallizer !== false &&
        state.sqliteKnowledgeEnabled !== false &&
        !isEphemeralPostWs &&
        hookDeps.frictionObserver?.detectEditChurnFriction
      ) {
        const churn = hookDeps.frictionObserver.detectEditChurnFriction({
          conversationId: postConvoKey,
          filePath: targetPostPath,
          targetText: String(args.Target || ''),
          replacementText: String(args.Replacement || ''),
          workspaceRoot: effectiveFileWs,
        });
        if (churn?.detected && churn.candidatePattern && hookDeps.knowledgeHubMod?.knowledgeHub) {
          hookDeps.frictionObserver.recordFrictionObservation({
            workspaceRoot: effectiveFileWs,
            signalType: churn.signalType,
            pattern: churn.candidatePattern,
            hub: hookDeps.knowledgeHubMod.knowledgeHub,
            lang: resolveUserLanguage(state),
          });
        }
      }
    } catch {}
  }
  if (oldTextBeforeEdit) {
    try {
      updateJsonAtomicSync(getPreEditSnapshotFile(), () => ({ entries: {} }), (st) => {
        const entries = st?.entries && typeof st.entries === 'object' ? { ...st.entries } : {};
        delete entries[snapKey];
        return { entries };
      });
    } catch {}
  }

  let br = null;
  let ramContractHandled = false;
  let brokenContractAlert = '';
  let brokenDependents = [];
  let lspCriticalAlert = '';

  // Sync modified file into RAM daemon and run instant Blast Radius / contract / LSP checks
  if (state.ramCacheEnabled !== false && effectiveFileWs) {
    const ramPost = await queryRamDaemon('/hook/post-edit', { wsPath: effectiveFileWs, filePath: targetPostPath }, 60);
    if (ramPost?.ok && ramPost.updated && Array.isArray(ramPost.dependents)) {
      br = { dependents: ramPost.dependents, formattedHint: ramPost.blastRadiusHint || '' };
    }
    if (ramPost?.ok && typeof ramPost.contractValid === 'boolean') {
      ramContractHandled = true;
      if (!ramPost.contractValid) {
        brokenContractAlert = ramPost.contractAlert || '';
        brokenDependents = [...(ramPost.brokenImports || [])];
        for (const issue of ramPost.semanticIssues || []) {
          if (issue?.file) {
            brokenDependents.push({ dependentFile: issue.file, missingSymbols: [issue.type] });
          }
        }
      }
    }
    if (ramPost?.ok && typeof ramPost.cloneWarning === 'string' && ramPost.cloneWarning.trim()) {
      enqueuePostCommandHint(postConvoKey, ramPost.cloneWarning);
    }
    if (state.lspBridgeEnabled !== false && ramPost?.lspAlert) {
      lspCriticalAlert = String(ramPost.lspAlert);
      const lspHint = hookDeps.autoVerifierMod?.formatLspDiagnosticsHint
        ? hookDeps.autoVerifierMod.formatLspDiagnosticsHint(targetPostPath, ramPost)
        : `🧬 [LSP Type Check] ${String(ramPost.lspAlert).replace(/^🧬\s*/, '').trim()}`;
      if (lspHint) {
        enqueuePostCommandHint(postConvoKey, lspHint);
      }
    }
  }

  // Fallback: load repoMapper only when RAM daemon did not cover Blast Radius or contracts
  if ((!br && state.blastRadius !== false) || (isSyntaxValid && !ramContractHandled)) {
    await loadDepsByNames(['repoMapper']);
  }

  // Blast Radius analysis (isolated by postConvoKey for parallel Swarm branches)
  if (state.blastRadius !== false && (br || (hookDeps.repoMapper && typeof hookDeps.repoMapper.findReverseImporters === 'function'))) {
    try {
      if (!br && hookDeps.repoMapper?.findReverseImporters) {
        br = hookDeps.repoMapper.findReverseImporters(effectiveFileWs, targetPostPath);
      }

      if (br && (br.formattedHint || (Array.isArray(br.dependents) && br.dependents.length > 0))) {
        const hint =
          br.formattedHint ||
          `🎯 [Blast Radius] Edits in ${basename(targetPostPath)} affect imports in: ${br.dependents.map((d) => d.file).join(', ')}. Keep exported signatures backward-compatible!`;
        updateJsonAtomicSync(
          join(getCacheDir(), 'blast-radius-queue.json'),
          () => ({ queues: {} }),
          (qState) => {
            const queues = qState && typeof qState.queues === 'object' && !Array.isArray(qState.queues) ? qState.queues : {};
            queues[postConvoKey] = { hint, workspaceRoot: effectiveFileWs, ts: Date.now() };
            return { queues };
          }
        );
      }
    } catch (err) {
      console.error('[hook] Blast Radius calculation failed in PostToolUse:', err);
    }
  }

  // Record risk-weighted syntax outcome into Bayesian router
  const inferredDomain = inferFileDomain(targetPostPath);
  let postModelProfile = null;
  try {
    postModelProfile = hookDeps.modelProfileMod?.resolveActiveModelProfile
      ? hookDeps.modelProfileMod.resolveActiveModelProfile({
          modelName: payload.modelName || '',
          transcriptPath: payload.transcriptPath || '',
          conversationId: payload.conversationId || '',
        })
      : null;
  } catch {}
  const activeTier = postModelProfile?.plannerTier || postModelProfile?.tier || payload.modelName || '';
  let postTurnGrade = 'M';
  try {
    const turnCache = safeReadJsonSync(join(getCacheDir(), 'pre-invocation-turn.json'), () => ({ turns: {} }), { selfHeal: false });
    const fallbackCid = String(payload.conversationId || 'default');
    const tEntry = turnCache?.turns && Object.hasOwn(turnCache.turns, postConvoKey)
      ? turnCache.turns[postConvoKey]
      : (turnCache?.turns && Object.hasOwn(turnCache.turns, fallbackCid) ? turnCache.turns[fallbackCid] : null);
    if (tEntry?.grade || tEntry?.proposedGrade) {
      postTurnGrade = String(tEntry.grade || tEntry.proposedGrade);
    }
  } catch {}
  let postFragilityScore = 0;
  try {
    postFragilityScore = Number(
      hookDeps.bayesianRouter?.evaluateFileFragility?.({
        filePath: targetPostPath,
        workspaceRoot: effectiveFileWs,
        dependentsCount: br?.dependents?.length || 0,
      })?.fragilityScore || 0
    );
  } catch {}
  try {
    if (hookDeps.bayesianRouter && typeof hookDeps.bayesianRouter.recordModelOutcome === 'function') {
      hookDeps.bayesianRouter.recordModelOutcome({
        domain: inferredDomain,
        filePath: targetPostPath,
        workspaceRoot: effectiveFileWs,
        success: isSyntaxValid,
        signalType: 'syntax',
        modelTier: activeTier,
        grade: postTurnGrade,
        fragilityScore: postFragilityScore,
        dependentsCount: br?.dependents?.length || 0,
      });
    }
  } catch {}

  // Disk fallback for import and semantic contract checks
  if (isSyntaxValid && !ramContractHandled && hookDeps.repoMapper?.verifyImportContracts && effectiveFileWs) {
    try {
      const contractRes = hookDeps.repoMapper.verifyImportContracts(effectiveFileWs, targetPostPath);
      if (contractRes && !contractRes.valid) {
        brokenContractAlert = contractRes.formattedAlert || '';
        brokenDependents = contractRes.brokenImports || [];
      }
    } catch (err) {
      console.error('[hook] verifyImportContracts failed in PostToolUse:', err);
    }
  }

  if (isSyntaxValid && !ramContractHandled && hookDeps.repoMapper?.verifySemanticContracts && effectiveFileWs) {
    try {
      const semRes = hookDeps.repoMapper.verifySemanticContracts(effectiveFileWs, targetPostPath);
      if (semRes && !semRes.valid && semRes.formattedAlert) {
        brokenContractAlert = brokenContractAlert
          ? `${brokenContractAlert}\n${semRes.formattedAlert}`
          : semRes.formattedAlert;
        for (const issue of semRes.issues || []) {
          if (issue?.file) {
            brokenDependents.push({ dependentFile: issue.file, missingSymbols: [issue.type] });
          }
        }
      }
    } catch (err) {
      console.error('[hook] verifySemanticContracts failed in PostToolUse:', err);
    }
  }

  if (isSyntaxValid && brokenDependents.length > 0) {
    try {
      hookDeps.bayesianRouter?.recordModelOutcome?.({
        domain: inferredDomain || 'algo_refactor',
        filePath: targetPostPath,
        workspaceRoot: effectiveFileWs,
        success: false,
        signalType: 'contract_break',
        modelTier: activeTier,
        grade: postTurnGrade,
        fragilityScore: postFragilityScore,
        dependentsCount: br?.dependents?.length || brokenDependents.length,
      });
    } catch {}
  }

  // Test-Impact micro-testing BEFORE final fragility/tracker/handoff telemetry
  let microTestsOk = true;
  let microTestsRan = false;
  let impactedTestFile = '';
  let impactedTestFiles = [];
  if (isSyntaxValid && state.selfVerify !== false && state.testImpactVerify !== false) {
    const microBudget = Math.min(4500, remainingBudgetMs());
    if (microBudget >= 1000) {
      try {
        const runMicroTests = hookDeps.autoVerifierMod?.runImpactedMicroTests;
        if (typeof runMicroTests === 'function') {
          const tRes = await runMicroTests({
            rootDir: effectiveFileWs,
            filePath: targetPostPath,
            reverseImporters: br?.dependents || [],
            timeoutMs: microBudget,
            conversationId: postConvoKey,
          });
          microTestsRan = Boolean(tRes?.ran);
          impactedTestFiles = Array.isArray(tRes?.testFiles)
            ? tRes.testFiles.map((f) => basename(f)).filter(Boolean)
            : [];
          if (impactedTestFiles[0]) impactedTestFile = impactedTestFiles[0];
          if (tRes?.ran && !tRes.valid) {
            microTestsOk = false;
            if (tRes.error) {
              verifyErrorText = String(tRes.error);
            }
            try {
              if (hookDeps.bayesianRouter && typeof hookDeps.bayesianRouter.recordModelOutcome === 'function') {
                hookDeps.bayesianRouter.recordModelOutcome({
                  domain: inferredDomain || 'algo_refactor',
                  filePath: targetPostPath,
                  workspaceRoot: effectiveFileWs,
                  success: false,
                  signalType: 'micro_test',
                  modelTier: activeTier,
                  grade: postTurnGrade,
                  fragilityScore: postFragilityScore,
                  dependentsCount: br?.dependents?.length || 0,
                });
              }
            } catch {}
            if (state.pitfallLedger !== false && hookDeps.pitfallLedger?.recordPitfall) {
              const testName = tRes.testFiles?.[0] ? basename(tRes.testFiles[0]) : 'test';
              hookDeps.pitfallLedger.recordPitfall({
                type: 'test_failure',
                fileName: basename(targetPostPath),
                summary: `Test-Impact fail (${testName}): ${String(tRes.error || '').slice(0, 90)}`,
                workspaceRoot: effectiveFileWs,
              });
            }
          } else if (tRes?.ran && tRes.valid) {
            try {
              if (hookDeps.bayesianRouter && typeof hookDeps.bayesianRouter.recordModelOutcome === 'function') {
                hookDeps.bayesianRouter.recordModelOutcome({
                  domain: inferredDomain || 'algo_refactor',
                  filePath: targetPostPath,
                  workspaceRoot: effectiveFileWs,
                  success: true,
                  signalType: 'micro_test',
                  modelTier: activeTier,
                  grade: postTurnGrade,
                  fragilityScore: postFragilityScore,
                  dependentsCount: br?.dependents?.length || 0,
                });
              }
            } catch {}
          }
        }
      } catch (err) {
        console.error('[hook] Test-Impact failed in PostToolUse:', err);
      }
    }
  }

  const verifyAllOk = isSyntaxValid && microTestsOk && brokenDependents.length === 0;

  const isEphemeralEffectiveWs = Boolean(
    isEphemeralPostWs ||
    isEphemeralWorkspace(wsPath) ||
    (effectiveFileWs && (
      hookDeps.sessionHandoff?.isEphemeralTestWorkspace?.(effectiveFileWs) ||
      isEphemeralWorkspace(effectiveFileWs)
    ))
  );
  if (
    !payload.error &&
    isSyntaxValid === true &&
    verifyAllOk &&
    !lspCriticalAlert &&
    !isEphemeralEffectiveWs &&
    state.sqliteKnowledgeEnabled !== false &&
    effectiveFileWs &&
    targetPostPath
  ) {
    try {
      commitVerifiedEditTrace({
        conversationId: postConvoKey,
        workspaceRoot: effectiveFileWs,
        editedRelPath: targetPostPath,
      });
    } catch {}
  }

  if (verifyAllOk && state.pitfallLedger !== false && hookDeps.pitfallLedger?.resolvePitfallsForFile) {
    try {
      const typesToResolve = microTestsRan
        ? ['syntax_abort', 'syntax_error', 'test_failure', 'test_fail']
        : ['syntax_abort', 'syntax_error'];
      const editedBase = basename(targetPostPath);
      const resolveTargets = new Set([editedBase]);
      if (microTestsRan) {
        for (const tf of impactedTestFiles) {
          resolveTargets.add(tf);
        }
      }
      for (const targetBase of resolveTargets) {
        const isEditedFile = targetBase.toLowerCase() === editedBase.toLowerCase();
        hookDeps.pitfallLedger.resolvePitfallsForFile({
          fileName: targetBase,
          workspaceRoot: effectiveFileWs,
          types: isEditedFile ? typesToResolve : ['test_failure', 'test_fail'],
        });
      }
    } catch {}
  }

  // Record objective File Fragility Telemetry incorporating test results
  if (hookDeps.bayesianRouter?.recordFileFragility) {
    try {
      hookDeps.bayesianRouter.recordFileFragility({
        filePath: targetPostPath,
        workspaceRoot: effectiveFileWs,
        success: verifyAllOk,
        dependentsCount: br?.dependents?.length || 0,
      });
    } catch {}
  }

  // Update live Execution Tracker and Fault Frame
  if (hookDeps.executionTracker?.recordTaskStep) {
    try {
      hookDeps.executionTracker.recordTaskStep({
        workspaceRoot: wsPath,
        conversationId: postConvoKey,
        filePath: targetPostPath,
        dependents: br?.dependents || [],
        brokenDependents,
        verifyOk: verifyAllOk,
        brokenContractAlert,
        errorText: verifyErrorText,
      });
    } catch (err) {
      console.error('[hook] executionTracker.recordTaskStep failed in PostToolUse:', err);
    }
  }

  if (hookDeps.taskProgress?.recordTaskProgressOnPostTool) {
    try {
      const taskProgressWs = (absFilePath && hookDeps.shadowGuard?.resolveEffectiveProjectRoot)
        ? hookDeps.shadowGuard.resolveEffectiveProjectRoot(absFilePath, resolveTaskProgressWorkspace(payload))
        : resolveTaskProgressWorkspace(payload);
      hookDeps.taskProgress.recordTaskProgressOnPostTool({
        conversationId: String(payload.conversationId || 'default'),
        workspaceRoot: taskProgressWs,
        transcriptPath: payload.transcriptPath || '',
        toolName,
        filePath: targetPostPath,
        verifyOk: verifyAllOk,
        microTestsRan,
        dependentsCount: br?.dependents?.length || 0,
        brokenContractsCount: brokenDependents.length,
        testFile: impactedTestFile,
        hasError: Boolean(payload.error),
      });
    } catch {}
  }

  // Record action and architectural rationale into Session Handoff
  if (state.sessionHandoff !== false) {
    try {
      const rejectedMsg = !isSyntaxValid || !microTestsOk
        ? `Syntax/test failure: ${String(verifyErrorText || '').replace(/\r?\n/g, ' ').slice(0, 80)}`
        : brokenDependents.length > 0
          ? `Broken import contract in: ${brokenDependents.map((b) => b.dependentFile).join(', ').slice(0, 80)}`
          : '';
      const rationaleMsg = verifyAllOk && (br?.dependents?.length > 0)
        ? `Verified clean patch preserving ${br.dependents.length} reverse dependent(s)`
        : '';
      hookDeps.sessionHandoff?.recordHandoffAction?.({
        workspaceRoot: effectiveFileWs,
        conversationId: payload.conversationId || '',
        toolName,
        filePath: targetPostPath,
        verifyOk: verifyAllOk,
        rationale: rationaleMsg,
        rejectedApproach: rejectedMsg,
      });
    } catch (err) {
      console.error('[hook] recordHandoffAction failed in PostToolUse:', err);
    }
  }

  const postSwarmRole = postSwarmCtx?.role || 'standalone';
  if (postSwarmRole !== 'swarm_worker') {
    const turnKeyForGuard = resolvePostInvocationTurnKey(payload, postConvoKey);
    const baseGuardOpts = {
      conversationId: postConvoKey,
      turnKey: turnKeyForGuard,
      workspaceRoot: effectiveFileWs,
      filePath: targetPostPath,
    };
    if (isSyntaxValid && brokenDependents.length === 0 && !lspCriticalAlert) {
      recordTurnCriticalCheck({
        ...baseGuardOpts,
        source: 'all',
        ok: true,
      });
    } else {
      if (!isSyntaxValid) {
        recordTurnCriticalCheck({
          ...baseGuardOpts,
          source: 'syntax',
          summary: verifyErrorText || 'Syntax check failed',
          ok: false,
        });
      } else {
        recordTurnCriticalCheck({
          ...baseGuardOpts,
          source: 'syntax',
          ok: true,
        });
      }
      if (brokenDependents.length > 0) {
        recordTurnCriticalCheck({
          ...baseGuardOpts,
          source: 'shadow_guard',
          summary: brokenContractAlert || `Broken contract in ${brokenDependents.map((b) => b.dependentFile).join(', ')}`,
          ok: false,
        });
      } else if (isSyntaxValid || ramContractHandled) {
        recordTurnCriticalCheck({
          ...baseGuardOpts,
          source: 'shadow_guard',
          ok: true,
        });
      }
      if (lspCriticalAlert) {
        recordTurnCriticalCheck({
          ...baseGuardOpts,
          source: 'lsp',
          summary: lspCriticalAlert,
          ok: false,
        });
      } else {
        recordTurnCriticalCheck({
          ...baseGuardOpts,
          source: 'lsp',
          ok: true,
        });
      }
    }
  }

  if (
    verifyAllOk &&
    state.mutationGuardEnabled === true &&
    /\.[cm]?js$/i.test(targetPostPath) &&
    !/\.(?:test|spec)\.[cm]?js$/i.test(targetPostPath)
  ) {
    const remForMut = remainingBudgetMs();
    if (remForMut >= 3000) {
      try {
        const [mutMod] = await loadDepsByNames(['cpuMutationGuard']);
        const remNow = remainingBudgetMs();
        const mutTotalBudgetMs = Math.max(0, remNow - 1200);
        if (mutMod?.runSemanticMutationGuard && mutTotalBudgetMs >= 1800) {
          const mutLang = resolveUserLanguage(state);
          const maxMutants = mutTotalBudgetMs >= 5500 ? 2 : 1;
          const mutTimeoutMs = Math.max(1000, Math.min(2500, Math.floor((mutTotalBudgetMs - 400) / (maxMutants + 1))));
          const mutRes = mutMod.runSemanticMutationGuard({
            workspaceRoot: effectiveFileWs,
            filePath: targetPostPath,
            maxMutants,
            timeoutMs: mutTimeoutMs,
            totalBudgetMs: mutTotalBudgetMs,
            lang: mutLang,
          });
          if (mutRes?.ok && mutRes.survived > 0) {
            const firstSurv = mutRes.survivors?.[0];
            enqueuePostCommandHint(
              postConvoKey,
              mutLang === 'en'
                ? `🧬 [Mutation Guard] ${mutRes.survived}/${mutRes.totalMutants} boundary mutants survived in ${mutRes.file} (L${firstSurv?.line || '?'}: ${firstSurv?.original || ''} -> ${firstSurv?.mutated || ''}). Check edge-case tests.`
                : `🧬 [Mutation Guard] Выжило ${mutRes.survived}/${mutRes.totalMutants} граничных мутантов в ${mutRes.file} (L${firstSurv?.line || '?'}: ${firstSurv?.original || ''} -> ${firstSurv?.mutated || ''}). Проверьте граничные тесты.`
            );
          }
        }
      } catch {}
    }
  }

  return {};
}

/**
 * Обработчик события PostToolUse (для edit_file / write_file / run_command / ask_question).
 * @param {object} [payload={}] Данные от хука.
 * @param {object} [rawState={}] Состояние маршрутизатора.
 * @param {object} [opts={}] Дополнительные параметры запуска хука.
 * @returns {Promise<object>}
 */
export async function handlePostToolUse(payload = {}, rawState = {}, opts = {}) {
  const postStartMs = Number.isFinite(Number(opts?.hookStartMs)) ? Number(opts.hookStartMs) : Date.now();
  const remainingBudgetMs = () => Math.max(0, POST_TOOL_SOFT_DEADLINE_MS - (Date.now() - postStartMs));
  const state = applyHookProfileOverrides(rawState);
  const toolCall = payload.toolCall || {};
  const toolName = toolCall.name || payload.tool || payload.toolName || '';
  const args = extractToolArgs(payload);
  const filePath = extractFilePath(args);
  const wsPath = extractWorkspacePath(payload);
  const absFilePath = resolveToolFilePath(filePath, wsPath);

  await ensureHookDeps('PostToolUse', toolName);
  const isEphemeralPostWs = Boolean(hookDeps.sessionHandoff?.isEphemeralTestWorkspace?.(wsPath));

  const postConvoKey = hookDeps.swarmController?.resolveSwarmIsolationKey
    ? hookDeps.swarmController.resolveSwarmIsolationKey({
        conversationId: payload.conversationId || 'default',
        workspaceRoot: extractWorkspacePath(payload, ''),
      })
    : String(payload.conversationId || 'default');

  const ctx = {
    payload,
    state,
    toolName,
    args,
    filePath,
    wsPath,
    absFilePath,
    postConvoKey,
    isEphemeralPostWs,
    remainingBudgetMs,
  };

  // 0. Автоматическая фиксация выборов пользователя из опросов ask_question (Decision Pinning + Variant 1B Model-Switch Pause + Fallback при отмене IDE)
  if (toolName === 'ask_question') {
    return processAskQuestionPostHook(ctx);
  }

  // 1. Обработка выводов/ошибок терминальных команд run_command (+ GPU Auto-Distill на gemma4:12b)
  if (toolName === 'run_command') {
    return processCommandPostHook(ctx);
  }

  // 2. Обработка успешных модификаций файлов edit_file / write_file
  if (!payload.error && (toolName === 'edit_file' || toolName === 'write_file') && filePath) {
    return processFileWritePostHook(ctx);
  }

  return {};
}
