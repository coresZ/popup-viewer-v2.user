// X（x.com）GraphQL 网络层 —— 运行在页面上下文，用当前登录会话读取帖子与评论。
//
// 机制移植自本地 peek 项目（MIT，Copyright (c) 2026 xuntianx，
// https://github.com/DoraRabbitYan/peek ，版本 0.8.10）的 extension/page-bridge.js：
//   - document 生命周期内补丁 fetch / XMLHttpRequest，捕获 X 自己请求里的鉴权头与 TweetDetail 模板
//   - 从页面 webpack runtime 动态发现 GraphQL operation（queryId / featureSwitches / fieldToggles），不硬编码
//   - 端点 /i/api/graphql/{queryId}/{operationName}，读操作 GET、写操作 POST
// 用户脚本无需 peek 的 MAIN world + postMessage 桥（那是扩展隔离世界的产物），故此处为直接调用。
//
// 安全约束：鉴权头只留在内存，不写存储、不打日志（captureState 也只回掩码后的状态）。

import { logger } from '../utils/logger.js';

const GRAPHQL_PATH = /\/graphql\/([^/]+)\/([^/?#]+)/;
// 翻译走 REST（不是 GraphQL），路径形态很怪，故优先复用捕获到的模板
const TRANSLATION_PATH = /\/translation\/service\/translateTweet(?:\.json)?(?:[?#]|$)/;
// 只记这几个鉴权头，避免把整站请求头都存下来
const AUTH_HEADER_NAMES = new Set([
  'authorization',
  'x-twitter-auth-type',
  'x-twitter-active-user',
  'x-twitter-client-language',
  'x-client-uuid'
]);

const captured = {
  auth: Object.create(null),
  templates: new Map(),
  translationTemplate: null,
  bearerSource: null
};
let webpackRuntime = null;
let transactionIdFn;
let transactionIdProbedAt = 0;
const operationCache = new Map();

// 2026-11 起 X 换成 Vite/Relay 前端，不再暴露 webpack runtime：
// operation 的 queryId / 变量模板改从页面 SSR 的 dehydrated Relay 数据里取。
const relayOperations = new Map();
// 同一条帖子的 SSR 响应只取一次（分页时还要复用）
const ssrThreads = new Map();
const ssrArticles = new Map();
const SSR_CACHE_LIMIT = 12;

/** 简单 LRU 上限：整页 SSR 响应不小，别让长时间挂着的 X 标签页无限增长 */
function cacheSsr(map, key, value) {
  map.set(key, value);
  while (map.size > SSR_CACHE_LIMIT) map.delete(map.keys().next().value);
}

/** 用户脚本沙箱下的真实页面 window（TM 需 @grant unsafeWindow） */
export function pageWindow() {
  try {
    if (typeof unsafeWindow !== 'undefined' && unsafeWindow) return unsafeWindow;
  } catch (err) {
    logger.debug('[xBridge] unsafeWindow unavailable', err);
  }
  return window;
}

// ---------- 请求捕获 ----------

function normalizeHeaders(headers) {
  const out = {};
  if (!headers) return out;
  try {
    if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
      headers.forEach((value, key) => {
        out[String(key).toLowerCase()] = value;
      });
      return out;
    }
  } catch (err) {
    logger.debug('[xBridge] Headers normalize failed', err);
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0]).toLowerCase()] = pair[1];
    }
    return out;
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) out[String(key).toLowerCase()] = value;
  }
  return out;
}

function rememberRequest(win, url, method, headers, body) {
  if (!url) return;
  const absolute = String(url);
  const normalized = normalizeHeaders(headers);
  for (const name of AUTH_HEADER_NAMES) {
    const value = normalized[name];
    if (value && !captured.auth[name]) captured.auth[name] = value;
  }
  const match = absolute.match(GRAPHQL_PATH);
  if (match) {
    captured.templates.set(match[2], {
      url: absolute,
      method: String(method || 'GET').toUpperCase(),
      headers: normalized,
      body: typeof body === 'string' ? body : null
    });
  }
  if (TRANSLATION_PATH.test(absolute)) {
    captured.translationTemplate = { url: absolute, headers: normalized };
  }
}

