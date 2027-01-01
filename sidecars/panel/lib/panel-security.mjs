/**
 * @file panel-security.mjs
 * @description Loopback host/origin/workspace validation, HTTP middleware, and parent/LS watchdog.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import net from 'node:net';
import { resolve } from 'node:path';

export const BLOCKED_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const UNSAFE_JSON_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const activeSidecarRequestAls = new AsyncLocalStorage();

export function getActiveSidecarRequest() {
  return activeSidecarRequestAls.getStore() || null;
}

export function isValidSidecarToken(provided = '', expected = '') {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const p = provided.trim();
  const e = expected.trim();
  if (!p || !e) return false;
  const a = Buffer.from(p, 'utf8');
  const b = Buffer.from(e, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function isAllowedLoopbackEndpoint(rawUrl = '') {
  if (typeof rawUrl !== 'string' || /[\x00-\x1f\x7f]/.test(rawUrl)) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 256) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password || u.search || u.hash) return false;
    const host = String(u.hostname || '').toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isSafeCreatableFolderPath(rawPath = '') {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512 || trimmed.startsWith('-')) return false;
  if (/^[\\/]{2}/.test(trimmed)) return false;
  if (/^[A-Za-z]:(?![\\/])/.test(trimmed)) return false;
  if (/[\r\n\0<>|"?*:]/.test(trimmed.replace(/^[A-Za-z]:/, ''))) return false;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.some((p) => p === '..')) return false;
  return true;
}

export function isValidWorkspaceDir(dir = '') {
  if (typeof dir !== 'string') return false;
  const trimmed = dir.trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes('\0') || trimmed.startsWith('-')) {
    return false;
  }
  if (/^[\\/]{2}/.test(trimmed)) return false;
  if (/^[A-Za-z]:(?![\\/])/.test(trimmed)) return false;
  try {
    const resolved = resolve(trimmed);
    if (/^[\\/]{2}/.test(resolved)) return false;
    return existsSync(resolved) && statSync(resolved).isDirectory();
  } catch {
    return false;
  }
}

function isValidPortStr(portStr = '') {
  if (!/^\d{1,5}$/.test(portStr)) return false;
  const n = Number(portStr);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

export function isAllowedLoopbackHost(hostHeader = '') {
  if (typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || trimmed.length > 128) return false;
  let hostname = trimmed;
  if (trimmed.startsWith('[')) {
    const closing = trimmed.indexOf(']');
    if (closing === -1) return false;
    const after = trimmed.slice(closing + 1);
    if (after !== '' && (!after.startsWith(':') || !isValidPortStr(after.slice(1)))) {
      return false;
    }
    hostname = trimmed.slice(1, closing);
  } else {
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      const portStr = trimmed.slice(colonIdx + 1);
      if (!isValidPortStr(portStr)) return false;
      hostname = trimmed.slice(0, colonIdx);
    }
  }
  hostname = hostname.replace(/\.$/, '');
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

function parseHostPortHeader(rawHost) {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || trimmed.length > 128) return null;
  if (trimmed.startsWith('[')) {
    const closing = trimmed.indexOf(']');
    if (closing === -1) return null;
    const after = trimmed.slice(closing + 1);
    if (!after) return { port: '' };
    const m = /^:(\d{1,5})$/.exec(after);
    return m && isValidPortStr(m[1]) ? { port: m[1] } : null;
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) return { port: '' };
  const portStr = trimmed.slice(colonIdx + 1);
  return isValidPortStr(portStr) ? { port: portStr } : null;
}

function resolveExpectedSidecarToken(options = {}) {
  if (typeof options.expectedToken === 'string') return options.expectedToken.trim();
  return String(process.env.SIDECAR_TOKEN || process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '').trim();
}

export function validateRequestOrigin(req, options = {}) {
  if (!req || typeof req !== 'object') return false;
  const headers = req.headers || {};
  const getHdr = (name) => {
    const target = String(name || '').toLowerCase();
    if (typeof headers.get === 'function') return headers.get(name) ?? headers.get(target);
    if (headers[target] !== undefined) return headers[target];
    if (headers[name] !== undefined) return headers[name];
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) return v;
    }
    return undefined;
  };

  const method = String(req.method || '').trim().toUpperCase();
  if (!method) return false;
  const isReadMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  if (isReadMethod && !options.enforceGetOrigin) {
    return true;
  }

  const rawPanelHdr = getHdr('x-router-panel');
  const panelHdrStr = rawPanelHdr === undefined || rawPanelHdr === null ? '' : String(rawPanelHdr).trim();
  if (panelHdrStr !== '' && panelHdrStr !== 'antigravity-v38' && panelHdrStr !== 'antigravity-v37') {
    return false;
  }
  const hasValidPanelHdr = panelHdrStr === 'antigravity-v38' || panelHdrStr === 'antigravity-v37';
  const secFetchSite = String(getHdr('sec-fetch-site') || '').trim().toLowerCase();
  const expectedToken = resolveExpectedSidecarToken(options);
  const rawAuthHdr = getHdr('authorization');
  const bearerToken = rawAuthHdr !== undefined && rawAuthHdr !== null
    ? String(rawAuthHdr).trim().replace(/^Bearer\s+/i, '')
    : '';
  let queryToken = '';
  if (typeof req.url === 'string' && req.url.includes('token=')) {
    try {
      queryToken = String(new URL(req.url, 'http://127.0.0.1').searchParams.get('token') || '').trim();
    } catch {}
  }
  const providedToken = String(
    getHdr('x-sidecar-token') ||
    getHdr('x-antigravity-token') ||
    bearerToken ||
    queryToken ||
    ''
  ).trim();
  if (providedToken && expectedToken && !isValidSidecarToken(providedToken, expectedToken)) {
    return false;
  }
  const hasValidToken = Boolean(expectedToken && providedToken && isValidSidecarToken(providedToken, expectedToken));
  const requireToken = Boolean(expectedToken && !options.allowAuthCodeExchange);
  const isMutatingOrUnknown = !isReadMethod;
  if (requireToken && (isMutatingOrUnknown || options.enforceGetOrigin) && !hasValidToken) {
    return false;
  }
  const hasSidecarAuth = Boolean(hasValidToken || secFetchSite === 'same-origin');

  const isWebviewScheme = (proto) =>
    proto === 'vscode-webview:' ||
    proto === 'vscode-file:' ||
    proto === 'tauri:' ||
    proto === 'antigravity:' ||
    proto === 'antigravity-panel:' ||
    proto === 'app:' ||
    proto === 'electron:' ||
    proto === 'file:';

  const rawHostHdr = getHdr('host');
  const hasRawHostHdr = rawHostHdr !== undefined && rawHostHdr !== null && String(rawHostHdr).trim() !== '';
  const hostPortInfo = parseHostPortHeader(rawHostHdr);
  const isMatchingLoopbackPort = (u) => {
    if (!hostPortInfo) return !hasRawHostHdr;
    const reqPort = u.port || (u.protocol === 'https:' ? '443' : '80');
    if (hostPortInfo.port) return reqPort === hostPortInfo.port;
    return !u.port || u.port === '80' || u.port === '443';
  };

  const isLoopbackHttpUrl = (raw) => {
    try {
      const u = new URL(String(raw));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      const h = u.hostname.toLowerCase();
      return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    } catch {
      return false;
    }
  };

  const rawOrigin = getHdr('origin');
  if (rawOrigin === undefined || rawOrigin === null || rawOrigin === '') {
    const rawReferer = getHdr('referer');
    if (!rawReferer) {
      if (isMutatingOrUnknown) return hasValidPanelHdr || hasSidecarAuth;
      if (secFetchSite === 'cross-site' && !hasValidPanelHdr && !hasSidecarAuth) return false;
      if (options.enforceGetOrigin && secFetchSite === 'same-site' && !hasValidPanelHdr && !hasSidecarAuth) return false;
      return true;
    }
    try {
      const refUrl = new URL(String(rawReferer));
      if (isWebviewScheme(refUrl.protocol) || (isLoopbackHttpUrl(rawReferer) && isMatchingLoopbackPort(refUrl))) {
        if (isMutatingOrUnknown) return hasValidPanelHdr || hasSidecarAuth;
        if (secFetchSite === 'cross-site' && !hasValidPanelHdr && !hasSidecarAuth) return false;
        if (options.enforceGetOrigin && secFetchSite === 'same-site' && !hasValidPanelHdr && !hasSidecarAuth) return false;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  const originStr = String(rawOrigin).trim();
  if (!originStr) return false;
  if (originStr.toLowerCase() === 'null') {
    return (isMutatingOrUnknown || options.enforceGetOrigin) ? (hasValidPanelHdr || hasSidecarAuth) : true;
  }
  try {
    const u = new URL(originStr);
    if (isWebviewScheme(u.protocol)) {
      return isMutatingOrUnknown ? (hasValidPanelHdr || hasSidecarAuth) : true;
    }
    if (isLoopbackHttpUrl(originStr) && isMatchingLoopbackPort(u)) {
      return isMutatingOrUnknown ? (hasValidPanelHdr || hasSidecarAuth) : true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function attachSidecarSecurityMiddleware(server, options = {}) {
  if (!server || typeof server.listeners !== 'function' || typeof server.on !== 'function') {
    return server;
  }
  const maxBodyBytes = Math.max(1024, Number(options.maxBodyBytes) || 1024 * 1024);
  const origListeners = server.listeners('request').slice();
  server.removeAllListeners('request');

  server.on('request', (req, res) => {
    const rawHost = req.headers?.host;
    const fwdHost = req.headers?.['x-forwarded-host'];
    const hostOk = typeof rawHost === 'string' && isAllowedLoopbackHost(rawHost);
    const fwdOk = fwdHost === undefined || isAllowedLoopbackHost(String(fwdHost));
    if (!hostOk || !fwdOk) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden host' }));
      return;
    }

    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid URL' }));
      return;
    }

    const isApiRoute = pathname.startsWith('/api/') || pathname.startsWith('/_sidecar/');
    const isExchangeAuth = pathname === '/api/project-graph/exchange-auth';
    if (!validateRequestOrigin(req, {
      enforceGetOrigin: isApiRoute,
      expectedToken: options.expectedToken,
      allowAuthCodeExchange: isExchangeAuth,
    })) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden origin' }));
      return;
    }
    const sidecarToken = resolveExpectedSidecarToken(options);
    if (isExchangeAuth && req.method === 'POST' && sidecarToken && !req.headers?.['x-sidecar-token']) {
      req.headers['x-sidecar-token'] = sidecarToken;
    }

    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      (pathname === '/' || pathname === '/graph') &&
      typeof options.resolveCachedHtml === 'function'
    ) {
      let cachedHtml = null;
      try {
        cachedHtml = options.resolveCachedHtml(pathname, req);
      } catch {
        cachedHtml = null;
      }
      if (cachedHtml && cachedHtml.etag && cachedHtml.htmlBuf) {
        const baseHeaders = {
          ...(cachedHtml.headers || {}),
          ETag: cachedHtml.etag,
          Vary: 'Accept-Encoding',
        };
        const rawInm = typeof req.headers?.['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : '';
        if (rawInm) {
          const tags = rawInm.split(',').map((t) => t.trim());
          if (tags.includes('*') || tags.includes(cachedHtml.etag)) {
            res.writeHead(304, baseHeaders);
            res.end();
            return;
          }
        }
        const acceptEncoding = String(req.headers?.['accept-encoding'] || '').toLowerCase();
        if (cachedHtml.gzipBuf && /\bgzip\b(?!\s*;\s*q=0(?:\.0+)?(?:\s*,|\s*$))/.test(acceptEncoding)) {
          res.writeHead(200, {
            ...baseHeaders,
            'Content-Encoding': 'gzip',
            'Content-Length': String(cachedHtml.gzipBuf.length),
          });
          res.end(req.method === 'HEAD' ? undefined : cachedHtml.gzipBuf);
          return;
        }
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Length': String(cachedHtml.htmlBuf.length),
        });
        res.end(req.method === 'HEAD' ? undefined : cachedHtml.htmlBuf);
        return;
      }
    }

    const routeMaxBytes = (
      options.routeMaxBodyBytes &&
      typeof options.routeMaxBodyBytes === 'object' &&
      Object.hasOwn(options.routeMaxBodyBytes, pathname)
    )
      ? Math.max(1024, Number(options.routeMaxBodyBytes[pathname]) || maxBodyBytes)
      : maxBodyBytes;

    const contentLength = Number(req.headers?.['content-length']);
    if (Number.isFinite(contentLength) && contentLength > routeMaxBytes) {
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
      res.end(JSON.stringify({ ok: false, error: 'Payload Too Large' }));
      try { req.destroy(); } catch {}
      return;
    }

    let receivedBytes = 0;
    let payloadRejected = false;
    const isJsonWrite = isApiRoute && (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH');
    const bodyChunks = isJsonWrite ? [] : null;
    const origEmit = req.emit.bind(req);
    req.emit = function guardedEmit(event, ...args) {
      if (payloadRejected) {
        if (event === 'data' || event === 'end' || event === 'readable') return false;
        return origEmit(event, ...args);
      }
      if (event === 'data' && args[0] !== undefined) {
        const chunkBuf = Buffer.isBuffer(args[0])
          ? args[0]
          : ArrayBuffer.isView(args[0])
            ? Buffer.from(args[0].buffer, args[0].byteOffset, args[0].byteLength)
            : Buffer.from(String(args[0]), 'utf8');
        receivedBytes += chunkBuf.length;
        if (receivedBytes > routeMaxBytes) {
          payloadRejected = true;
          if (bodyChunks) bodyChunks.length = 0;
          if (!res.headersSent) {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
            res.end(JSON.stringify({ ok: false, error: 'Payload Too Large' }));
          }
          try { req.destroy(); } catch {}
          return false;
        }
        if (bodyChunks) bodyChunks.push(chunkBuf);
      } else if (event === 'end' && bodyChunks && receivedBytes > 0) {
        try {
          const parsed = JSON.parse(Buffer.concat(bodyChunks).toString('utf8'), (key, value) => {
            if (UNSAFE_JSON_PROTO_KEYS.has(key)) {
              throw new Error('Unsafe JSON payload');
            }
            return value;
          });
          bodyChunks.length = 0;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Unsafe JSON payload');
          }
        } catch {
          payloadRejected = true;
          bodyChunks.length = 0;
          const destroyReq = () => {
            try { if (!req.destroyed) req.destroy(); } catch {}
          };
          if (!res.headersSent) {
            res.once('finish', destroyReq);
            res.once('close', destroyReq);
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Invalid JSON payload' }));
          } else if (res.writableFinished || res.destroyed) {
            destroyReq();
          } else {
            res.once('finish', destroyReq);
            res.once('close', destroyReq);
          }
          return false;
        }
      }
      if (event === 'end') {
        return activeSidecarRequestAls.run(req, () => origEmit(event, ...args));
      }
      return origEmit(event, ...args);
    };

    activeSidecarRequestAls.run(req, () => {
      for (const listener of origListeners) {
        listener.call(server, req, res);
      }
    });
  });

  return server;
}

export function parseLoopbackHostPort(rawAddress = '') {
  if (typeof rawAddress !== 'string') return null;
  const trimmed = rawAddress.trim();
  if (!trimmed || trimmed.length > 256 || trimmed.includes('\0')) return null;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const u = new URL(withScheme);
    let host = String(u.hostname || '').toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return null;
    let port = Number(u.port);
    if (!u.port) {
      const authorityMatch = withScheme.match(/^[a-z][a-z0-9+.-]*:\/\/(?:\[[^\]]+\]|[^/?#:@]+):(\d+)(?:[/?#]|$)/i);
      if (authorityMatch) {
        port = Number(authorityMatch[1]);
      }
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  } catch {
    return null;
  }
}

export function probeLoopbackTcpPort(host, port, timeoutMs = 1500) {
  return new Promise((resolveProbe) => {
    let settled = false;
    let socket = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (socket) {
        try { socket.destroy(); } catch {}
      }
      resolveProbe(ok);
    };
    try {
      socket = net.createConnection({ host, port });
      socket.setTimeout(Math.max(200, Number(timeoutMs) || 1500));
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
    } catch {
      finish(false);
    }
  });
}

export function startSidecarHostWatchdog({
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '',
  initialPpid = process.ppid,
  getCurrentPpidFn = () => process.ppid,
  isPidAliveFn = isPidAlive,
  probeTcpFn = probeLoopbackTcpPort,
  intervalMs = 8000,
  probeTimeoutMs = 1500,
  maxConsecutiveFailures = 2,
  neverReachableFailures = null,
  parentFailThreshold = 1,
  eventLoopLagGraceMs = 1500,
  maxConsecutiveLagSkips = 3,
  nowFn = () => Date.now(),
  getEventLoopLagMsFn = null,
  warmupDelayMs = 500,
  onHostLost = () => {},
} = {}) {
  const endpoint = parseLoopbackHostPort(lsAddress);
  const pollMs = Math.max(250, Number(intervalMs) || 8000);
  const safeProbeTimeoutMs = Math.max(200, Number(probeTimeoutMs) || 1500);
  const failLimit = Math.max(1, Math.floor(Number(maxConsecutiveFailures) || 2));
  const parsedNeverReachable = Number(neverReachableFailures);
  const safeNeverReachableFailures =
    neverReachableFailures !== null
    && neverReachableFailures !== undefined
    && typeof neverReachableFailures !== 'boolean'
    && Number.isFinite(parsedNeverReachable)
    && parsedNeverReachable >= 1
      ? Math.floor(parsedNeverReachable)
      : Math.max(failLimit, 3);
  const parsedParentFail = Number(parentFailThreshold);
  const safeParentFailThreshold =
    parentFailThreshold !== null
    && parentFailThreshold !== undefined
    && typeof parentFailThreshold !== 'boolean'
    && Number.isFinite(parsedParentFail)
    && parsedParentFail >= 1
      ? Math.floor(parsedParentFail)
      : 1;
  const parsedLagGrace =
    eventLoopLagGraceMs === null || eventLoopLagGraceMs === undefined || typeof eventLoopLagGraceMs === 'boolean'
      ? 1500
      : Number(eventLoopLagGraceMs);
  const safeLagGraceMs = Number.isFinite(parsedLagGrace) ? Math.max(0, parsedLagGrace) : 1500;
  const parsedMaxLagSkips =
    maxConsecutiveLagSkips === null || maxConsecutiveLagSkips === undefined || typeof maxConsecutiveLagSkips === 'boolean'
      ? 3
      : Number(maxConsecutiveLagSkips);
  const safeMaxLagSkips = Number.isFinite(parsedMaxLagSkips) ? Math.max(0, Math.floor(parsedMaxLagSkips)) : 3;
  const readNowMs = () => {
    if (typeof nowFn === 'function') {
      try {
        const v = Number(nowFn());
        if (Number.isFinite(v)) return v;
      } catch {}
    }
    return Date.now();
  };
  const toNonNegMs = (val) => {
    if (typeof val !== 'number' && (typeof val !== 'string' || !val.trim())) return 0;
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };

  let stopped = false;
  let inFlight = false;
  let lsEverReachable = false;
  let lsFailures = 0;
  let parentFailures = 0;
  let lsLagSkips = 0;
  let timer = null;
  let warmupTimer = null;
  let expectedNextTickAt = 0;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (warmupTimer) {
      clearTimeout(warmupTimer);
      warmupTimer = null;
    }
  };

  const buildHostLostMeta = (reason, failures, curPpid, lagMs) => ({
    reason,
    failures,
    parentFailures,
    lsFailures,
    lsLagSkips,
    lsEverReachable,
    initialPpid,
    curPpid,
    lagMs,
    endpoint,
    lsAddress: String(lsAddress || ''),
  });

  const checkOnce = async (checkOpts = {}) => {
    if (stopped || inFlight) return { alive: !stopped, skipped: true };

    const opts = checkOpts && typeof checkOpts === 'object' ? checkOpts : {};
    const explicitLagMs = toNonNegMs(opts.lagMs);
    const intervalDriftMs = toNonNegMs(opts._intervalDriftMs);

    let curPpid = initialPpid;
    if (Number.isInteger(initialPpid) && initialPpid > 1) {
      try {
        curPpid = getCurrentPpidFn();
      } catch {}
      let pidAlive = false;
      try {
        pidAlive = Boolean(isPidAliveFn(initialPpid));
      } catch {
        pidAlive = false;
      }
      if (curPpid !== initialPpid || !pidAlive) {
        parentFailures += 1;
        if (parentFailures >= safeParentFailThreshold) {
          const meta = buildHostLostMeta('parent_dead', parentFailures, curPpid, 0);
          stop();
          try { onHostLost('parent_dead', meta); } catch {}
          return { alive: false, reason: 'parent_dead', failures: parentFailures, meta };
        }
        return { alive: true, reason: 'parent_probe_retry', failures: parentFailures };
      }
      parentFailures = 0;
    }

    if (!endpoint) {
      return { alive: true, reason: 'no_ls_endpoint' };
    }

    inFlight = true;
    let reachable = false;
    const probeStartedAt = readNowMs();
    try {
      reachable = Boolean(await probeTcpFn(endpoint.host, endpoint.port, safeProbeTimeoutMs));
    } catch {
      reachable = false;
    } finally {
      inFlight = false;
    }
    const probeElapsedMs = Math.max(0, readNowMs() - probeStartedAt);
    const probeOvershootMs = Math.max(0, probeElapsedMs - safeProbeTimeoutMs);

    if (stopped) return { alive: false, skipped: true };

    if (reachable) {
      lsEverReachable = true;
      lsFailures = 0;
      lsLagSkips = 0;
      return { alive: true, reason: 'ls_tcp_ok' };
    }

    let injectedLagMs = 0;
    if (typeof getEventLoopLagMsFn === 'function') {
      try {
        injectedLagMs = toNonNegMs(getEventLoopLagMsFn());
      } catch {}
    }
    const lagMs = Math.max(explicitLagMs, injectedLagMs, intervalDriftMs, probeOvershootMs);

    if (safeLagGraceMs > 0 && lagMs >= safeLagGraceMs && lsLagSkips < safeMaxLagSkips) {
      lsLagSkips += 1;
      return {
        alive: true,
        reason: 'ls_probe_lag_skip',
        lagMs,
        failures: lsFailures,
        lagSkips: lsLagSkips,
      };
    }

    lsLagSkips = 0;
    lsFailures += 1;
    const threshold = lsEverReachable ? failLimit : safeNeverReachableFailures;
    if (lsFailures >= threshold) {
      const meta = buildHostLostMeta('ls_unreachable', lsFailures, curPpid, lagMs);
      stop();
      try { onHostLost('ls_unreachable', meta); } catch {}
      return { alive: false, reason: 'ls_unreachable', failures: lsFailures, meta };
    }

    return { alive: true, reason: 'ls_probe_retry', failures: lsFailures };
  };

  expectedNextTickAt = readNowMs() + pollMs;
  timer = setInterval(() => {
    const tickNow = readNowMs();
    const driftMs = expectedNextTickAt > 0 ? Math.max(0, tickNow - expectedNextTickAt) : 0;
    expectedNextTickAt = tickNow + pollMs;
    void checkOnce({ _intervalDriftMs: driftMs });
  }, pollMs);
  if (typeof timer.unref === 'function') timer.unref();

  if (warmupDelayMs >= 0) {
    warmupTimer = setTimeout(() => {
      warmupTimer = null;
      void checkOnce();
    }, Math.max(0, Number(warmupDelayMs) || 0));
    if (typeof warmupTimer.unref === 'function') warmupTimer.unref();
  }

  return {
    stop,
    checkOnce,
    getState: () => ({ stopped, lsEverReachable, lsFailures, parentFailures, lsLagSkips, endpoint }),
  };
}
