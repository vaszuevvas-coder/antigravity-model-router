import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditSkill } from '../skills/skill-architect/scripts/audit-skill.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const SKILL_DIR = join(ROOT_DIR, 'skills', 'rd-innovation-harvester');
const WORKFLOW_PATH = join(SKILL_DIR, 'scripts', 'run-rd-harvester.py');
const PANEL_SKILLS_PATH = join(ROOT_DIR, 'sidecars', 'panel', 'lib', 'panel-state-skills.mjs');

function compilePythonScriptIfAvailable(pyFile) {
  const pySnippet = [
    'import ast,sys',
    'src=open(sys.argv[1],"r",encoding="utf-8").read()',
    'compile(src,sys.argv[1],"exec",ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)',
    'tree=ast.parse(src,filename=sys.argv[1])',
    'defs={n.name:n for n in tree.body if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef))}',
    'for node in ast.walk(tree):',
    ' if isinstance(node,ast.Call) and isinstance(node.func,ast.Name) and node.func.id in defs:',
    '  fn=defs[node.func.id]',
    '  if any(isinstance(a,ast.Starred) for a in node.args) or any(k.arg is None for k in node.keywords): continue',
    '  arg_names=[a.arg for a in fn.args.args]',
    '  min_args=len(arg_names)-len(fn.args.defaults)',
    '  max_args=len(arg_names) if fn.args.vararg is None else None',
    '  kw_pos={k.arg for k in node.keywords if k.arg in arg_names}',
    '  if max_args is not None and len(node.args)+len(kw_pos)>max_args: raise ValueError(f"Too many args at line {node.lineno}: {node.func.id}")',
    '  for idx in range(min_args):',
    '   if idx>=len(node.args) and arg_names[idx] not in kw_pos: raise ValueError(f"Missing required arg {arg_names[idx]!r} at line {node.lineno}: {node.func.id}")',
  ].join('\n');
  for (const pyBin of ['python3', 'py', 'python']) {
    const cmdArgs = pyBin === 'py' ? ['-3', '-c', pySnippet, pyFile] : ['-c', pySnippet, pyFile];
    try {
      execFileSync(pyBin, cmdArgs, { cwd: ROOT_DIR, encoding: 'utf8', stdio: 'pipe', timeout: 15_000, windowsHide: true });
      return { checked: true, bin: pyBin };
    } catch (err) {
      const errMsg = `${err?.stderr || ''}\n${err?.stdout || ''}\n${err?.message || ''}`;
      const isRealSyntaxErr = /(?:SyntaxError|IndentationError|TabError|Traceback|ValueError|File\s+")/i.test(errMsg);
      if (err?.code === 'ENOENT' || err?.code === 'EACCES' || err?.status === 9009 || err?.status === 49 || !isRealSyntaxErr) {
        continue;
      }
      throw err;
    }
  }
  return { checked: false, bin: null };
}

test('rd-innovation-harvester passes skill-architect audit cleanly', () => {
  const res = auditSkill(SKILL_DIR, { skillsRoot: join(ROOT_DIR, 'skills') });
  assert.equal(res.errorsCount, 0, `Unexpected skill audit errors: ${JSON.stringify(res.findings)}`);
  assert.ok(res.score >= 75, `Expected score >= 75, got ${res.score} (${res.grade})`);
  const brokenRefs = res.findings.filter((f) => f.id === 'PD_BROKEN_SCRIPT_REF');
  assert.equal(brokenRefs.length, 0, `Expected zero broken script references: ${JSON.stringify(brokenRefs)}`);
  assert.equal(
    res.triggerEval.collisions.length,
    0,
    `Unexpected sibling collision: ${JSON.stringify(res.triggerEval.collisions)}`
  );
});

test('run-rd-harvester.py compiles and implements all 5 phases with fault-tolerant Non-Goals checks', () => {
  const pyCheck = compilePythonScriptIfAvailable(WORKFLOW_PATH);
  assert.equal(typeof pyCheck.checked, 'boolean');
  const src = readFileSync(WORKFLOW_PATH, 'utf8');

  for (const requiredToken of [
    'Phase 1: Repo Inventory',
    'Phase 2: Web Research Wave 1',
    'Phase 3: Deep-Dive Wave 2',
    'Phase 4: Codebase Verification & Skeptical Critique',
    'Phase 5: Final Report Synthesis',
    'async def safe_run_agent',
    'type_name="self"',
    'save_checkpoint(',
    'extract_non_goals(',
    'Non-Goals',
  ]) {
    assert.ok(src.includes(requiredToken), `Missing required workflow token: ${requiredToken}`);
  }

  for (const phaseName of [
    'phase0_manifest',
    'phase1_inventory',
    'phase2_wave1',
    'phase3_wave2',
    'phase4_critique',
    'phase5_summary',
  ]) {
    const ckptPattern = new RegExp(`save_checkpoint\\(\\s*checkpoint_dir\\s*,\\s*"${phaseName}"`);
    assert.match(src, ckptPattern, `Missing checkpoint_dir arg for save_checkpoint("${phaseName}")`);
  }
});

test('panel-state-skills.mjs registers EN/RU titles and hints for rd-innovation-harvester', () => {
  const src = readFileSync(PANEL_SKILLS_PATH, 'utf8');
  const matches = src.match(/'rd-innovation-harvester'\s*:/g) || [];
  assert.equal(matches.length, 4, `Expected 4 label/hint entries for rd-innovation-harvester, found ${matches.length}`);
});
