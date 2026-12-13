/**
 * 华为 DevEco Code (CodeGenie) magpie 供应商插件
 *
 * - 支持华为账号浏览器 OAuth 登录（127.0.0.1 回调）与手动导入 JWT Token
 * - 自动在到期前续期 accessToken，并在 401 时尝试单次无感刷新重试
 * - 动态同步账号可用模型（/codeGenie/modelConfig），支持推理档位与多模态标注
 * - 修复 DevEco 网关兼容性问题：developer 角色降级、tool_choice 对象转枚举、
 *   max_completion_tokens 转换与输出上限钳制、GLM inline </think> 拆分、
 *   纯文本模型遇图自动降级至视觉模型、OverLimitRequestBody 上下文溢出报错重写、
 *   每轮结束调用 exitSessionQueue 释放服务端并发队列槽位
 * - 用量面板显示积分余额（credit/query）或小时/周/月额度窗口（queryUsageQuota）
 */

import { createServer } from "node:http";
import {
  ALL_MODALITIES,
  DEFAULT_MODELS,
  DEFAULT_VISION_FALLBACK_MODEL,
  TEXT_ONLY,
  appendLimitHint,
  conversationKey,
  decodeJwt,
  defaultProjectId,
  describeUpstreamLimitError,
  encodeAgentName,
  europeanTimezone,
  hex,
  localTimezone,
  newUpstreamTaskId,
  normalizeAffinityId,
  normalizeChatRequest,
  parseModelConfig,
  rewriteContextOverflowBody,
  rewriteContextOverflowSseLine,
  upstreamSessionId,
} from "./normalize.mjs";

const PROVIDER = "deveco";
const NPM = "@ai-sdk/openai-compatible";
const CLIENT_VERSION = "0.3.1-stable";
const APP_ID = "1008";
const ACCESS_MS = 30 * 60 * 1000;
const REFRESH_LEAD_MS = 5 * 60 * 1000;
const LOGIN_WAIT_MS = 10 * 60 * 1000;
const PORTS = [10101, 34567, 34568, 34569, 34570];

// SSE 空闲看门狗：只认真实 data 帧续期，": ping" keepalive 不算产出。
const IDLE_TIMEOUT_MS = 120_000;
const IDLE_POLL_MS = 5_000;
const MAX_SSE_CARRY = 1024 * 1024;
const OPENAI_SUCCESS_CODES = new Set(["0", "200", "ok", "success", "okay"]);

const AUTH_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "accept-language": "zh-CN",
};

const ENDPOINTS = {
  studio: "https://cn.devecostudio.huawei.com",
};

const maasBase = () => `${ENDPOINTS.studio}/sse/codeGenie/maas/v2`;

const MAINLAND_ONLY =
  "DevEco Code 仅面向中国大陆地区提供服务，不支持欧洲时区发起请求。";
const CHINA_ACCOUNT_ONLY = "DevEco Code 仅支持中国大陆地区的华为账号。";
const REAL_NAME_REQUIRED =
  "该华为账号尚未完成实名认证，请先完成华为账号实名认证后再重新登录。";

const expiredError = (message) => Object.assign(new Error(message), { signIn: "expired" });

// --- Loopback OAuth callback server ------------------------------------------

function listenOn(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

async function listenLoopback(ports = PORTS) {
  let lastErr;
  for (const port of ports) {
    try {
      return await listenOn(port);
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `登录回调端口 ${ports.join(", ")} 均被占用（请检查是否同时在 DevEco Code 中登录）: ${
      lastErr?.message ?? lastErr
    }`,
  );
}

function readReqBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => resolve(body));
    req.on("error", () => resolve(body));
  });
}