function patchFetch(win) {
  const original = win.fetch;
  if (typeof original !== 'function' || original.__pv2Patched) return;
  const patched = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : input && input.url;
      const method = (init && init.method) || (input && input.method) || 'GET';
      const headers = (init && init.headers) || (input && input.headers);
      rememberRequest(win, url, method, headers, init && init.body);
    } catch (err) {
      logger.debug('[xBridge] fetch capture failed', err);
    }
    return Reflect.apply(original, this, [input, init]);
  };
  patched.__pv2Patched = true;
  try {
    win.fetch = patched;
  } catch (err) {
    logger.warn('[xBridge] fetch patch rejected', err);
  }
}

function patchXhr(win) {
  const XHR = win.XMLHttpRequest;
  if (!XHR || !XHR.prototype || XHR.prototype.__pv2Patched) return;
  const proto = XHR.prototype;
  const originalOpen = proto.open;
  const originalSetHeader = proto.setRequestHeader;
  const originalSend = proto.send;
  proto.open = function (method, url, ...rest) {
    try {
      this.__pv2Request = { method, url, headers: {} };
    } catch (err) {
      logger.debug('[xBridge] xhr open capture failed', err);
    }
    return Reflect.apply(originalOpen, this, [method, url, ...rest]);
  };
  proto.setRequestHeader = function (name, value) {
    try {
      if (this.__pv2Request) this.__pv2Request.headers[String(name).toLowerCase()] = value;
    } catch (err) {
      logger.debug('[xBridge] xhr header capture failed', err);
    }
    return Reflect.apply(originalSetHeader, this, [name, value]);
  };
  proto.send = function (body) {
    try {
      const req = this.__pv2Request;
      if (req) rememberRequest(win, req.url, req.method, req.headers, body);
    } catch (err) {
      logger.debug('[xBridge] xhr send capture failed', err);
    }
    // 观察失败绝不能影响 X 自己的请求
    return Reflect.apply(originalSend, this, [body === void 0 ? null : body]);
  };
  proto.__pv2Patched = true;
}

// ---------- webpack runtime 内省 ----------

function getWebpackRuntime(win) {
  if (webpackRuntime) return webpackRuntime;
  let chunkName = null;
  try {
    chunkName = Object.keys(win).find((name) => name.startsWith('webpackChunk') && Array.isArray(win[name]));
  } catch (err) {
    logger.debug('[xBridge] webpack scan failed', err);
  }
  const chunk = chunkName ? win[chunkName] : null;
  if (!chunk) return null;
  let runtime = null;
  try {
    chunk.push([[`pv2-${Date.now()}`], {}, (candidate) => {
      runtime = candidate;
    }]);
  } catch (err) {
    logger.debug('[xBridge] webpack probe failed', err);
    return null;
  }
  if (runtime && runtime.c && runtime.m) webpackRuntime = runtime;
  return webpackRuntime;
}

function deepFind(value, predicate, maxDepth = 5, seen = new Set()) {
  if (!value || typeof value !== 'object' || maxDepth < 0 || seen.has(value)) return null;
  seen.add(value);
  try {
    if (predicate(value)) return value;
  } catch (err) {
    logger.debug('[xBridge] predicate failed', err);
  }
  for (const key of Object.keys(value)) {
    let child;
    try {
      child = value[key];
    } catch (err) {
      continue;
    }
    const found = deepFind(child, predicate, maxDepth - 1, seen);
    if (found) return found;
  }
  return null;
}

/** 在两处找目标：模块缓存 → 模块工厂（先用源码字符串廉价过滤） */
function scanRuntime(runtime, sourceNeedle, predicate) {
  if (!runtime) return null;
  for (const module of Object.values(runtime.c || {})) {
    const found = deepFind(module && module.exports, predicate);
    if (found) return found;
  }
  for (const [moduleId, factory] of Object.entries(runtime.m || {})) {
    let source = '';
    try {
      source = Function.prototype.toString.call(factory);
    } catch (err) {
      continue;
    }
    if (sourceNeedle && !source.includes(sourceNeedle)) continue;
    try {
      const exports = runtime(moduleId);
      const found = deepFind(exports && (exports.exports || exports), predicate);
      if (found) return found;
    } catch (err) {
      // 部分模块依赖特定环境，忽略
    }
  }
  return null;
}

