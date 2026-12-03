import assert from 'node:assert/strict';
import test from 'node:test';

import {
  detectAgentBrowserCli,
  diffInteractiveSnapshots,
  extractCompactInteractiveRefTree,
  isAllowedDogfoodUrl,
  runWebappDogfoodAudit,
} from '../skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs';

test('AUD-576: nested div/span children do not truncate interactive control labels', () => {
  const html = `
    <div role="button" data-action="save">
      <div class="icon"><div class="glyph"></div></div>
      <div class="label">Save Changes</div>
    </div>
    <span data-action="toggle">
      <span class="dot"></span>
      <span class="txt">Toggle</span>
    </span>
    <div role="button" id="selfCloseChild"><div class="spacer" />Apply Filter</div>
    <div role="button" id="prefixTag"><divider></divider>Confirm</div>
    <div role="button" id="outerCard" data-action="open-card">
      <div class="title">Card Title</div>
      <button id="innerBtn">Delete</button>
    </div>
  `;
  const res = extractCompactInteractiveRefTree(html);
  assert.equal(
    res.issues.some((i) => i.ruleId === 'unlabeled-interactive-control'),
    false,
    `Unexpected unlabeled-interactive-control issues: ${JSON.stringify(res.issues)}`
  );

  const byAction = new Map(res.refs.map((r) => [r.action || r.id, r]));
  assert.equal(byAction.get('save')?.label, 'Save Changes');
  assert.equal(byAction.get('save')?.missingAccessibleName, false);
  assert.equal(byAction.get('toggle')?.label, 'Toggle');
  assert.equal(byAction.get('toggle')?.missingAccessibleName, false);
  assert.equal(byAction.get('selfCloseChild')?.label, 'Apply Filter');
  assert.equal(byAction.get('prefixTag')?.label, 'Confirm');
  // Outer interactive div still lets nested <button> be extracted
  assert.equal(byAction.get('innerBtn')?.label, 'Delete');
});

test('AUD-575: disabled detection uses HTML attribute tokenization without false positives', () => {
  const html = `
    <button id="ariaFalse" aria-disabled="false">Enabled Aria</button>
    <button id="ariaTrue" aria-disabled="true">Disabled Aria</button>
    <button id="cssClass" class="btn is-disabled">CSS Only</button>
    <button id="dataAttr" data-disabled="0">Data Attr</button>
    <button id="labelWord" aria-label="Show disabled items">Items</button>
    <a id="unquotedHref" href=/items/disabled>Archived</a>
    <button id="realBool" disabled>Real Disabled</button>
    <button id="realVal" disabled="disabled">Explicit Disabled</button>
  `;
  const res = extractCompactInteractiveRefTree(html);
  const byId = new Map(res.refs.map((r) => [r.id, r]));

  assert.equal(byId.get('ariaFalse')?.disabled, false);
  assert.equal(byId.get('ariaTrue')?.disabled, true);
  assert.equal(byId.get('cssClass')?.disabled, false);
  assert.equal(byId.get('dataAttr')?.disabled, false);
  assert.equal(byId.get('labelWord')?.disabled, false);
  assert.equal(byId.get('unquotedHref')?.disabled, false);
  assert.equal(byId.get('realBool')?.disabled, true);
  assert.equal(byId.get('realVal')?.disabled, true);

  // diffInteractiveSnapshots must not report bogus disabled change when class/aria-disabled="false" toggles
  const before = extractCompactInteractiveRefTree('<button id="x" class="btn">Run</button>').refs;
  const after = extractCompactInteractiveRefTree('<button id="x" class="btn is-disabled" aria-disabled="false">Run</button>').refs;
  const delta = diffInteractiveSnapshots(before, after);
  assert.equal(delta.changed.length, 0);
});