function waitForCallback(server, { state, timeoutMs = LOGIN_WAIT_MS, signal } = {}) {
  const successUrl = `${ENDPOINTS.studio}/console/DevEcoCode/loginSuccess`;
  const failedUrl = `${ENDPOINTS.studio}/console/DevEcoCode/loginFailed`;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      fn(value);
    };

    const onAbort = () => finish(reject, new Error("登录已取消"));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.("abort", onAbort, { once: true });

    const timer = setTimeout(
      () => finish(reject, new Error(`登录超时：${Math.round(timeoutMs / 1000)} 秒内未收到浏览器回调`)),
      timeoutMs,
    );

    server.on("request", async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        res.writeHead(404);
        return res.end("Not Found");
      }

      const body = req.method === "POST" ? await readReqBody(req) : "";
      const params = body.trim() ? new URLSearchParams(body) : url.searchParams;
      const go = (location) => {
        res.writeHead(302, { Location: location });
        res.end();
      };

      if (params.get("code") !== state) {
        res.writeHead(400);
        return res.end("Bad Request");
      }

      const quit = params.get("quit");
      if (quit === "true" || quit === "access_denied") {
        go(failedUrl);
        return finish(reject, new Error("用户在浏览器中取消了华为账号授权"));
      }

      const tempToken = params.get("tempToken");
      const siteId = params.get("siteId");
      if (!tempToken || !siteId) {
        go(failedUrl);
        return finish(reject, new Error("登录回调缺少 tempToken 或 siteId"));
      }
      if (siteId !== "1") {
        go(failedUrl);
        return finish(reject, new Error(CHINA_ACCOUNT_ONLY));
      }

      go(successUrl);
      finish(resolve, tempToken);
    });
  });
}

// --- Huawei auth endpoints ---------------------------------------------------

async function authGet(fetchImpl, url, headers = {}) {
  const res = await fetchImpl(url, {
    headers: { ...AUTH_HEADERS, ...headers },
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, text: await res.text() };
}

async function jwtFor(fetchImpl, tempToken) {
  const q = new URLSearchParams({
    tempToken: String(tempToken).split("&")[0],
    site: "CN",
    version: "1.0.0",
    appid: APP_ID,
  });
  const { status, text } = await authGet(
    fetchImpl,
    `${ENDPOINTS.studio}/authrouter/auth/api/temptoken/check?${q}`,
  );
  if (status !== 200) {
    throw new Error(`华为登录交换 JWT 失败（HTTP ${status}）`);
  }
  const jwt = text.trim();
  if (jwt.split(".").length !== 3) {
    throw new Error("华为登录未返回合法的 JWT Token");
  }
  return jwt;
}

async function checkJwt(fetchImpl, jwt, refresh) {
  const { status, text } = await authGet(
    fetchImpl,
    `${ENDPOINTS.studio}/authrouter/auth/api/jwToken/check`,
    {
      refresh: refresh ? "true" : "false",
      jwtToken: jwt,
    },
  );
  if (status === 401 || status === 403) {
    throw expiredError(`华为账号登录已失效（HTTP ${status}），请重新登录`);
  }
  if (status !== 200) {
    throw new Error(`华为账号令牌校验失败（HTTP ${status}）`);
  }

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("华为账号令牌校验返回了非 JSON 响应");
  }

  const info = body?.userInfo;
  if (!body?.status || !info?.accessToken) {
    throw expiredError("华为账号会话已失效，请重新登录");
  }

  const nationalCode = String(info.nationalCode ?? "").trim().toUpperCase();
  if (nationalCode && nationalCode !== "CN") {
    throw expiredError(CHINA_ACCOUNT_ONLY);
  }

  return {
    access: info.accessToken,
    refreshToken: info.refreshToken ?? "",
    realName: info.realName === true || String(info.realName) === "true",
    nationalCode: nationalCode || "CN",
  };
}

function extractJwtInput(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const candidate = parsed?.jwtToken ?? parsed?.jwt ?? parsed?.refresh ?? "";
      if (typeof candidate === "string") return candidate.trim();
    } catch {
      // Fall through to raw check
    }
  }
  return trimmed;
}

async function signedIn(fetchImpl, jwt, now = Date.now()) {
  const { access, realName } = await checkJwt(fetchImpl, jwt, false);
  if (!realName) {
    throw new Error(REAL_NAME_REQUIRED);
  }
  const claims = decodeJwt(jwt);
  const userId =
    typeof claims.userId === "string" || typeof claims.userId === "number"
      ? String(claims.userId)
      : "";
  const username = typeof claims.userName === "string" ? claims.userName.trim() : "";
  const accountId = username || userId;
  return {
    type: "success",
    access,
    refresh: jwt,
    expires: now + ACCESS_MS,
    ...(accountId ? { accountId } : {}),
    ...(userId ? { uid: userId } : {}),
    ...(username
      ? {
          username,
          metadata: { email: username, userName: username, ...(userId ? { userId } : {}) },
        }
      : userId
        ? { metadata: { userId } }
        : {}),
  };
}

// --- Response wrappers -------------------------------------------------------