// 未命中不永久缓存：X 是懒加载 chunk，模块可能在首次查询之后才出现。
// 命中的结果永久缓存；未命中只缓存 5 秒，避免每次请求都重跑一遍 webpack 扫描。
const OPERATION_MISS_TTL_MS = 5000;

function findOperation(win, operationName) {
  const cached = operationCache.get(operationName);
  if (cached && (cached.found || Date.now() - cached.at < OPERATION_MISS_TTL_MS)) return cached.found;

  // 1) 新前端：SSR 里解析出的 Relay operation（含已展开的 feature 变量模板）
  const relay = relayOperations.get(operationName);
  if (relay) return relay;

  // 2) 旧前端：webpack 模块内省（保持原有优先级，避免用模板丢掉 feature 元数据）
  const predicate = (value) => value && value.operationName === operationName && typeof value.queryId === 'string';
  const found = scanRuntime(getWebpackRuntime(win), operationName, predicate) || null;
  if (found) {
    operationCache.set(operationName, { found, at: Date.now() });
    return found;
  }

  // 3) 已经捕获过同名请求：URL 里就带着 queryId，可直接复用
  const template = captured.templates.get(operationName);
  if (template) {
    const match = String(template.url || '').match(GRAPHQL_PATH);
    if (match) return { queryId: match[1], template, relay: true, variables: templateVariables(template) };
  }

  operationCache.set(operationName, { found: null, at: Date.now() });
  return null;
}