test('AUD-577: diffInteractiveSnapshots detects agent-browser name changes and ingest normalizes label', async () => {
  const before = [{ ref: '@e1', role: 'button', name: 'Save' }];
  const after = [{ ref: '@e1', role: 'button', name: 'Saved' }];
  const delta = diffInteractiveSnapshots(before, after);
  assert.equal(delta.added.length, 0);
  assert.equal(delta.removed.length, 0);
  assert.equal(delta.changed.length, 1);
  assert.equal(delta.changed[0].before.name, 'Save');
  assert.equal(delta.changed[0].after.name, 'Saved');

  // Unchanged name produces empty diff even when comparing raw name against normalized label+name
  const sameDelta = diffInteractiveSnapshots(
    [{ ref: '@e1', role: 'button', name: 'Save' }],
    [{ ref: '@e1', role: 'button', name: 'Save', label: 'Save' }]
  );
  assert.equal(sameDelta.changed.length, 0);

  // Ingest via agent-browser populates label from name while handling null name/label cleanly
  const auditRes = await runWebappDogfoodAudit({
    target: 'https://example.com/app',
    useAgentBrowser: true,
    fetchImpl: async () => ({ ok: true, status: 200, url: 'https://example.com/app', body: { cancel: async () => {} } }),
    spawnSyncImpl: (_bin, args) => {
      if (args?.[0] === '--version') return { status: 0, stdout: '1.0.0' };
      if (args?.includes('snapshot')) {
        return {
          status: 0,
          stdout: JSON.stringify({
            refs: [
              { ref: '@e1', role: 'button', name: 'Deploy' },
              { ref: '@e2', role: 'button', name: null },
              { ref: '@e3', role: 'button', label: null, name: 'Save' },
            ],
          }),
        };
      }
      return { status: 0, stdout: '' };
    },
  });
  assert.equal(auditRes.ok, true);
  assert.equal(auditRes.engine, 'agent-browser');
  assert.equal(auditRes.refs[0].name, 'Deploy');
  assert.equal(auditRes.refs[0].label, 'Deploy');
  assert.equal(auditRes.refs[1].label, undefined, 'name: null must not be coerced to label: "null"');
  assert.equal(auditRes.refs[2].label, 'Save', 'label: null with non-null name must normalize label from name');

  // Parity with diffInteractiveSnapshots when comparing raw name:null / label:null baseline vs ingested refs
  const parityDelta = diffInteractiveSnapshots(
    [
      { ref: '@e1', role: 'button', name: 'Deploy' },
      { ref: '@e2', role: 'button', name: null },
      { ref: '@e3', role: 'button', label: null, name: 'Save' },
    ],
    auditRes.refs
  );
  assert.equal(parityDelta.added.length, 0);
  assert.equal(parityDelta.removed.length, 0);
  assert.equal(parityDelta.changed.length, 0);
});

test('AUD-580: isAllowedDogfoodUrl blocks AWS EC2 IMDS FQDN and cloud metadata subdomains', async () => {
  const blockedUrls = [
    'http://instance-data.ec2.internal/latest/meta-data/',
    'http://instance-data.ec2.internal./latest/meta-data/',
    'http://sub.instance-data.ec2.internal/',
    'http://sub.metadata.azure.com/metadata/instance',
    'http://sub.metadata.tencentyun.com/latest/meta-data/',
  ];
  for (const url of blockedUrls) {
    assert.equal(isAllowedDogfoodUrl(url), false, `Must block metadata URL: ${url}`);
    const res = await runWebappDogfoodAudit({ target: url, useAgentBrowser: false });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'blocked_target_url');
  }

  // Redirect to instance-data.ec2.internal is also blocked before agent-browser open
  let openCalled = false;
  const redirRes = await runWebappDogfoodAudit({
    target: 'https://example.com/redir',
    useAgentBrowser: true,
    spawnSyncImpl: (_bin, args) => {
      if (args?.includes('open')) openCalled = true;
      return { status: 0, stdout: '1.0.0' };
    },
    fetchImpl: async () => ({
      ok: false,
      status: 302,
      headers: { get: (k) => (k.toLowerCase() === 'location' ? 'http://instance-data.ec2.internal/latest/meta-data/' : '') },
      body: { cancel: async () => {} },
    }),
  });
  assert.equal(redirRes.ok, false);
  assert.equal(redirRes.error, 'blocked_target_url');
  assert.equal(openCalled, false);
});