function wrapStreamingResponse(res, onEnd, signal) {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    try {
      onEnd();
    } catch {}
  };

  if (!res.body) {
    finish();
    return res;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let lastDataAt = Date.now();
  let controllerRef;
  let onAbort;
  let idleReject;
  const idlePromise = new Promise((_, reject) => {
    idleReject = reject;
  });
  const watchdog = setInterval(() => {
    if (Date.now() - lastDataAt > IDLE_TIMEOUT_MS) {
      idleReject(new Error("DevEco upstream SSE idle timeout"));
    }
  }, IDLE_POLL_MS);
  watchdog.unref?.();

  const cleanup = () => {
    clearInterval(watchdog);
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
  };
  onAbort = () => {
    if (finished) return;
    finished = true;
    cleanup();
    reader.cancel().catch(() => {});
    try {
      controllerRef?.error(new Error("aborted"));
    } catch {}
  };
  if (signal?.aborted) onAbort();
  else if (signal) signal.addEventListener("abort", onAbort, { once: true });

  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller;
      pump();
    },
    async pull(controller) {
      // 兼容生产模板的 pull 驱动形态：start 已启动 pump，这里不重复驱动。
      void controller;
    },
    cancel(reason) {
      finished = true;
      cleanup();
      return reader.cancel(reason);
    },
  });

  async function pump() {
    try {
      while (true) {
        // 护栏在循环顶部、任何 continue 之前（AC9）。
        if (pending.length > MAX_SSE_CARRY) throw new Error("DevEco SSE carry overflow");
        const { done, value } = await Promise.race([reader.read(), idlePromise]);
        if (done) {
          if (pending) {
            controllerRef.enqueue(encoder.encode(rewriteContextOverflowSseLine(pending)));
            pending = "";
          }
          finish();
          cleanup();
          controllerRef.close();
          return;
        }
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        if (lines.length) {
          // error-first + 能力/正文判定：真实 data 帧才续期，注释帧不续期。
          let realData = false;
          for (const line of lines) {
            const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
            const m = /^data:\s*(.*)$/.exec(bare);
            if (m && m[1] && m[1] !== "[DONE]") {
              realData = true;
              try {
                const payload = JSON.parse(m[1]);
                const code = payload?.code ?? payload?.error?.code ?? payload?.error_code;
                const bad =
                  payload?.success === false ||
                  (payload?.error &&
                    typeof payload.error === "object" &&
                    (payload.error.message || payload.error.code)) ||
                  (code !== undefined &&
                    code !== null &&
                    !OPENAI_SUCCESS_CODES.has(String(code).toLowerCase()));
                if (bad) throw Object.assign(new Error(payload?.error?.message ?? "DevEco 上游错误"), { upstream: true, payload });
              } catch (err) {
                if (err?.upstream) throw err; // 错误帧必须打断流，不能当正文吞
              }
            }
          }
          if (realData) lastDataAt = Date.now();
          const rewritten = lines.map((line) => rewriteContextOverflowSseLine(line)).join("\n") + "\n";
          controllerRef.enqueue(encoder.encode(rewritten));
        }
      }
    } catch (err) {
      if (!finished) {
        finished = true;
        cleanup();
        reader.cancel().catch(() => {});
        controllerRef.error(err);
      }
    }
  }

  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

// 200 + JSON 业务错误信封归一（A1）：按响应 content-type 分路，不看请求的 stream 标志。
// stream:true 却回 200+JSON 错误信封是常见形态，原样透传会被上层当正文吞。
function asApiError(status, payload, retryAfter) {
  const err = payload?.error && typeof payload.error === "object" ? payload.error : payload;
  const code = String(err?.code ?? err?.error_code ?? payload?.code ?? "");
  const message = err?.message ?? payload?.message ?? "DevEco 上游返回业务错误";
  const lower = code.toLowerCase();
  let mapped = status;
  if (/401|unauthor|token.*expire|login.*expire/i.test(code) || /未登录|登录已过期|登录失效/.test(message)) mapped = 401;
  else if (/429|rate|overlimit|too many|限流|频繁/.test(lower + message)) mapped = 429;
  else if (/not.*found|model.*not.*support|unsupported|模型.*不支持/.test(lower + message)) mapped = 404;
  else if (mapped === 200) mapped = 502;
  const out = Object.assign(new Error(message), { status: mapped, code: code || undefined });
  if (retryAfter) out.retryAfter = retryAfter;
  return out;
}