/** 从捕获的请求模板里恢复它当时带的 variables（GET 在 query，POST 在 JSON body） */
export function templateVariables(template) {
  if (!template) return null;
  try {
    const url = new URL(template.url || '', 'https://x.com');
    const raw = url.searchParams.get('variables');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (err) {}
  try {
    const body = JSON.parse(template.body || '');
    if (body && body.variables && typeof body.variables === 'object') return body.variables;
  } catch (err) {}
  return null;
}

/** X 的 x-client-transaction-id 签名函数（成员名 kc、arity 3），找不到不阻断请求 */
function findTransactionIdFunction(win) {
  const predicate = (value) => {
    const candidate = value && value.kc;
    return typeof candidate === 'function' && candidate.length === 3;
  };
  return scanRuntime(getWebpackRuntime(win), 'x-client-transaction-id', predicate)?.kc || null;
}

function toggleMap(items) {
  const result = {};
  for (const item of items || []) {
    if (typeof item === 'string') result[item] = true;
    else if (item && typeof item.name === 'string') result[item.name] = item.value === void 0 ? true : item.value;
  }
  return result;
}

// ---------- 请求头 ----------

function csrfToken(win) {
  try {
    return decodeURIComponent((String(win.document.cookie).match(/(?:^|;\s*)ct0=([^;]+)/) || [])[1] || '');
  } catch (err) {
    return '';
  }
}

/**
 * 兜底：直接从 webpack 模块源码里找 web 端 bearer（不硬编码，找不到就算了）。
 * 正常路径是捕获 X 自己请求里的 authorization 头。
 */
function discoverBearer(win) {
  const runtime = getWebpackRuntime(win);
  if (!runtime) return null;
  for (const factory of Object.values(runtime.m || {})) {
    let source = '';
    try {
      source = Function.prototype.toString.call(factory);
    } catch (err) {
      continue;
    }
    if (!source.includes('Bearer ')) continue;
    const match = source.match(/Bearer\s+([A-Za-z0-9%_-]{30,})/);
    if (match) return `Bearer ${match[1]}`;
  }
  return null;
}

async function requestHeaders(win, path, method, requiresCsrf) {
  const headers = { 'content-type': 'application/json' };
  headers['x-twitter-active-user'] = captured.auth['x-twitter-active-user'] || 'yes';
  headers['x-twitter-auth-type'] = captured.auth['x-twitter-auth-type'] || 'OAuth2Session';
  let authorization = captured.auth.authorization;
  if (!authorization) {
    authorization = discoverBearer(win);
    if (authorization) captured.bearerSource = 'webpack';
  } else {
    captured.bearerSource = captured.bearerSource || 'request';
  }
  if (!authorization) throw new Error('还没有捕获到 X 登录请求，请刷新 X 页面后重试');
  headers.authorization = authorization;
  for (const name of ['x-twitter-client-language', 'x-client-uuid']) {
    if (captured.auth[name]) headers[name] = captured.auth[name];
  }
  const csrf = csrfToken(win);
  if (csrf) headers['x-csrf-token'] = csrf;
  if (requiresCsrf && !csrf) throw new Error('当前 X 登录会话缺少 CSRF 信息，请刷新后重试');
  try {
    const transactionId = await resolveTransactionId(win, path, method);
    if (transactionId && !String(transactionId).startsWith('e:')) headers['x-client-transaction-id'] = transactionId;
  } catch (err) {
    // X 目前允许部分操作不带该头，保持请求可用
    logger.debug('[xBridge] transaction id unavailable', err);
  }
  return headers;
}

/**
 * 取 x-client-transaction-id。签名函数是 best-effort：
 * 找不到时**不永久放弃**（X 的 chunk 可能后加载），但最多每 5 秒重探一次，避免每次请求都重扫 webpack。
 */
async function resolveTransactionId(win, path, method) {
  if (!transactionIdFn && Date.now() - transactionIdProbedAt > OPERATION_MISS_TTL_MS) {
    transactionIdProbedAt = Date.now();
    transactionIdFn = findTransactionIdFunction(win) || null;
  }
  if (typeof transactionIdFn !== 'function') return null;
  // 旧前端的签名是 (host, path, method)；2026-11 新前端改成 (path, method)
  if (transactionIdFn.length <= 2) return transactionIdFn(path, method);
  return transactionIdFn(win.location.host, path, method);
}

async function readJson(response) {
  const json = await response.json().catch(() => null);
  const errors = (json && json.errors) || [];
  // X 会返回 HTTP 200 + errors[]，但同时带可用的 data（典型：某条引用帖已被删除）。
  // 只有拿不到 data 才算失败；否则记日志继续，由数据层按缺失字段自行降级。
  if (!response.ok || !json || !json.data) {
    const message = (errors[0] && errors[0].message) || `X 请求失败（${response.status}）`;
    throw new Error(message);
  }
  if (errors.length) {
    logger.debug(`[xBridge] ${response.status} 部分数据缺失: ${errors.map((item) => item && item.message).join('; ')}`);
  }
  return json;
}

// ---------- 业务请求 ----------

/** Relay operation 的变量模板：新 schema 把 feature 开关也当变量传，必须原样带上 */
function relayVariables(operation, variables) {
  if (!operation || !operation.relay || !operation.variables) return variables;
  const base = { ...operation.variables };
  for (const [key, value] of Object.entries(variables || {})) {
    if (key in base) base[key] = value;
  }
  // 新旧字段名迁移：TweetResultByRestId 的 tweetId → restId
  if ('tweetId' in (variables || {}) && 'restId' in base) base.restId = variables.tweetId;
  if ('restId' in (variables || {}) && 'tweetId' in base) base.tweetId = variables.restId;
  return base;
}

async function graphql(win, operationName, variables, method = 'POST', signal) {
  const operation = findOperation(win, operationName);
  if (!operation) throw new Error(`当前 X 页面尚未加载 ${operationName} 操作，请刷新页面后重试`);
  const path = `/i/api/graphql/${operation.queryId}/${operationName}`;
  const metadata = operation.metadata || {};
  const features = toggleMap(metadata.featureSwitches);
  const fieldToggles = toggleMap(metadata.fieldToggles);
  const payload = relayVariables(operation, variables);
  const headers = await requestHeaders(win, path, method, method === 'POST');
  if (method === 'GET') {
    const url = new URL(path, win.location.origin);
    url.searchParams.set('variables', JSON.stringify(payload));
    if (Object.keys(features).length) url.searchParams.set('features', JSON.stringify(features));
    if (Object.keys(fieldToggles).length) url.searchParams.set('fieldToggles', JSON.stringify(fieldToggles));
    return readJson(await win.fetch(url.toString(), { method, headers, credentials: 'include', cache: 'no-store', signal }));
  }
  const body = { variables: payload, queryId: operation.queryId };
  if (Object.keys(features).length) body.features = features;
  return readJson(
    await win.fetch(path, {
      method,
      headers,
      credentials: 'include',
      cache: 'no-store',
      body: JSON.stringify(body)
    })
  );
}

async function readArticle(win, tweetId) {
  try {
    return await graphql(
      win,
      'TweetResultByRestId',
      { tweetId: String(tweetId), withCommunity: false, includePromotedContent: false, withVoice: false },
      'GET'
    );
  } catch (primaryError) {
    // 新前端：TweetResultByRestId 的 operation 也内嵌在同一张 status 页里
    const cached = ssrArticles.get(String(tweetId));
    if (cached) return cached;
    try {
      const fetched = await readArticleFromSsr(win, tweetId);
      if (fetched) return fetched;
    } catch (err) {
      logger.debug('[xBridge] SSR article fallback failed', err);
    }
    throw primaryError;
  }
}

/** operation 发现失败时，重放捕获到的 TweetDetail 模板（只改 variables） */
async function replayTweetDetail(win, tweetId, cursor) {
  const template = captured.templates.get('TweetDetail');
  if (!template) return null;
  const url = new URL(template.url, win.location.origin);
  let variables = {};
  try {
    variables = JSON.parse(url.searchParams.get('variables') || '{}');
  } catch (err) {
    logger.debug('[xBridge] template variables unparsable', err);
  }
  variables.focalTweetId = String(tweetId);
  if (cursor) variables.cursor = cursor;
  else delete variables.cursor;
  url.searchParams.set('variables', JSON.stringify(variables));
  const headers = { ...template.headers, ...(await requestHeaders(win, url.pathname, template.method, false)) };
  return readJson(await win.fetch(url.toString(), { method: template.method, headers, credentials: 'include', cache: 'no-store' }));
}

// ---------- 新前端（Vite/Relay）的 SSR 内嵌响应 ----------
// X 2026-11 的改版把页面换成 Relay + SSR：status 页的 HTML 里直接内嵌了
// TweetDetail 的原始 JSON（还有 queryId / 变量模板）。读首屏不再依赖 webpack 内省。

/** 解出内联 <script> 里的 JS 字符串字面量（Relay 的 dehydrated value 是转义后的 JSON） */
function decodeJsString(raw) {
  const text = String(raw || '');
  try {
    return JSON.parse(`"${text}"`);
  } catch (err) {
    // JSON.parse 不接受 \x / \' 之类，走手工兜底
  }
  return text.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (match, esc) => {
    if (esc[0] === 'u' || esc[0] === 'x') return String.fromCharCode(parseInt(esc.slice(1), 16));
    switch (esc) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case '"':
        return '"';
      case '\\':
        return '\\';
      case '/':
        return '/';
      default:
        return esc;
    }
  });
}