test('AUD-579: agent-browser redirect SSRF pre-flight fails closed when fetchImpl is unavailable', async () => {
  let openCalled = false;
  const res = await runWebappDogfoodAudit({
    target: 'https://attacker.test/redir',
    useAgentBrowser: true,
    fetchImpl: null,
    spawnSyncImpl: (_bin, args) => {
      if (args?.[0] === '--version') return { status: 0, stdout: '1.0.0' };
      if (args?.includes('open')) openCalled = true;
      return { status: 0, stdout: JSON.stringify({ refs: [] }) };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'fetch_unavailable');
  assert.equal(res.engine, 'none');
  assert.equal(openCalled, false, 'agent-browser open must never be invoked when fetchImpl is unavailable');
});

test('AUD-578: agent-browser rejects error/malformed JSON envelopes and handles undefined/throwing spawnSyncImpl safely', async () => {
  const okFetch = async () => ({
    ok: true,
    status: 200,
    url: 'https://example.com/app',
    body: { cancel: async () => {} },
    text: async () => '<button id="fb">Fallback</button>',
  });

  // 1. Error/malformed JSON envelopes must NOT return ok: true
  const badPayloads = [
    JSON.stringify({ ok: false, error: 'page crashed' }),
    JSON.stringify({ ok: false, refs: [] }),
    JSON.stringify({ error: { message: 'target closed' } }),
    JSON.stringify({}),
    JSON.stringify(null),
    JSON.stringify('unexpected string'),
    JSON.stringify({ refs: 'not-an-array' }),
  ];
  for (const stdout of badPayloads) {
    const res = await runWebappDogfoodAudit({
      target: 'https://example.com/app',
      useAgentBrowser: true,
      fetchImpl: okFetch,
      spawnSyncImpl: (_bin, args) => {
        if (args?.[0] === '--version') return { status: 0, stdout: '1.0.0' };
        if (args?.includes('snapshot')) return { status: 0, stdout };
        return { status: 0, stdout: '' };
      },
    });
    assert.equal(res.ok, false, `Must reject malformed/error snapshot payload: ${stdout}`);
    assert.equal(res.engine, 'agent-browser');
    assert.equal(
      res.issues.some((i) => i.ruleId === 'agent-browser-snapshot-failed' && i.severity === 'high'),
      true,
      `Expected high-severity agent-browser-snapshot-failed for payload: ${stdout}`
    );
  }

  // 2. Undefined returns from spawnSyncImpl must not throw TypeError
  assert.deepEqual(detectAgentBrowserCli(() => undefined), { installed: false, version: '' });

  const undefSnap = await runWebappDogfoodAudit({
    target: 'https://example.com/app',
    useAgentBrowser: true,
    fetchImpl: okFetch,
    spawnSyncImpl: (_bin, args) => {
      if (args?.[0] === '--version') return { status: 0, stdout: '1.0.0' };
      if (args?.includes('open')) return { status: 0, stdout: '' };
      if (args?.includes('snapshot')) return undefined;
      if (args?.includes('errors')) return undefined;
      return undefined;
    },
  });
  assert.equal(undefSnap.ok, false);
  assert.equal(undefSnap.engine, 'agent-browser');
  assert.equal(undefSnap.issues.some((i) => i.ruleId === 'agent-browser-snapshot-failed'), true);

  const undefOpen = await runWebappDogfoodAudit({
    target: 'https://example.com/app',
    useAgentBrowser: true,
    fetchImpl: okFetch,
    spawnSyncImpl: (_bin, args) => {
      if (args?.[0] === '--version') return { status: 0, stdout: '1.0.0' };
      return undefined;
    },
  });
  assert.equal(undefOpen.ok, true);
  assert.equal(undefOpen.engine, 'builtin-static-dom');

  // 3. Throwing spawnSyncImpl on open or snapshot resolves to structured failure (never rejects unhandled)
  const throwOnOpen = await runWebappDogfoodAudit({
    target: 'https://example.com/app',
    useAgentBrowser: true,
    fetchImpl: okFetch,
    spawnSyncImpl: (_bin, args) => {
      if (args?.[0] === '--version') return { status: 0, stdout: '1.0.0' };
      if (args?.includes('open')) throw new Error('spawn EACCES');
      return { status: 0, stdout: '' };
    },
  });
  assert.equal(throwOnOpen.ok, false);
  assert.equal(throwOnOpen.error, 'agent_browser_exec_failed');
  assert.match(String(throwOnOpen.detail || ''), /spawn EACCES/);

  const throwOnSnap = await runWebappDogfoodAudit({
    target: 'https://example.com/app',
    useAgentBrowser: true,
    fetchImpl: okFetch,
    spawnSyncImpl: (_bin, args) => {
      if (args?.[0] === '--version') return { status: 0, stdout: '1.0.0' };
      if (args?.includes('open')) return { status: 0, stdout: '' };
      if (args?.includes('snapshot')) throw new Error('ETIMEDOUT');
      return { status: 0, stdout: '' };
    },
  });
  assert.equal(throwOnSnap.ok, false);
  assert.equal(throwOnSnap.engine, 'agent-browser');
  assert.equal(throwOnSnap.issues.some((i) => i.ruleId === 'agent-browser-snapshot-failed'), true);
});
