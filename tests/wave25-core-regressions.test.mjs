import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRunShellCommand, quoteRunTokenForSecurity } from '../core/ag-cli.mjs';
import { checkCommandSecurity } from '../core/security-guard.mjs';

registerSuiteLifecycle(test);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const AG_CLI_PATH = path.join(ROOT_DIR, 'core', 'ag-cli.mjs');

function makeIsolatedEnv(baseDir, stateObj = {}) {
  const cacheDir = path.join(baseDir, '.tunnel-cache');
  const statePath = path.join(baseDir, '.isolated-router-state.json');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      subscriptionTier: 'pro',
      gpuEnabled: false,
      thinkingLimiter: true,
      ...stateObj,
    }),
    'utf8'
  );
  return {
    ...process.env,
    TUNNEL_CACHE_DIR: cacheDir,
    TUNNEL_TEST_ISOLATE_INSTALLED: '1',
    TUNNEL_TEST_STATE_PATH: statePath,
  };
}

test('AUD-912: ag-cli context wires repoMapper into triage + Tech Spec and passes maxSlices to extractGoldContextSlices', () => {
  const repoDir = makeTempDir('amr-aud912-');
  const srcDir = path.join(repoDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });

  // High-blast module exporting a unique symbol imported by 5 consumers (>= 4 reverse dependents -> critical_blast)
  fs.writeFileSync(
    path.join(srcDir, 'token-core.mjs'),
    [
      'export function refreshQuantumSessionToken(token, ttlMs = 3600) {',
      '  if (!token || typeof token !== "string") {',
      '    throw new Error("Invalid session token");',
      '  }',
      '  return `${token}:${ttlMs}`;',
      '}',
      '',
      'export function verifyQuantumClaims(claims) {',
      '  return Boolean(claims && claims.sub);',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  for (let i = 1; i <= 5; i++) {
    fs.writeFileSync(
      path.join(srcDir, `consumer-${i}.mjs`),
      [
        "import { refreshQuantumSessionToken, verifyQuantumClaims } from './token-core.mjs';",
        `export function handleFlow${i}(tok, claims) {`,
        '  if (!verifyQuantumClaims(claims)) return null;',
        '  return refreshQuantumSessionToken(tok, 1200);',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
  }

  const env = makeIsolatedEnv(repoDir);
  // Prompt intentionally omits the filename so only repoMapper PageRank + reverse-importer graph can discover it
  const prompt = 'Fix refreshQuantumSessionToken expiry bug';
  const res = spawnSync(
    process.execPath,
    [AG_CLI_PATH, 'context', prompt, repoDir],
    { cwd: repoDir, encoding: 'utf8', timeout: 20000, env }
  );

  assert.equal(res.status, 0, `ag-cli context failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  const out = res.stdout || '';

  // 1. Tech Spec must populate TARGETS/CONTRACTS/VERIFY from repoMapper PageRank
  assert.match(out, /\[Auto Tech Spec\]:/, `Expected Auto Tech Spec section in output:\n${out}`);
  assert.match(out, /TARGETS:.*src\/token-core\.mjs/, `Expected src/token-core.mjs in Tech Spec TARGETS:\n${out}`);
  assert.match(out, /CONTRACTS:.*refreshQuantumSessionToken/, `Expected refreshQuantumSessionToken in Tech Spec CONTRACTS:\n${out}`);
  assert.match(out, /VERIFY:/, `Expected VERIFY hints in Tech Spec:\n${out}`);

  // 2. Reverse-importer blast radius (>= 4 dependents) must trigger critical_blast and escalate route
  assert.match(
    out,
    /critical_blast|isHighBlast|Task Complexity\*\*: (?:L|XL)\b/,
    `Expected high-blast triage escalation from 5 reverse importers:\n${out}`
  );
  assert.match(
    out,
    /Recommended Model\*\*:.*(?:Orchestrator \(Neon|gemini-4-neon)/,
    `Expected shouldEscalatePro to escalate model recommendation:\n${out}`
  );

  // 3. Gold context slices must include the matched function
  assert.match(out, /Zero-Turn Gold Context Slices/, `Expected Gold Context section:\n${out}`);
  assert.match(out, /refreshQuantumSessionToken/, `Expected matched symbol in Gold Context:\n${out}`);

  // 4. Fallback path: when thinkingLimiter === false, compileUserIntentToTechSpec still receives repoMapper
  const envLimiterOff = makeIsolatedEnv(path.join(repoDir, 'limiter-off'), { thinkingLimiter: false });
  const resOff = spawnSync(
    process.execPath,
    [AG_CLI_PATH, 'context', prompt, repoDir],
    { cwd: repoDir, encoding: 'utf8', timeout: 20000, env: envLimiterOff }
  );
  assert.equal(resOff.status, 0, `ag-cli context (thinkingLimiter:false) failed:\n${resOff.stderr}`);
  assert.match(resOff.stdout || '', /TARGETS:.*src\/token-core\.mjs/);

  // 5. Verify extractGoldContextSlices in context uses maxSlices (not unrecognized maxFiles)
  const cliSource = fs.readFileSync(AG_CLI_PATH, 'utf8');
  assert.doesNotMatch(cliSource, /extractGoldContextSlices\([^)]*maxFiles\s*:/);
  assert.match(cliSource, /extractGoldContextSlices\(rootDir,\s*prompt,\s*\{\s*maxSlices:\s*3/);
});

test('AUD-910: buildRunShellCommand & quoteRunTokenForSecurity quote shell metacharacters and spaced PowerShell binaries safely', () => {
  // Windows PowerShell quoting: prepends '& ' and single-quotes every token with '' escaping
  assert.equal(
    buildRunShellCommand(['C:\\Program Files\\nodejs\\node.exe', '-v'], { isWin: true }),
    "& 'C:\\Program Files\\nodejs\\node.exe' '-v'"
  );
  assert.equal(
    buildRunShellCommand(['node', '-e', 'console.log(1);process.exit(0)'], { isWin: true }),
    "& 'node' '-e' 'console.log(1);process.exit(0)'"
  );
  assert.equal(
    buildRunShellCommand(['node', '-e', "console.log('a|b&c$d(e){f}<g>*h?i#j\nk')"], { isWin: true }),
    "& 'node' '-e' 'console.log(''a|b&c$d(e){f}<g>*h?i#j\nk'')'"
  );
  assert.equal(
    buildRunShellCommand(['node', '-e', ''], { isWin: true }),
    "& 'node' '-e' ''"
  );

  // Windows PowerShell Unicode single-quote delimiters (U+2018..U+201B) must all be doubled
  for (const uq of ['\u2018', '\u2019', '\u201A', '\u201B']) {
    const payload = `safe${uq};Write-Output INJECTED_E2E;${uq}`;
    assert.equal(
      buildRunShellCommand(['echo', payload], { isWin: true }),
      `& 'echo' 'safe${uq}${uq};Write-Output INJECTED_E2E;${uq}${uq}'`
    );
    assert.equal(
      quoteRunTokenForSecurity(`tok${uq}val`),
      `'tok${uq}val'`
    );
  }
  assert.equal(
    buildRunShellCommand(['echo', "a'b\u2018c\u2019d\u201Ae\u201Bf"], { isWin: true }),
    "& 'echo' 'a''b\u2018\u2018c\u2019\u2019d\u201A\u201Ae\u201B\u201Bf'"
  );

  // POSIX /bin/sh quoting: single-quotes every token with '\'' escaping, no '& ' prefix
  assert.equal(
    buildRunShellCommand(['/opt/my tools/node', '-v'], { isWin: false }),
    "'/opt/my tools/node' '-v'"
  );
  assert.equal(
    buildRunShellCommand(['node', '-e', "console.log('a;b|c&d$e(f){g}<h>*i?j#k')"], { isWin: false }),
    "'node' '-e' 'console.log('\\''a;b|c&d$e(f){g}<h>*i?j#k'\\'')'"
  );
  assert.equal(
    buildRunShellCommand(['node', '-e', ''], { isWin: false }),
    "'node' '-e' ''"
  );

  // Single-token raw shell command stays untouched
  assert.equal(
    buildRunShellCommand(['echo ok && echo done'], { isWin: true }),
    'echo ok && echo done'
  );
  assert.equal(
    buildRunShellCommand(['echo ok && echo done'], { isWin: false }),
    'echo ok && echo done'
  );

  // Security-guard quoting preserves metacharacters inside single quotes with '' escaping
  const secCmd = ['C:\\Program Files\\nodejs\\node.exe', '-e', "require('fs').readFileSync('.env')"]
    .map(quoteRunTokenForSecurity)
    .join(' ');
  assert.equal(
    secCmd,
    "'C:\\Program Files\\nodejs\\node.exe' -e 'require(''fs'').readFileSync(''.env'')'"
  );
  const secRes = checkCommandSecurity({ commandLine: secCmd, workspaceRoot: ROOT_DIR });
  assert.equal(secRes.allow, false, 'Security guard must still block .env reads inside multi-token node -e');
});

test('AUD-910: ag-cli run safely executes multi-token commands with metacharacters, spaced binaries, and shell fallbacks', () => {
  const tmpDir = makeTempDir('amr-aud910-');
  const env = makeIsolatedEnv(tmpDir);

  const runAg = (cliArgs) =>
    spawnSync(process.execPath, [AG_CLI_PATH, 'run', '--no-gpu', ...cliArgs], {
      cwd: tmpDir,
      encoding: 'utf8',
      timeout: 20000,
      env,
    });

  // 1. Multi-token with semicolon ';' must not split commands
  const rSemi = runAg(['node', '-e', 'console.log("SEMI_OK");process.exit(0)']);
  assert.equal(rSemi.status, 0, `semicolon multi-token failed:\nSTDOUT:\n${rSemi.stdout}\nSTDERR:\n${rSemi.stderr}`);
  assert.match(rSemi.stdout || '', /SEMI_OK/);

  // 2. Multi-token with parentheses, env access, quotes, and shell metacharacters without spaces
  const rMeta = runAg([
    process.execPath,
    '-e',
    'console.log(JSON.stringify(process.argv.slice(1)))',
    'a;b|c&d$e(f){g}<h>*i?j#k',
    "it's",
    '',
  ]);
  assert.equal(rMeta.status, 0, `metacharacters multi-token failed:\nSTDOUT:\n${rMeta.stdout}\nSTDERR:\n${rMeta.stderr}`);
  assert.match(rMeta.stdout || '', /\["a;b\|c&d\$e\(f\)\{g\}<h>\*i\?j#k","it's",""\]/);

  // 3. Multi-token with process.execPath (spaced path on Windows: C:\Program Files\nodejs\node.exe)
  const rBin = runAg([process.execPath, '-v']);
  assert.equal(rBin.status, 0, `process.execPath -v failed:\nSTDOUT:\n${rBin.stdout}\nSTDERR:\n${rBin.stderr}`);
  assert.match(rBin.stdout || '', /^v\d+\.\d+\.\d+/m);

  // 4. Multi-token with process.env.PATH subexpression-like syntax
  const rEnv = runAg(['node', '-e', 'console.log(Boolean(process.env.PATH) ? "ENV_OK" : "ENV_MISS")']);
  assert.equal(rEnv.status, 0, `process.env.PATH multi-token failed:\nSTDOUT:\n${rEnv.stdout}\nSTDERR:\n${rEnv.stderr}`);
  assert.match(rEnv.stdout || '', /ENV_OK/);

  // 5. Shell-fallback path on Windows (PowerShell alias + spaced .cmd script) must quote safely without injection
  if (process.platform === 'win32') {
    const rEcho = runAg(['echo', 'LITERAL;echo_SHOULD_NOT_RUN', '$(hostname)']);
    assert.equal(rEcho.status, 0, `Windows PowerShell fallback failed:\nSTDOUT:\n${rEcho.stdout}\nSTDERR:\n${rEcho.stderr}`);
    assert.match(rEcho.stdout || '', /LITERAL;echo_SHOULD_NOT_RUN/);
    assert.match(rEcho.stdout || '', /\$\(hostname\)/);

    // Unicode single-quote delimiters (U+2018..U+201B) must NOT break out of PowerShell single-quoted strings
    const unicodePayloads = [
      'safe\u2018;Write-Output INJECTED_2018;\u2018',
      'safe\u2019;Write-Output INJECTED_2019;\u2019',
      'safe\u201A;Write-Output INJECTED_201A;\u201A',
      'safe\u201B;Write-Output INJECTED_201B;\u201B',
      'safe\u2019;Write-Output INJECTED_MIXED;\u2018',
    ];
    const rUnicode = runAg(['Write-Output', ...unicodePayloads]);
    assert.equal(rUnicode.status, 0, `Windows PowerShell Unicode quote test failed:\nSTDOUT:\n${rUnicode.stdout}\nSTDERR:\n${rUnicode.stderr}`);
    const outLines = (rUnicode.stdout || '').replace(/\r\n/g, '\n').trim().split('\n');
    for (const expectedLine of unicodePayloads) {
      assert.ok(
        outLines.includes(expectedLine),
        `Expected exact literal line ${JSON.stringify(expectedLine)} without PowerShell breakout, got:\n${rUnicode.stdout}`
      );
    }
    assert.equal(
      outLines.some((line) => /^INJECTED_/.test(line.trim())),
      false,
      `PowerShell executed injected Write-Output via Unicode single-quote breakout:\n${rUnicode.stdout}`
    );

    const spacedDir = path.join(tmpDir, 'dir with spaces');
    fs.mkdirSync(spacedDir, { recursive: true });
    const cmdScript = path.join(spacedDir, 'hello script.cmd');
    fs.writeFileSync(cmdScript, '@echo off\r\necho CMD_OK %1\r\n', 'utf8');
    const rCmd = runAg([cmdScript, 'token_value']);
    assert.equal(rCmd.status, 0, `Spaced .cmd fallback failed:\nSTDOUT:\n${rCmd.stdout}\nSTDERR:\n${rCmd.stderr}`);
    assert.match(rCmd.stdout || '', /CMD_OK token_value/);
  }

  // 6. Security Guard still blocks dangerous multi-token invocations
  const rBlocked = runAg([process.execPath, '-e', "require('fs').readFileSync('.env')"]);
  assert.equal(rBlocked.status, 2, `Expected Security Guard exit 2, got ${rBlocked.status}:\n${rBlocked.stdout}\n${rBlocked.stderr}`);
  assert.match(rBlocked.stderr || '', /Security Guard Blocked/);

  // 7. Single-token shell command mode remains intact
  const rSingle = runAg(['node -e "console.log(42)"']);
  assert.equal(rSingle.status, 0, `Single-token command failed:\n${rSingle.stdout}\n${rSingle.stderr}`);
  assert.match(rSingle.stdout || '', /\b42\b/);
});