/**
 * 遍历 HTML 里所有成功的内嵌响应（value 是转义后的 JSON）。
 * 2026-12 起 X 的 TurboStream 序列化把旧写法 kind:"Result.Ok" 换成了数字 kind:0；
 * 两种都要认，否则 status 页 SSR 里明明有 TweetDetail 数据也取不出来。
 */
function* resultOkPayloads(html) {
  const text = String(html || '');
  const re = /kind:(?:0|"Result\.Ok"),value:"((?:\\.|[^"\\])*)"/g;
  let match;
  while ((match = re.exec(text))) {
    const decoded = decodeJsString(match[1]);
    if (!decoded) continue;
    try {
      const json = JSON.parse(decoded);
      if (json && json.data) yield json;
    } catch (err) {
      // value 不一定是 JSON（日志/文本），跳过
    }
  }
}

/** 从 X 帖子页 SSR 里取出内嵌的 TweetDetail 原始响应（含原帖与首屏评论） */
export function extractThreadPayload(html) {
  for (const json of resultOkPayloads(html)) {
    const data = json.data || {};
    if (data.threaded_conversation_with_injections_v2 || data.threaded_conversation_with_injections) return json;
  }
  return null;
}

/** 从 X 帖子页 SSR 里取出内嵌的 TweetResultByRestId 响应（长贴补全用） */
export function extractTweetResultPayload(html) {
  for (const json of resultOkPayloads(html)) {
    if (json.data && json.data.tweet_result_by_rest_id) return json;
  }
  return null;
}