async function normalizeBusinessEnvelope(res) {
  if (res.status !== 200) return res;
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!ct.includes("json") && !ct.includes("text/plain")) return res;
  let text;
  try {
    text = await res.clone().text();
  } catch {
    return res;
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return res;
  }
  const code = payload?.code ?? payload?.error?.code ?? payload?.error_code;
  const bad =
    payload?.success === false ||
    (payload?.error &&
      typeof payload.error === "object" &&
      (payload.error.message || payload.error.code)) ||
    (code !== undefined &&
      code !== null &&
      !OPENAI_SUCCESS_CODES.has(String(code).toLowerCase()));
  if (!bad) return res;

  const err = asApiError(200, payload, res.headers.get("retry-after"));
  const headers = new Headers({ "content-type": "application/json" });
  headers.set("X-Magpie-Sign-In", err.status === 401 ? "expired" : "kept");
  if (err.status === 429) {
    headers.set("Retry-After", String(retryAfterOf(err) || 1));
  }
  return new Response(
    JSON.stringify({ error: { message: err.message, type: "upstream_error", code: err.code } }),
    { status: err.status, headers },
  );
}

function retryAfterOf(err) {
  const v = Number(err?.retryAfter);
  return Number.isFinite(v) && v > 0 ? v : null;
}

// 401 刷新后的重放闸：计费 POST 禁止自动重发（双倍计费）；
// token 刷新使凭据已变，流式按 Chat-Id/Session-Id 幂等，最多放行一次。
function shouldReplayAfter401({ isStream, auth, refreshSucceeded }) {
  if (!refreshSucceeded || !auth?.refresh) return false;
  return isStream === true;
}

async function normalizeErrorResponse(res, upstreamModel, modelInfo) {
  if (res.status !== 400 && res.status !== 413) return res;
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("json")) return res;

  let text;
  try {
    text = await res.clone().text();
  } catch {
    return res;
  }

  const overflow = rewriteContextOverflowBody(text);
  const hint = describeUpstreamLimitError(res.status, text, upstreamModel, modelInfo);
  if (!overflow && !hint) return res;

  const body = overflow
    ? hint
      ? appendLimitHint(overflow, hint)
      : overflow
    : appendLimitHint(text, hint);

  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "application/json");
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

// --- Plugin factory ----------------------------------------------------------