/** SSR 的 dehydrated Relay key 形如 `<22 位 queryId>{...variables...}` */
export function extractRelayOperation(html, operationName) {
  const text = String(html || '');
  const re = /key:"([A-Za-z0-9_-]{22})((?:\\.|[^"\\])*)",name:"([A-Za-z0-9_]+)"/g;
  let match;
  while ((match = re.exec(text))) {
    if (operationName && match[3] !== operationName) continue;
    // 少数 operation 的 key 只有 queryId（变量在请求体里），允许空模板
    const raw = String(match[2] || '').trim();
    let variables = {};
    if (raw) {
      try {
        variables = JSON.parse(decodeJsString(raw));
      } catch (err) {
        continue;
      }
    }
    if (!variables || typeof variables !== 'object') continue;
    return { queryId: match[1], variables };
  }
  return null;
}

async function fetchStatusHtml(win, tweetId) {
  const response = await win.fetch(`/i/status/${encodeURIComponent(String(tweetId))}`, {
    method: 'GET',
    headers: { accept: 'text/html' },
    credentials: 'include',
    cache: 'no-store'
  });
  if (!response.ok) return null;
  return response.text();
}

/** 首次读帖子时直接吃 SSR 内嵌响应：新前端没有 webpack，GraphQL operation 不可内省 */
async function readThreadFromSsr(win, tweetId) {
  const key = String(tweetId);
  if (ssrThreads.has(key)) return ssrThreads.get(key);
  const html = await fetchStatusHtml(win, tweetId);
  if (!html) return null;
  const payload = extractThreadPayload(html);
  if (!payload) return null;
  const operation = extractRelayOperation(html, 'TweetDetail');
  if (operation) relayOperations.set('TweetDetail', operation);
  const article = extractTweetResultPayload(html);
  if (article) cacheSsr(ssrArticles, key, article);
  cacheSsr(ssrThreads, key, payload);
  return payload;
}

async function readArticleFromSsr(win, tweetId) {
  const key = String(tweetId);
  if (ssrArticles.has(key)) return ssrArticles.get(key);
  const html = await fetchStatusHtml(win, tweetId);
  if (!html) return null;
  const payload = extractTweetResultPayload(html);
  if (payload) cacheSsr(ssrArticles, key, payload);
  return payload;
}

/** 读取帖子详情（原帖 + 首屏评论）；cursor 为分页游标 */
export async function readThread(win, tweetId, cursor) {
  const variables = {
    focalTweetId: String(tweetId),
    referrer: 'home',
    with_rux_injections: false,
    rankingMode: 'Relevance',
    includePromotedContent: true,
    withCommunity: true,
    withQuickPromoteEligibilityTweetFields: true,
    withBirdwatchNotes: true,
    withVoice: true
  };
  if (cursor) variables.cursor = cursor;
  // 新前端：没有 webpack runtime，硬走 GraphQL 会因找不到 operation 直接失败。
  // 首屏优先吃 SSR 内嵌的原始响应（不额外发 GraphQL，X 改版也能立刻打开）。
  if (!cursor && !getWebpackRuntime(win)) {
    try {
      const ssr = await readThreadFromSsr(win, tweetId);
      if (ssr) return ssr;
    } catch (err) {
      logger.debug('[xBridge] SSR thread fallback failed', err);
    }
  }
  try {
    return await graphql(win, 'TweetDetail', variables, 'GET');
  } catch (primaryError) {
    const replayed = await replayTweetDetail(win, tweetId, cursor).catch((err) => {
      logger.debug('[xBridge] template replay failed', err);
      return null;
    });
    if (replayed) return replayed;
    // 旧前端也可能只是 operation 暂时没加载：SSR 再兜一次
    if (!cursor) {
      try {
        const ssr = await readThreadFromSsr(win, tweetId);
        if (ssr) return ssr;
      } catch (err) {
        logger.debug('[xBridge] SSR thread fallback failed', err);
      }
    }
    throw primaryError;
  }
}

// ---------- 互动（点赞 / 转推 / 收藏 / 回复） ----------
// 与 peek 一致：active 表示「当前已激活」，因此要发送的是**反向**操作。
// 注意 repost 的变量名不对称（peek 实测如此）：DeleteRetweet 用 source_tweet_id，
// CreateRetweet 用 tweet_id，照抄不要「修正」。
const ACTIONS = Object.freeze({
  like: { active: 'UnfavoriteTweet', inactive: 'FavoriteTweet' },
  repost: { active: 'DeleteRetweet', inactive: 'CreateRetweet' },
  bookmark: { active: 'DeleteBookmark', inactive: 'CreateBookmark' }
});

async function toggleAction(win, action, tweetId, active) {
  const mapping = ACTIONS[action];
  if (!mapping) throw new Error('不支持的互动操作');
  const operationName = active ? mapping.active : mapping.inactive;
  const variables =
    action === 'repost' && active
      ? { source_tweet_id: String(tweetId), dark_request: false }
      : action === 'repost'
        ? { tweet_id: String(tweetId), dark_request: false }
        : { tweet_id: String(tweetId) };
  return graphql(win, operationName, variables, 'POST');
}

async function createReply(win, tweetId, text) {
  const replyText = String(text || '').trim();
  if (!replyText) throw new Error('回复内容不能为空');
  return graphql(
    win,
    'CreateTweet',
    {
      tweet_text: replyText,
      dark_request: false,
      media: { media_entities: [], possibly_sensitive: false },
      semantic_annotation_ids: [],
      disallowed_reply_options: null,
      reply: { in_reply_to_tweet_id: String(tweetId), exclude_reply_user_ids: [] }
    },
    'POST'
  );
}

// ---------- 翻译（REST，非 GraphQL） ----------

/**
 * 用当前登录会话调 X 自己的翻译服务（与 peek 同路径）。
 * 优先复用捕获到的真实请求模板（替换其中的 tweetId），否则用固定兜底路径。
 */
async function translateTweet(win, tweetId, targetLanguage) {
  const language = String(targetLanguage || 'zh-cn').toLowerCase();
  const fallbackPath = `/i/api/1.1/strato/column/None/tweetId=${tweetId},destinationLanguage=None,translationSource=Some(Google),feature=None,timeout=None,onlyCached=None/translation/service/translateTweet`;
  const template = captured.translationTemplate;
  const url = new URL((template && template.url) || fallbackPath, win.location.origin);
  if (/tweetId=\d+/.test(url.pathname)) url.pathname = url.pathname.replace(/tweetId=\d+/, `tweetId=${tweetId}`);
  else url.pathname = fallbackPath;
  const headers = {
    ...((template && template.headers) || {}),
    ...(await requestHeaders(win, url.pathname, 'GET', false)),
    accept: '*/*',
    'x-twitter-client-language': language
  };
  const response = await win.fetch(url.toString(), { method: 'GET', headers, credentials: 'include', cache: 'no-store' });
  const json = await response.json().catch(() => null);
  const errors = json && json.errors;
  if (!response.ok || (errors && errors.length) || (json && json.translationState === 'Failed')) {
    throw new Error((errors && errors[0] && errors[0].message) || `X 翻译请求失败（${response.status}）`);
  }
  const text = String((json && json.translation) || '').trim();
  if (!text) throw new Error('X 暂时没有返回这条帖子的翻译');
  return {
    text,
    sourceLanguage: String((json && (json.sourceLanguage || json.source_language)) || ''),
    localizedSourceLanguage: String((json && (json.localizedSourceLanguage || json.localized_source_language)) || ''),
    destinationLanguage: String((json && (json.destinationLanguage || json.destination_language)) || language)
  };
}

// ---------- 关注 / 取关 ----------
// X 网页端的关注走 REST（不是 GraphQL）。写入成功后响应可能缺少关系字段，
// 此时做一次有界的读回核对；**绝不因为核对失败就把已提交的写入报成失败**。