export function createPlugin({
  fetchImpl = globalThis.fetch,
  listen = listenLoopback,
  timezone = localTimezone,
  now = () => Date.now(),
  loginWaitMs = LOGIN_WAIT_MS,
  projectSeed = process.cwd(),
  client = null,
  options = {},
} = {}) {
  // Per-session Chat-Id map (capped at 500 to avoid unbounded growth)
  const chatIds = new Map();
  // Per-JWT renewed access tokens (supports multi-account without cross-talk)
  const renewed = new Map();
  // In-flight single-flight refresh promises keyed by JWT
  const refreshing = new Map();
  // Per-account parsed model catalog keyed by JWT (or "default")
  const catalogs = new Map();

  const defaultProject = defaultProjectId(projectSeed);
  const improvementEnabled = Boolean(options?.toolImprovement);

  const accountKey = (auth) => auth?.refresh || auth?.accountId || "default";

  const renew = async (jwt) => {
    const existing = refreshing.get(jwt);
    if (existing) return existing;

    const p = (async () => {
      const claims = decodeJwt(jwt);
      if (claims.exp && now() >= claims.exp * 1000) {
        throw expiredError("华为账号 JWT 已过期，请重新登录");
      }
      const { access, realName } = await checkJwt(fetchImpl, jwt, true);
      if (!realName) throw expiredError(REAL_NAME_REQUIRED);
      const next = { access, expires: now() + ACCESS_MS };
      renewed.set(jwt, next);
      return next;
    })().finally(() => {
      refreshing.delete(jwt);
    });

    refreshing.set(jwt, p);
    return p;
  };

  const persistRenewed = async (auth, next) => {
    if (!client?.auth?.set || !auth) return;
    try {
      await client.auth.set({
        path: { id: PROVIDER },
        body: { ...auth, access: next.access, expires: next.expires },
      });
    } catch {}
  };

  const accessOf = async (auth, forceRefresh = false) => {
    if (auth?.type !== "oauth" || !auth.refresh) return "";
    if (!forceRefresh) {
      const cached = renewed.get(auth.refresh);
      const best = cached && cached.expires > (auth.expires ?? 0) ? cached : auth;
      if (best.access && (best.expires ?? 0) - now() > 30_000) {
        return best.access;
      }
    }
    const next = await renew(auth.refresh);
    await persistRenewed(auth, next);
    return next.access;
  };

  const exitQueue = (access, model, sessionId, chatId, taskId) => {
    let url = `${ENDPOINTS.studio}/sse/codeGenie/exitSessionQueue`;
    try {
      url += `?modelId=${encodeURIComponent(model)}`;
    } catch {}

    const attempt = (retriesLeft) =>
      fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Session-Id": sessionId,
          "x-deveco-session": sessionId,
          "x-deveco-task": taskId,
          "Chat-Id": chatId,
          "User-Agent": `deveco/${CLIENT_VERSION}`,
          authorization: `Bearer ${access}`,
        },
        signal: AbortSignal.timeout(5000),
      })
        .then((r) => {
          if (!r.ok && retriesLeft > 0) {
            return new Promise((resolve) => setTimeout(resolve, 500)).then(() =>
              attempt(retriesLeft - 1),
            );
          }
        })
        .catch(() => {
          if (retriesLeft > 0) {
            return new Promise((resolve) => setTimeout(resolve, 500)).then(() =>
              attempt(retriesLeft - 1),
            );
          }
        });

    return attempt(1);
  };

  const chat = async (getAuth, input, init) => {
    if (europeanTimezone(timezone())) {
      return new Response(
        JSON.stringify({ error: { message: MAINLAND_ONLY, type: "invalid_request_error" } }),
        {
          status: 451,
          statusText: "Unavailable For Legal Reasons",
          headers: {
            "content-type": "application/json",
            "X-Magpie-Sign-In": "kept",
          },
        },
      );
    }

    const auth = await getAuth();
    let access;
    try {
      access = await accessOf(auth);
    } catch (err) {
      const expired = err?.signIn === "expired";
      return new Response(
        JSON.stringify({ error: { message: err?.message ?? String(err), type: "auth_error" } }),
        {
          status: expired ? 401 : 502,
          headers: {
            "content-type": "application/json",
            "X-Magpie-Sign-In": expired ? "expired" : "kept",
          },
        },
      );
    }
    if (!access) {
      return new Response(
        JSON.stringify({ error: { message: "请先登录华为 DevEco 账号。", type: "auth_error" } }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "X-Magpie-Sign-In": "expired",
          },
        },
      );
    }

    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const headers = new Headers(init?.headers ?? {});
    headers.delete("authorization");

    // Extract session identity before deleting internal headers
    const rawExplicitSession =
      headers.get("x-deveco-session") ||
      headers.get("x-session-affinity") ||
      headers.get("x-session-id");

    let body = init?.body;
    let parsedBody = null;
    let upstreamModel = "";
    let isStream = true;
    const isChatCompletions = /\/chat\/completions\/?$/.test(url.pathname);

    if (typeof body === "string" && isChatCompletions) {
      try {
        parsedBody = JSON.parse(body);
        isStream = parsedBody.stream === true;
        const requestedModel = typeof parsedBody.model === "string" ? parsedBody.model : "";
        const acctCatalog = catalogs.get(accountKey(auth));
        const modelInfo =
          acctCatalog?.allModels?.[requestedModel] ??
          acctCatalog?.models?.[requestedModel] ??
          DEFAULT_MODELS[requestedModel];
        const visionFallback =
          options?.visionFallbackModel ||
          acctCatalog?.visionModel ||
          DEFAULT_VISION_FALLBACK_MODEL;

        const normalized = normalizeChatRequest(parsedBody, modelInfo, visionFallback);
        upstreamModel = normalized.upstreamModel || requestedModel;
        if (normalized.changed) {
          body = JSON.stringify(normalized.body);
          headers.delete("content-length");
        }
        if (!isStream) {
          url.pathname = url.pathname
            .replace(/\/$/, "")
            .replace(/\/chat\/completions$/, "/no-stream/chat/completions");
        }
      } catch {
        // Keep raw body when unparseable
      }
    }

    const convKey =
      (rawExplicitSession && normalizeAffinityId(rawExplicitSession)) ||
      conversationKey(parsedBody);
    const sessionId = upstreamSessionId(convKey);

    let chatId = chatIds.get(convKey);
    if (!chatId) {
      if (chatIds.size >= 500) {
        chatIds.delete(chatIds.keys().next().value);
      }
      chatId = hex();
      chatIds.set(convKey, chatId);
    }

    const incomingTask = headers.get("x-deveco-task");
    const taskId = (incomingTask && normalizeAffinityId(incomingTask)) || newUpstreamTaskId();

    headers.set("authorization", `Bearer ${access}`);
    // 对齐本机 DevEco CLI 0.3.1 的请求头真值（从 deveco.exe 逆向核对）。
    headers.set("lang", headers.get("lang") || "en");
    // Accept 必须与端点形状绑定：流式 text/event-stream、非流式 application/json，
    // 错配上游直接回 406（muzi 实测矩阵）。
    headers.set("Accept", isStream ? "text/event-stream" : "application/json");
    headers.set("Chat-Id", chatId);
    headers.set("Session-Id", sessionId);
    headers.set("x-deveco-session", sessionId);
    headers.set("x-deveco-task", taskId);
    headers.set("x-deveco-client", `deveco-code@${CLIENT_VERSION}`);
    if (!headers.has("x-deveco-project")) {
      headers.set("x-deveco-project", defaultProject);
    }
    headers.set("User-Agent", `deveco/${CLIENT_VERSION}`);
    headers.set("X-DevEco-Improvement-Enabled", String(improvementEnabled));

    let res = await fetchImpl(url, { ...init, headers, body });

    // 401 刷新：计费 POST 禁止自动重发（技能 §4/B1，双倍计费）。
    // token 刷新使凭据已变，流式按 Chat-Id/Session-Id 幂等，最多放行一次；
    // 非流式生成请求一律不再重放，直接把 401 交给宿主路由其他账号。
    // 刷新成功但不再重放时，仍把新 access 交给宿主下次使用（persistRenewed 已落库）。
    if (res.status === 401 && auth?.refresh) {
      try {
        const refreshedAccess = await accessOf(auth, true);
        if (shouldReplayAfter401({ isStream, auth, refreshSucceeded: !!refreshedAccess })) {
          access = refreshedAccess;
          headers.set("authorization", `Bearer ${access}`);
          res = await fetchImpl(url, { ...init, headers, body });
          const replayHeaders = new Headers(res.headers);
          replayHeaders.set("X-Magpie-Retry", "auth-refresh-once");
          res = new Response(res.body, { status: res.status, statusText: res.statusText, headers: replayHeaders });
        }
      } catch (err) {
        if (err?.signIn === "expired") {
          return new Response(
            JSON.stringify({ error: { message: err.message, type: "auth_error" } }),
            {
              status: 401,
              headers: {
                "content-type": "application/json",
                "X-Magpie-Sign-In": "expired",
              },
            },
          );
        }
      }
    }

    const acctCatalog = catalogs.get(accountKey(auth));
    const modelInfo =
      acctCatalog?.allModels?.[upstreamModel] ??
      acctCatalog?.models?.[upstreamModel] ??
      DEFAULT_MODELS[upstreamModel];

    // 200 + JSON 业务错误信封必须先归一（A1），再走上下文溢出重写。
    res = await normalizeBusinessEnvelope(res);
    res = await normalizeErrorResponse(res, upstreamModel, modelInfo);

    if (!upstreamModel) return res;

    if (isStream && res.body) {
      return wrapStreamingResponse(
        res,
        () => exitQueue(access, upstreamModel, sessionId, chatId, taskId),
        init?.signal,
      );
    }

    void exitQueue(access, upstreamModel, sessionId, chatId, taskId);
    return res;
  };

  const usageOf = async (access) => {
    const post = (path, extra = {}) =>
      fetchImpl(`${ENDPOINTS.studio}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${access}`, lang: "cn", ...extra },
        signal: AbortSignal.timeout(15_000),
      });

    const res = await post("/codeGenie/credit/query", {
      "Content-Type": "application/json;charset=UTF-8",
    });
    let body;
    try {
      body = await res.json();
    } catch {}

    if (
      body?.code === 401 ||
      body?.errorCode === 4016 ||
      body?.errorCode === 5002
    ) {
      throw expiredError("DevEco Code 登录已过期，请重新登录");
    }

    const notBuilt =
      res.status === 404 ||
      res.status === 501 ||
      (res.status === 401 && body?.code === 124002);
    const disabled = res.status === 200 && body?.code === 409;

    if (!notBuilt && !disabled) {
      if (res.status !== 200 || body?.code !== 200) {
        throw new Error(body?.message || `DevEco 积分查询返回 HTTP ${res.status}`);
      }
      const num = (v) => (v === "" || v == null ? NaN : Number(v));
      const balance = num(body.data?.availableCredit);
      if (!Number.isFinite(balance)) {
        throw new Error("DevEco 未返回积分余额");
      }
      const used = num(body.data?.totalUsedCredit);
      const total = num(body.data?.totalGrantedCredit);
      const safeBalance = Math.max(0, balance);
      return {
        windows: [
          {
            name: "积分余额",
            balance: safeBalance,
            unit: "积分",
            ...(Number.isFinite(used) && Number.isFinite(total) && total > 0
              ? { display: `已用 ${used} / ${total} · 剩余 ${safeBalance}` }
              : {}),
          },
        ],
      };
    }

    // Fallback: hourly/weekly/monthly token quota windows when credits aren't enabled
    const q = await post("/sse/codeGenie/queryUsageQuota", {
      "Content-Type": "application/json",
      "Chat-Id": hex(),
    });
    let quota;
    try {
      quota = await q.json();
    } catch {}
    if (!q.ok) {
      if (q.status === 401) throw expiredError("DevEco Code 登录已过期，请重新登录");
      throw new Error(`DevEco 额度查询返回 HTTP ${q.status}`);
    }

    const windows = [];
    for (const [key, name, span] of [
      ["userHourly", "每小时额度", 3600],
      ["userWeekly", "每周额度", 7 * 86400],
      ["userMonthly", "每月额度", 30 * 86400],
    ]) {
      const w = quota?.data?.[key];
      if (!w?.enabled) continue;
      const u = Object.values(w.usage ?? {})[0];
      const used = Number(u?.used);
      const total = Number(u?.total);
      // 厂商没报真实数就省略 used，绝不填 0（0=已用尽，会把空账号排到队首）。
      if (!(Number.isFinite(used) && Number.isFinite(total) && total > 0)) continue;
      const at = Date.parse(w.nextResetTime ?? "");
      windows.push({
        name,
        used: Math.min(100, Math.max(0, (used / total) * 100)),
        amount: used,
        limit: total,
        span,
        ...(Number.isFinite(at) ? { resetsAt: new Date(at).toISOString() } : {}),
      });
    }
    if (!windows.length) throw new Error("DevEco 未返回任何可用额度窗口");
    return { windows };
  };

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "华为 DevEco Code",
        npm: NPM,
        api: maasBase(),
        models: { ...DEFAULT_MODELS },
      };
    },

    "chat.headers": async (hookInput, output) => {
      if (hookInput?.model?.providerID === PROVIDER && hookInput?.sessionID) {
        output.headers["x-deveco-session"] = hookInput.sessionID;
      }
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "oauth" || !auth.refresh) return provider.models;
        const access = await accessOf(auth);
        let res;
        try {
          res = await fetchImpl(
            `${ENDPOINTS.studio}/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.${CLIENT_VERSION}`,
            {
              headers: {
                Authorization: `Bearer ${access}`,
                "Content-Type": "application/json",
              },
              signal: AbortSignal.timeout(15_000),
            },
          );
        } catch {
          return provider.models;
        }

        if (res.status === 401 || res.status === 403) {
          throw expiredError(`华为账号登录已失效（HTTP ${res.status}），请重新登录`);
        }
        if (!res.ok) {
          throw new Error(`DevEco 模型列表请求失败（HTTP ${res.status}）`);
        }

        let body;
        try {
          body = await res.json();
        } catch {
          throw new Error("DevEco 模型列表返回了非 JSON 数据");
        }

        const parsed = parseModelConfig(body);
        catalogs.set(accountKey(auth), parsed);
        return Object.keys(parsed.models).length ? parsed.models : provider.models;
      },
    },

    auth: {
      provider: PROVIDER,
      refreshLead: REFRESH_LEAD_MS,
      methods: [
        {
          type: "oauth",
          label: "华为账号浏览器登录",
          async authorize(_inputs, { signal } = {}) {
            const server = await listen();
            const state = hex();
            const port = server.address().port;
            const waiting = waitForCallback(server, {
              state,
              timeoutMs: loginWaitMs,
              signal,
            });
            waiting.catch(() => {});

            return {
              url: `${ENDPOINTS.studio}/console/DevEcoIDE/apply?port=${port}&appid=${APP_ID}&code=${state}`,
              instructions:
                "请在浏览器中使用已完成实名认证的中国大陆华为账号登录，授权后将自动完成接入。",
              method: "auto",
              async callback() {
                try {
                  const tempToken = await waiting;
                  const jwt = await jwtFor(fetchImpl, tempToken);
                  return await signedIn(fetchImpl, jwt, now());
                } catch (err) {
                  return { type: "failed", error: err?.message ?? String(err) };
                } finally {
                  try {
                    server.close();
                  } catch {}
                }
              },
            };
          },
        },
        {
          type: "api",
          label: "导入 JWT Token（无头/手动）",
          prompts: [
            {
              type: "password",
              key: "jwtToken",
              message: "DevEco JWT Token（或 JWT.json 内容）",
              placeholder: "eyJ…",
              validate: (v) => {
                const jwt = extractJwtInput(v);
                return jwt.split(".").length === 3
                  ? undefined
                  : "请填写有效的 JWT Token（三段以 . 分隔，或包含 jwtToken 的 JSON）";
              },
            },
          ],
          async authorize(inputs) {
            try {
              const jwt = extractJwtInput(inputs?.jwtToken);
              if (jwt.split(".").length !== 3) {
                return { type: "failed", error: "无效的 JWT Token 格式" };
              }
              return await signedIn(fetchImpl, jwt, now());
            } catch (err) {
              return { type: "failed", error: err?.message ?? String(err) };
            }
          },
        },
        {
          type: "oauth",
          label: "复用本机 DevEco CLI 登录态（免扫码）",
          async authorize() {
            return {
              url: `${ENDPOINTS.studio}/console/DevEcoIDE/apply`,
              instructions: "将读取本机 DevEco CLI 已保存的登录态，无需重新扫码。",
              method: "auto",
              async callback() {
                try {
                  const { readLocalCliCredential } = await import("./src/cli-credential.mjs");
                  const cred = await readLocalCliCredential();
                  if (!cred?.access) return { type: "failed", error: "未找到本机 DevEco CLI 登录态，请先运行 DevEco Code 扫码登录" };
                  if (!cred.isRealName) return { type: "failed", error: REAL_NAME_REQUIRED };
                  if (!cred.jwt) return { type: "failed", error: "本机 DevEco CLI 未保存可续期 JWT，请在 CLI 重新扫码登录" };
                  const { realName } = await checkJwt(fetchImpl, cred.jwt, false);
                  if (!realName) return { type: "failed", error: REAL_NAME_REQUIRED };
                  const userId = String(decodeJwt(cred.jwt).userId ?? "");
                  return {
                    type: "success",
                    access: cred.access,
                    refresh: cred.jwt,
                    expires: cred.expires || now() + ACCESS_MS,
                    ...(userId ? { uid: userId } : {}),
                    ...(cred.username
                      ? { username: cred.username, metadata: { email: cred.username, userName: cred.username, source: "local-cli" } }
                      : { metadata: { source: "local-cli" } }),
                  };
                } catch (err) {
                  return { type: "failed", error: err?.message ?? String(err) };
                }
              },
            };
          },
        },
      ],

      async refresh(stored) {
        if (stored?.type !== "oauth" || !stored.refresh) return undefined;
        const next = await renew(stored.refresh);
        return {
          access: next.access,
          refresh: stored.refresh,
          expires: next.expires,
        };
      },

      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "oauth" || !auth.refresh) return {};
        return {
          baseURL: maasBase(),
          apiKey: "deveco-oauth",
          fetch: (input, init) => chat(getAuth, input, init),
        };
      },

      async usage(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "oauth" || !auth.refresh) {
          return { windows: [], error: "请先登录华为 DevEco 账号" };
        }
        try {
          const access = await accessOf(auth);
          const value = await usageOf(access);
          return {
            ...value,
            ...(auth.username ? { user: auth.username } : {}),
          };
        } catch (err) {
          return {
            error: err?.message ?? String(err),
            windows: [],
            signIn: err?.signIn === "expired" ? "expired" : "kept",
          };
        }
      },
    },
  };
}

export const DevEcoAuthPlugin = async (input, options) =>
  createPlugin({
    projectSeed: input?.worktree || input?.directory || process.cwd(),
    client: input?.client ?? null,
    options: options ?? input?.magpie?.options ?? {},
  });

export const _internal = {
  createPlugin,
  ENDPOINTS,
  PORTS,
  CLIENT_VERSION,
  listenLoopback,
  waitForCallback,
  jwtFor,
  checkJwt,
  signedIn,
};