/** 从用户对象里读关注关系；id 必须与请求完全一致（数字型 id 会丢精度，按不可信处理） */
function followStateFromUser(user, userId) {
  if (!user) return null;
  const id = user.rest_id || user.id_str || (typeof user.id === 'string' ? user.id : null);
  if (String(id) !== String(userId)) return null;
  const relationship = user.relationship_perspectives || user.legacy || user;
  const following = relationship.following;
  const pending = relationship.follow_request_sent;
  if (typeof following !== 'boolean' && pending !== true) return null;
  const followers = user.relationship_counts
    ? user.relationship_counts.followers_count
    : (user.legacy && user.legacy.followers_count) !== undefined
      ? user.legacy.followers_count
      : user.followers_count;
  return {
    confirmed: true,
    following: following === true,
    followRequestSent: pending === true,
    followers: Number.isFinite(Number(followers)) ? Number(followers) : null
  };
}

async function toggleFollow(win, userId, active) {
  const id = String(userId || '');
  if (!/^\d+$/.test(id)) throw new Error('用户 ID 无效');
  const path = `/i/api/1.1/friendships/${active ? 'create' : 'destroy'}.json`;
  const headers = await requestHeaders(win, path, 'POST', true);
  headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
  const response = await win.fetch(path, {
    method: 'POST',
    headers,
    credentials: 'include',
    cache: 'no-store',
    body: new URLSearchParams({ user_id: id }).toString()
  });
  const json = await response.json().catch(() => null);
  const errors = json && json.errors;
  if (!response.ok || (errors && errors.length)) {
    throw new Error((errors && errors[0] && errors[0].message) || `X 关注请求失败（${response.status}）`);
  }
  const direct = followStateFromUser(json, id);
  if (direct && (active ? direct.following || direct.followRequestSent : !direct.following && !direct.followRequestSent)) {
    return direct;
  }
  try {
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined;
    const profile = await graphql(win, 'UserByRestId', { userId: id }, 'GET', signal);
    const verified = followStateFromUser(profile && profile.data && profile.data.user && profile.data.user.result, id);
    if (verified) return verified;
  } catch (err) {
    // 读回失败不影响已经提交成功的关注请求
    logger.debug('[xBridge] follow read-back failed', err);
  }
  return { confirmed: false };
}

// ---------- 安装与自检 ----------

// 已安装的 api 句柄：模块级持有即可满足「只安装一次」，无需挂到页面 window 上
let installedApi = null;

export function installXBridge(win = pageWindow()) {
  if (!win) return null;
  if (installedApi) return installedApi;
  patchFetch(win);
  patchXhr(win);
  getWebpackRuntime(win);
  const api = {
    readThread: (tweetId, cursor) => readThread(win, tweetId, cursor),
    readArticle: (tweetId) => readArticle(win, tweetId),
    graphql: (operationName, variables, method) => graphql(win, operationName, variables, method),
    toggleAction: (action, tweetId, active) => toggleAction(win, action, tweetId, active),
    createReply: (tweetId, text) => createReply(win, tweetId, text),
    translateTweet: (tweetId, targetLanguage) => translateTweet(win, tweetId, targetLanguage),
    toggleFollow: (userId, active) => toggleFollow(win, userId, active),
    findOperation: (operationName) => findOperation(win, operationName),
    captureState: () => captureState()
  };
  // 刻意不挂到页面 window：api 里含 createReply/toggleAction/toggleFollow 等已认证写操作，
  // 挂全局等于把「以登录身份发帖/删帖」的能力开放给 x.com 上任何脚本；调用方本来就拿到了返回值。
  installedApi = api;
  return api;
}

/** 自检状态：鉴权头只回是否捕获到，绝不回明文 */
export function captureState() {
  return {
    hasAuthorization: Boolean(captured.auth.authorization),
    bearerSource: captured.bearerSource,
    authHeaders: Object.keys(captured.auth),
    templates: [...captured.templates.keys()],
    relayOperations: [...relayOperations.keys()],
    hasTranslationTemplate: Boolean(captured.translationTemplate),
    hasWebpackRuntime: Boolean(webpackRuntime)
  };
}
