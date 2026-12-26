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
  normalizeContextOverflowPayload,
  parseModelConfig,
  rewriteContextOverflowBody,
  rewriteContextOverflowSseLine,
  upstreamSessionId,
} from "./normalize.mjs";
import { TurnGate } from "./src/turn-gate.mjs";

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
const EXIT_QUEUE_GRACE_MS = 3_000;
const OPENAI_SUCCESS_CODES = new Set(["0", "200", "ok", "success", "okay"]);
const isSuccessCode = (code) =>
  code === undefined ||
  code === null ||
  OPENAI_SUCCESS_CODES.has(String(code).trim().toLowerCase());
const TURN_COOLDOWN_MS = 1_000;
const TURN_QUEUE_MAX = 3;
// 每个账号最多记住多少条"还开着的上游会话"，用于限流自愈时释放槽位。
const LIVE_SESSION_LEDGER_MAX = 8;
// 自愈重试前的短暂退避（只在首帧限流、零正文的情况下发生）。
const SESSION_LIMIT_RETRY_DELAY_MS = 1_200;
// 交回 429 后让同账号的下一次请求慢一点，避免宿主立刻重打把槽位又占满。
const SESSION_LIMIT_GATE_DEFER_MS = 2_000;
const CATALOG_TTL_MS = 10 * 60_000;
const CATALOG_FAIL_TTL_MS = 30_000;
const RATE_LIMIT_RETRY_AFTER_SEC = 20;
const UPSTREAM_TTFB_TIMEOUT_MS = 60_000;
const USAGE_SUCCESS_TTL_MS = 60_000;
const USAGE_FAIL_TTL_MS = 5_000;
const RATE_LIMIT_TEXT_RE =
  /rate[\s_-]*limit|rate[\s_-]*exceeded|too many requests|new session request|high demand|server.*overload|限流|频繁|新会话|请求频率/i;

// 厂商的"新会话"并发槽位限流（实测 403 UserSessionLimitExceeded）。
// 上游用 HTTP 200 + SSE `event: error` 帧表达，按响应码分类永远走不到 429，
// 必须让 HTTP 层、200 信封层、SSE 帧层共用同一判据。
const SESSION_LIMIT_RE =
  /UserSessionLimitExceeded|New session request rate|会话请求.*(?:过多|频繁|超限)|会话数.*(?:上限|超限)/i;
const isSessionLimit = (...parts) => SESSION_LIMIT_RE.test(parts.filter(Boolean).join(" "));

// 上游限流统一文案：把"看起来像上游挂了"的报错改写成可操作的限流说明。
// 幂等：同一条错误可能经过 HTTP 层 → 信封层 → 首帧层多次归一，别层层加码。
const SESSION_LIMIT_MESSAGE_PREFIX = "DevEco 新会话并发已达上限";
const rateLimitMessage = (detail) => {
  const text = String(detail || "New session request rate exceeded.");
  if (text.startsWith(SESSION_LIMIT_MESSAGE_PREFIX)) return text;
  return (
    `${SESSION_LIMIT_MESSAGE_PREFIX}（上游限流，账号本身没坏）：${text} ` +
    `约 ${RATE_LIMIT_RETRY_AFTER_SEC} 秒后再试即可；` +
    "若本机同时开着 DevEco Code CLI/IDE 或别的会话占着槽位，先关掉它们再试。"
  );
};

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

// 额度数值展示：大整数给千分位，小数保留一位后再去掉多余的 .0。
const fmtNum = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value ?? "");
  const rounded = Math.round(n * 10) / 10;
  const fixed = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return fixed.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
};

// queryUsageQuota 的 usage 是按模型拆的镜像：每个模型键都报同一个共享池。
// 取"最大值"当池总量而不是"求和"——求和会把一个池乘上模型数量；
// 取第一项又会在上游改顺序后漂移。
function summariseQuotaPool(usage) {
  const rows = Object.values(usage ?? {})
    .map((u) => ({ used: Number(u?.used), total: Number(u?.total) }))
    .filter((r) => Number.isFinite(r.used) && Number.isFinite(r.total) && r.total > 0);
  if (!rows.length) return null;
  return rows.reduce((best, row) => (row.total > best.total ? row : best));
}

// 窗口名按厂商的 periodHours 生成：实测 userHourly 是 24 小时池，
// 照 key 直译成"每小时额度"会让卡片出现"每小时额度…4 分钟后重置"。
function quotaWindowName(hours, fallback = "额度窗口") {
  if (!Number.isFinite(hours) || hours <= 0) return fallback;
  if (hours === 1) return "每小时额度";
  if (hours === 24) return "每日额度";
  if (hours === 24 * 7) return "每周额度";
  if (hours === 24 * 30) return "每月额度";
  if (hours % 24 === 0) return `每 ${hours / 24} 天额度`;
  return `每 ${hours} 小时额度`;
}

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
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      fn(value);
    };

    const onAbort = () => finish(reject, new Error("登录已取消"));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.("abort", onAbort, { once: true });

    timer = setTimeout(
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

// 首帧错误检测：上游把限流/鉴权写成 HTTP 200 + SSE `event: error` 首帧，
// 首字节前能判定就整条流换成带真实状态码的响应（宿主才能退避/换号），
// 而不是让宿主看到 "the stream broke off before the model answered"。
const SSE_HEAD_BYTES = 64 * 1024;
const SSE_HEAD_WAIT_MS = 5_000;

// 按 SSE 规范把一条事件切成 field 列表：注释行(心跳)不算内容，
// data 多行按顺序用换行拼接，event 决定这是不是错误事件。
function inspectSseBlock(block) {
  let event = "";
  const data = [];
  for (const raw of block.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line) continue;
    if (/^\s*:/.test(line)) continue;
    const ev = /^event:\s*(\S+)/i.exec(line);
    if (ev) {
      event = ev[1];
      continue;
    }
    const given = /^data:?(.*)$/.exec(line);
    if (given) data.push(given[1]);
  }
  const dataText = data.join("\n").trim();
  const eventIsError = /^(?:error|fail|failed)$/i.test(event);
  if (!eventIsError && !dataText) return { kind: "skip" }; // 纯注释/心跳帧，继续等

  let payload;
  let parsed = false;
  if (dataText) {
    try {
      payload = JSON.parse(dataText);
      parsed = true;
    } catch {
      // 非 JSON 的纯文本 data 帧：DevEco 也用这种形态发限流/停机提示。
      if (eventIsError || RATE_LIMIT_TEXT_RE.test(dataText) || isSessionLimit(dataText)) {
        return { kind: "error", error: asApiError(200, { error: { message: dataText, type: event || "upstream_error" } }) };
      }
    }
  }
  if (parsed) {
    const code = payload?.code ?? payload?.error?.code ?? payload?.error_code;
    const broken =
      payload?.success === false ||
      (payload?.error !== undefined &&
        payload?.error !== null &&
        (typeof payload.error === "string"
          ? payload.error.length > 0
          : Boolean(payload.error.message || payload.error.code))) ||
      !isSuccessCode(code);
    if (broken) return { kind: "error", error: asApiError(200, payload, "") };
  }
  return { kind: "content" };
}

function peekSseHead(reader, decoder, signal) {
  return new Promise((resolve, reject) => {
    let text = "";
    let scanned = 0;
    let settled = false;
    const timer = setTimeout(
      () => settle({ text, verdict: { kind: "pending" }, done: false }),
      SSE_HEAD_WAIT_MS,
    );
    timer.unref?.();
    const onAbort = () => settle({ text, verdict: { kind: "pending" }, done: false });
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      resolve(value);
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const pump = async () => {
      try {
        for (;;) {
          if (settled) return;
          const boundary = text.indexOf("\n\n", scanned);
          if (boundary !== -1) {
            const verdict = inspectSseBlock(text.slice(scanned, boundary));
            scanned = boundary + 2;
            // 只跳过心跳/注释帧；遇到第一条真实帧就定性质，绝不把正文帧当错误。
            if (verdict.kind !== "skip") return settle({ text, verdict, done: false });
            continue;
          }
          if (text.length >= SSE_HEAD_BYTES) {
            return settle({ text, verdict: { kind: "pending" }, done: false });
          }
          const { done, value } = await reader.read();
          if (done) {
            const verdict = text.trim() ? { kind: "content" } : { kind: "empty" };
            return settle({ text, verdict, done: true });
          }
          text += decoder.decode(value, { stream: true });
        }
      } catch (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        reject(err);
      }
    };
    void pump();
  });
}
// 流中错误帧转到 ReadableStream 的 error 事件：保留可分类的 status/type，
// 宿主据此判断限流/鉴权，不再统一读成"流断了"。
function surfaceStreamError(err) {
  if (!err?.upstream) return err;
  return Object.assign(new Error(err.message), {
    ...(Number.isFinite(err.status) ? { status: err.status } : {}),
    ...(err.code !== undefined ? { code: err.code } : {}),
    type: err.status === 429 ? "rate_limit_error" : "upstream_error",
  });
}

function responseFromError(err, upstreamText) {
  const status = err?.status ?? 502;
  const headers = new Headers({ "content-type": "application/json" });
  headers.set("X-Magpie-Sign-In", status === 401 ? "expired" : "kept");
  if (status === 429) {
    headers.set("Retry-After", String(retryAfterOf(err) || RATE_LIMIT_RETRY_AFTER_SEC));
    headers.set("X-DevEco-Limit", isSessionLimit(err?.code, err?.message, upstreamText) ? "session" : "rate");
  }
  return new Response(
    JSON.stringify({
      error: {
        message: isSessionLimit(err?.code, err?.message)
          ? rateLimitMessage(err.message)
          : err?.message ?? String(err ?? "DevEco 上游错误"),
        type: status === 429 ? "rate_limit_error" : status === 401 ? "auth_error" : "upstream_error",
        code: err?.code,
      },
    }),
    { status, headers },
  );
}

async function wrapStreamingResponse(
  res,
  onEnd,
  signal,
  { detectHeadError = false, deferTurnEnd = false } = {},
) {
  const decoder = new TextDecoder();
  const reader = res.body ? res.body.getReader() : null;
  let prefix = "";
  let headDone = !!res.body ? false : true;

  if (detectHeadError && reader) {
    const endHead = async () => {
      if (deferTurnEnd) return;
      await Promise.resolve().then(onEnd).catch(() => {});
    };
    let head;
    try {
      head = await peekSseHead(reader, decoder, signal);
    } catch (err) {
      void reader.cancel().catch(() => {});
      await endHead();
      return responseFromError(err, "");
    }
    prefix = head.text;
    headDone = head.done;
    if (head.verdict?.error) {
      // 上游 200 + 首帧错误：必须整条换掉，不能把限流当流内容吞掉。
      void reader.cancel().catch(() => {});
      await endHead();
      return responseFromError(head.verdict.error, prefix);
    }
    if (head.verdict?.kind === "empty") {
      // 上游在吐任何内容前就关了流：这是断流，不是空回答。
      void reader.cancel().catch(() => {});
      await endHead();
      return responseFromError(
        Object.assign(new Error("DevEco 上游在返回任何内容前关闭了流，请重试。"), { status: 502 }),
        prefix,
      );
    }
  }

  let finished = false;
  let finishPromise = null;
  const finish = () => {
    if (!finishPromise) {
      finishPromise = Promise.resolve()
        .then(onEnd)
        .catch(() => {});
    }
    return finishPromise;
  };

  if (!reader) {
    await finish();
    return res;
  }

  const encoder = new TextEncoder();
  let pending = prefix;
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
    void finish();
    try {
      controllerRef?.error(new Error("aborted"));
    } catch {}
  };
  if (signal?.aborted) onAbort();
  else if (signal) signal.addEventListener("abort", onAbort, { once: true });

  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller;
      // 主动把上游读完：轮次的退出（exitSessionQueue + 闸门释放）依赖 EOF，
      // 只在消费者 pull 时读会让"宿主拿到答案就不再读"的流永远不结束，
      // 下一轮就会卡在账号闸门上（实测卡 15 秒）。
      void pump(controller);
    },
    async pull(controller) {
      // 由 start 里的 pump 驱动；这里只为满足流契约。
      void controller;
    },
    cancel(reason) {
      if (finished) return finish();
      finished = true;
      cleanup();
      return reader.cancel(reason).catch(() => {}).then(() => finish());
    },
  });

  async function pump(controller) {
    try {
      for (;;) {
        // 护栏在循环顶部、任何 continue 之前（AC9）。
        if (pending.length > MAX_SSE_CARRY) throw new Error("DevEco SSE carry overflow");
        // 首帧探测已经读掉的那一片先消费，再继续读上游。
        let chunk;
        if (headDone) {
          chunk = { done: true };
        } else if (prefix) {
          chunk = { done: false, value: null };
          prefix = "";
        } else {
          chunk = await Promise.race([reader.read(), idlePromise]);
        }
        if (chunk.done) {
          finished = true;
          if (pending) {
            controller.enqueue(encoder.encode(rewriteContextOverflowSseLine(pending)));
            pending = "";
          }
          cleanup();
          await finish();
          controller.close();
          return;
        }
        if (chunk.value) pending += decoder.decode(chunk.value, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        if (!lines.length) continue;

        // error-first + 能力/正文判定：真实 data 帧才续期，注释帧不续期。
        let realData = false;
        for (const line of lines) {
          const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
          if (/^\s*:/.test(bare)) {
            realData = true;
            continue;
          }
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
              if (bad) {
                // 流中限流帧：带上可分类的元信息，别再把限流当"流断了"。
                const errText = JSON.stringify(payload);
                throw Object.assign(
                  new Error(
                    isSessionLimit(errText)
                      ? rateLimitMessage(payload?.error?.message)
                      : payload?.error?.message ?? "DevEco 上游错误",
                  ),
                  {
                    upstream: true,
                    payload,
                    status: asApiError(200, payload, "").status,
                    code: payload?.error?.code ?? payload?.code,
                  },
                );
              }
            } catch (err) {
              if (err?.upstream) throw err; // 错误帧必须打断流，不能当正文吞
            }
          }
        }
        if (realData) lastDataAt = Date.now();
        const rewritten = lines.map((line) => rewriteContextOverflowSseLine(line)).join("\n") + "\n";
        controller.enqueue(encoder.encode(rewritten));
    }
    } catch (err) {
      if (finished) return;
      finished = true;
      cleanup();
      reader.cancel().catch(() => {});
      await finish();
      // 流中错误帧：把可分类的错误码带进 error 事件，宿主才能判限流/鉴权，
      // 而不是把它读成 "the stream broke off before the model answered"。
      try {
        controller.error(surfaceStreamError(err));
      } catch {}
    }
  }

  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function wrapBodyCompletion(res, onEnd) {
  if (!res.body) {
    await onEnd();
    return res;
  }
  let ended = false;
  let endPromise = null;
  const finish = () => {
    if (!endPromise) endPromise = Promise.resolve().then(onEnd).catch(() => {});
    return endPromise;
  };
  const reader = res.body.getReader();
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (!ended) {
            ended = true;
            await finish();
          }
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        if (!ended) {
          ended = true;
          await finish();
        }
        controller.error(err);
      }
    },
    cancel(reason) {
      if (ended) return finish();
      ended = true;
      return reader.cancel(reason).catch(() => {}).then(() => finish());
    },
  });
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function looksLikeSse(res) {
  if (!res.body) return false;
  const reader = res.clone().body.getReader();
  try {
    const { value } = await reader.read();
    if (!value) return false;
    const text = new TextDecoder().decode(value, { stream: true }).replace(/^\uFEFF/, "");
    return /^\s*(?:data:|event:|id:|retry:|:)/m.test(text);
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function fetchWithTtfbTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const parent = init?.signal;
  const abort = () => controller.abort(parent?.reason);
  if (parent?.aborted) abort();
  else parent?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error("DevEco upstream TTFB timeout")),
    Math.max(1, timeoutMs),
  );
  timer.unref?.();
  return fetchImpl(url, { ...init, signal: controller.signal }).finally(() => {
    clearTimeout(timer);
    parent?.removeEventListener?.("abort", abort);
  });
}

// 200 + JSON 业务错误信封归一（A1）：按响应 content-type 分路，不看请求的 stream 标志。
// stream:true 却回 200+JSON 错误信封是常见形态，原样透传会被上层当正文吞。
function asApiError(status, payload, retryAfter) {
  const err = payload?.error && typeof payload.error === "object" ? payload.error : payload;
  const code = String(err?.code ?? err?.error_code ?? payload?.code ?? "");
  const overflow = normalizeContextOverflowPayload(payload);
  const message =
    overflow?.error?.message ??
    err?.message ??
    payload?.message ??
    "DevEco 上游返回业务错误";
  if (overflow) {
    const out = Object.assign(new Error(message), {
      status: 400,
      code: overflow.error?.code ?? "context_length_exceeded",
      overflow,
    });
    if (retryAfter) out.retryAfter = retryAfter;
    return out;
  }
  const lower = code.toLowerCase();
  const errType = String(err?.type ?? payload?.type ?? "");
  let mapped = status;
  if (/401|unauthor|token.*expire|login.*expire/i.test(code) || /未登录|登录已过期|登录失效/.test(message)) mapped = 401;
  else if (isSessionLimit(code, errType, message) || RATE_LIMIT_TEXT_RE.test(lower + " " + message)) {
    // 上游把新会话限流写成 code 403（UserSessionLimitExceeded）：它是限流不是权限，
    // 映射成 429 + Retry-After，宿主才会换号/退避，而不是当模型级 403 搁置模型。
    mapped = 429;
  }
  else if (/not.*found|model.*not.*support|unsupported|模型.*不支持/.test(lower + message)) mapped = 404;
  else if (mapped === 200) mapped = 502;
  const finalMessage =
    mapped === 429 && isSessionLimit(code, errType, message) ? rateLimitMessage(message) : message;
  const out = Object.assign(new Error(finalMessage), { status: mapped, code: code || undefined });
  if (retryAfter) out.retryAfter = retryAfter;
  return out;
}

async function normalizeBusinessEnvelope(res) {
  if (res.status !== 200) return res;
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!ct.includes("json") && !ct.includes("text/plain")) return res;
  if (await looksLikeSse(res)) return res;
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
    !isSuccessCode(code);
  if (!bad) return res;

  const err = asApiError(200, payload, res.headers.get("retry-after"));
  const headers = new Headers({ "content-type": "application/json" });
  headers.set("X-Magpie-Sign-In", err.status === 401 ? "expired" : "kept");
  if (err.status === 429) {
    headers.set("Retry-After", String(retryAfterOf(err) || RATE_LIMIT_RETRY_AFTER_SEC));
    headers.set("X-DevEco-Limit", "session");
  }
  return new Response(
    err.overflow
      ? JSON.stringify(err.overflow)
      : JSON.stringify({
          error: {
            message: err.message,
            type: err.status === 400 ? "invalid_request_error" : "upstream_error",
            code: err.code,
          },
        }),
    { status: err.status, headers },
  );
}

function retryAfterOf(err) {
  const raw = err?.retryAfter;
  const v = Number(raw);
  if (Number.isFinite(v) && v > 0) return v;
  const at = Date.parse(String(raw ?? ""));
  if (!Number.isFinite(at)) return null;
  return Math.max(1, Math.ceil((at - Date.now()) / 1000));
}

async function normalizeRateLimitResponse(res) {
  if (res.status !== 429 && res.status !== 403) return res;
  let text = "";
  let payload;
  if (res.status === 403) {
    try {
      text = await res.clone().text();
      payload = JSON.parse(text);
    } catch {}
  }
  const detail =
    payload?.error?.message ??
    payload?.message ??
    (typeof payload?.error === "string" ? payload.error : "") ??
    "";
  const sessionLimited = isSessionLimit(detail, text);
  if (res.status === 403 && !sessionLimited && !RATE_LIMIT_TEXT_RE.test(`${detail} ${text}`)) {
    return res;
  }
  const headers = new Headers(res.headers);
  if (!retryAfterOf({ retryAfter: headers.get("retry-after") })) {
    headers.set("Retry-After", String(RATE_LIMIT_RETRY_AFTER_SEC));
  }
  headers.set("X-Magpie-Sign-In", "kept");
  if (sessionLimited) headers.set("X-DevEco-Limit", "session");
  if (res.status === 403) {
    return new Response(
      JSON.stringify({
        error: {
          message: sessionLimited
            ? rateLimitMessage(detail)
            : detail || "DevEco 请求频率超限，请稍后重试。",
          type: "rate_limit_error",
        },
      }),
      { status: 429, headers },
    );
  }
  return new Response(res.body, {
    status: 429,
    statusText: res.statusText,
    headers,
  });
}

// 401 刷新后的重放闸：计费 POST 禁止自动重发（双倍计费）；
// token 刷新使凭据已变，流式按 Chat-Id/Session-Id 幂等，最多放行一次。
function shouldReplayAfter401({ isStream, auth, refreshSucceeded, allowReplay }) {
  if (!allowReplay || !refreshSucceeded || !auth?.refresh) return false;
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
  // 本账号仍然开着的上游会话：会话被新建后必须 exitSessionQueue 才会释放槽位，
  // 进程崩/被宿主杀掉时残留的会话会一直占着，直到上游超时。
  // 撞到"新会话并发超限"时用它做一次自愈（先释放残留，再重试一次）。
  const liveSessions = new Map();
  const renewed = new Map();
  // In-flight single-flight refresh promises keyed by JWT
  const refreshing = new Map();
  // Per-account parsed model catalog keyed by JWT (or "default")
  const catalogs = new Map();
  const catalogLoading = new Map();
  const catalogFetchedAt = new Map();
  const catalogFailedAt = new Map();
  const catalogRetryAt = new Map();
  const usageCache = new Map();
  const usageLoading = new Map();
  const usageFailedAt = new Map();
  const usageFailure = new Map();
  const turnGate = new TurnGate({
    concurrency: Math.max(1, Math.floor(Number(options?.maxConcurrency) || 1)),
    cooldownMs:
      options?.turnCooldownMs === undefined
        ? TURN_COOLDOWN_MS
        : Math.max(0, Number(options.turnCooldownMs) || 0),
    maxQueue:
      options?.turnQueueMax === undefined
        ? TURN_QUEUE_MAX
        : Math.max(0, Math.floor(Number(options.turnQueueMax) || 0)),
  });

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
        .then(async (r) => {
          const text = await r.text().catch(() => "");
          let payload;
          try {
            payload = JSON.parse(text);
          } catch {}
          const code = payload?.code ?? payload?.error?.code ?? payload?.errorCode;
          const bad =
            !r.ok ||
            payload?.success === false ||
            (code !== undefined &&
              code !== null &&
              !OPENAI_SUCCESS_CODES.has(String(code).toLowerCase()));
          if (bad && retriesLeft > 0) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            return attempt(retriesLeft - 1);
          }
          return !bad;
        })
        .catch(() => {
          if (retriesLeft > 0) {
            return new Promise((resolve) => setTimeout(resolve, 500)).then(() =>
              attempt(retriesLeft - 1),
            );
          }
          return false;
        });

    // 返回 true 才算槽位真的释放了：失败的 exit 留在账本里，等下一次限流自愈重放。
    const release = attempt(1).catch(() => false);
    return Promise.race([
      release,
      new Promise((resolve) => {
        const timer = setTimeout(resolve, EXIT_QUEUE_GRACE_MS, false);
        timer.unref?.();
      }),
    ])
      .then((ok) => ok === true)
      .catch(() => false);
  };

  // 撞到"新会话并发超限"时的自愈：先释放本账号还挂着的上游会话槽位，
  // 释放成功（真的还有残留会话）才值得重试一次，否则直接按 429 交回宿主。
  const releaseStaleSessions = async (access, key, keepSessionId) => {
    if (!access) return 0;
    const ledger = liveSessions.get(key);
    if (!ledger?.size) return 0;
    const targets = [...ledger.entries()].filter(([sid]) => sid !== keepSessionId);
    if (!targets.length) return 0;
    const batch = targets.slice(-LIVE_SESSION_LEDGER_MAX);
    const results = await Promise.all(
      batch.map(([sid, meta]) =>
        exitQueue(access, meta.model || "", sid, meta.chatId, meta.taskId)
          .then((ok) => ({ sid, ok }))
          .catch(() => ({ sid, ok: false })),
      ),
    );
    let freed = 0;
    for (const { sid, ok } of results) {
      if (!ok) continue;
      ledger.delete(sid);
      freed++;
    }
    return freed;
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
    let requestedModel = "";
    let isStream = true;
    const isChatCompletions = /\/chat\/completions\/?$/.test(url.pathname);

    if (typeof body === "string" && isChatCompletions) {
      try {
        parsedBody = JSON.parse(body);
        isStream = parsedBody.stream === true;
        requestedModel = typeof parsedBody.model === "string" ? parsedBody.model.trim() : "";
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

    if (isChatCompletions && !upstreamModel) {
      return new Response(
        JSON.stringify({
          error: {
            message: "DevEco 请求缺少有效的 model 字段。",
            type: "invalid_request_error",
          },
        }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );
    }

    const convKey =
      (rawExplicitSession && normalizeAffinityId(rawExplicitSession)) ||
      conversationKey(parsedBody, defaultProject);
    const sessionId = upstreamSessionId(convKey);
    const chatKey = `${accountKey(auth)}:${convKey}`;

    let chatId = chatIds.get(chatKey);
    if (chatId) {
      chatIds.delete(chatKey);
      chatIds.set(chatKey, chatId);
    }
    if (!chatId) {
      if (chatIds.size >= 500) {
        chatIds.delete(chatIds.keys().next().value);
      }
      chatId = hex();
      chatIds.set(chatKey, chatId);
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

    const gateKey = accountKey(auth);
    // 记账：这条会话一旦被上游接受，就必须在结束时 exitSessionQueue 释放槽位。
    {
      const ledger = liveSessions.get(gateKey) ?? new Map();
      ledger.delete(sessionId);
      ledger.set(sessionId, { model: upstreamModel, chatId, taskId });
      while (ledger.size > LIVE_SESSION_LEDGER_MAX) {
        ledger.delete(ledger.keys().next().value);
      }
      liveSessions.set(gateKey, ledger);
    }
    const admitted = await turnGate.acquire(gateKey, init?.signal);
    if (admitted === "abandoned") {
      return new Response(
        JSON.stringify({ error: { message: "请求已取消", type: "canceled" } }),
        {
          status: 499,
          headers: {
            "content-type": "application/json",
            "X-Magpie-Sign-In": "kept",
          },
        },
      );
    }
    if (admitted === "queue-full") {
      return new Response(
        JSON.stringify({
          error: {
            message: "DevEco 请求排队已满，请稍后重试。",
            type: "rate_limit_error",
          },
        }),
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "Retry-After": "2",
            "X-Magpie-Sign-In": "kept",
          },
        },
      );
    }

    let released = false;
    const finishTurn = async () => {
      if (released) return;
      released = true;
      try {
        // 只有 exit 真的成功才销账：失败的会话留在账本里，
        // 下一次撞到"新会话并发超限"时由自愈流程重放 exit 再重试。
        const freed = upstreamModel
          ? await exitQueue(access, upstreamModel, sessionId, chatId, taskId)
          : false;
        if (freed) liveSessions.get(gateKey)?.delete(sessionId);
      } finally {
        turnGate.release(gateKey);
      }
    };

    let res;
    try {
      res = await fetchWithTtfbTimeout(
        fetchImpl,
        url,
        { ...init, headers, body },
        options?.ttfbTimeoutMs ?? UPSTREAM_TTFB_TIMEOUT_MS,
      );
    } catch (err) {
      await finishTurn();
      const canceled = init?.signal?.aborted === true;
      return new Response(
        JSON.stringify({
          error: {
            message: canceled ? "请求已取消" : `DevEco 上游连接失败：${err?.message ?? String(err)}`,
            type: canceled ? "canceled" : "upstream_error",
          },
        }),
        {
          status: canceled ? 499 : 503,
          headers: {
            "content-type": "application/json",
            "X-Magpie-Sign-In": "kept",
          },
        },
      );
    }

    // 先归一 200 + JSON 认证信封，再进入与 HTTP 401 相同的刷新状态机。
    res = await normalizeBusinessEnvelope(res);
    if (res.status === 401 && auth?.refresh) {
      try {
        const refreshedAccess = await accessOf(auth, true);
        if (
          shouldReplayAfter401({
            isStream,
            auth,
            refreshSucceeded: !!refreshedAccess,
            allowReplay: options?.allowAuthReplay === true,
          })
        ) {
          await res.body?.cancel().catch(() => {});
          access = refreshedAccess;
          headers.set("authorization", `Bearer ${access}`);
          res = await fetchWithTtfbTimeout(
            fetchImpl,
            url,
            { ...init, headers, body },
            options?.ttfbTimeoutMs ?? UPSTREAM_TTFB_TIMEOUT_MS,
          );
          const replayHeaders = new Headers(res.headers);
          replayHeaders.set("X-Magpie-Retry", "auth-refresh-once");
          res = new Response(res.body, { status: res.status, statusText: res.statusText, headers: replayHeaders });
        } else if (refreshedAccess) {
          const keptHeaders = new Headers(res.headers);
          keptHeaders.set("X-Magpie-Sign-In", "kept");
          res = new Response(res.body, {
            status: res.status,
            statusText: res.statusText,
            headers: keptHeaders,
          });
        }
      } catch (err) {
        if (err?.signIn === "expired") {
          await finishTurn();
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
        await finishTurn();
        return new Response(
          JSON.stringify({
            error: {
              message: `DevEco 续期失败：${err?.message ?? String(err)}`,
              type: "upstream_error",
            },
          }),
          {
            status: 503,
            headers: {
              "content-type": "application/json",
              "X-Magpie-Sign-In": "kept",
            },
          },
        );
      }
    }

    try {
      const acctCatalog = catalogs.get(accountKey(auth));
      const modelInfo =
        acctCatalog?.allModels?.[upstreamModel] ??
        acctCatalog?.models?.[upstreamModel] ??
        DEFAULT_MODELS[upstreamModel];

      res = await normalizeBusinessEnvelope(res);
      res = await normalizeErrorResponse(res, upstreamModel, modelInfo);
      res = await normalizeRateLimitResponse(res);
      if (res.status === 429) {
        turnGate.defer(
          gateKey,
          (retryAfterOf({ retryAfter: res.headers.get("retry-after") }) || 1) * 1000,
        );
      }

      if (!upstreamModel) {
        await res.clone().text().catch(() => {});
        await finishTurn();
        return res;
      }

      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      let shouldStream = isStream && !!res.body && contentType.includes("text/event-stream");
      if (isStream && res.ok && res.body && !shouldStream) {
        shouldStream = await looksLikeSse(res);
      }
      if (shouldStream) {
        let streamed = await wrapStreamingResponse(res, finishTurn, init?.signal, {
          detectHeadError: res.ok,
          // 首帧限流时要能自愈重试一次，所以这一层先不要把回合结掉。
          deferTurnEnd: true,
        });
        if (
          streamed.status === 429 &&
          streamed.headers.get("x-deveco-limit") === "session" &&
          options?.sessionLimitRecovery !== false &&
          !init?.signal?.aborted
        ) {
          // 残留会话（上次进程被杀/宿主取消）会一直占槽位：先释放，再原样重试一次。
          const freed = await releaseStaleSessions(access, gateKey, sessionId);
          if (freed > 0) {
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, SESSION_LIMIT_RETRY_DELAY_MS);
              timer.unref?.();
            });
            try {
              const retried = await fetchWithTtfbTimeout(
                fetchImpl,
                url,
                { ...init, headers, body },
                options?.ttfbTimeoutMs ?? UPSTREAM_TTFB_TIMEOUT_MS,
              );
              const retriedHeaders = new Headers(retried.headers);
              retriedHeaders.set("X-DevEco-Retry", "session-slot-once");
              streamed = await wrapStreamingResponse(
                new Response(retried.body, {
                  status: retried.status,
                  statusText: retried.statusText,
                  headers: retriedHeaders,
                }),
                finishTurn,
                init?.signal,
                { detectHeadError: retried.ok, deferTurnEnd: true },
              );
            } catch {
              // 重试本身失败就按原来的 429 交回宿主，不掩盖原始限流原因。
            }
          }
          if (streamed.status === 429) {
            turnGate.defer(gateKey, SESSION_LIMIT_GATE_DEFER_MS);
          }
        }
        // 首帧错误已由本层换成普通 JSON 响应，回合必须在这里结束；
        // 真正的流由 wrapStreamingResponse 在读完/取消时结束（不能提前释放槽位）。
        if (streamed.status >= 400) await finishTurn();
        return streamed;
      }

      if (res.status >= 400) {
        await res.clone().text().catch(() => {});
        await finishTurn();
        return res;
      }
      return await wrapBodyCompletion(res, finishTurn);
    } catch (err) {
      await finishTurn();
      return new Response(
        JSON.stringify({
          error: {
            message: `DevEco 响应处理失败：${err?.message ?? String(err)}`,
            type: "upstream_error",
          },
        }),
        {
          status: 502,
          headers: {
            "content-type": "application/json",
            "X-Magpie-Sign-In": "kept",
          },
        },
      );
    }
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

    const notBuilt =
      res.status === 404 ||
      res.status === 501 ||
      (res.status === 401 && body?.code === 124002);
    if (
      (res.status === 401 && body?.code !== 124002) ||
      body?.code === 401 ||
      body?.errorCode === 4016 ||
      body?.errorCode === 5002
    ) {
      throw expiredError("DevEco Code 登录已过期，请重新登录");
    }
    const disabled = res.status === 200 && String(body?.code) === "409";

    if (!notBuilt && !disabled) {
      if (res.status !== 200 || !isSuccessCode(body?.code)) {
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
    for (const [key, fallbackName, fallbackSpan] of [
      ["userHourly", "每小时额度", 3600],
      ["userWeekly", "每周额度", 7 * 86400],
      ["userMonthly", "每月额度", 30 * 86400],
    ]) {
      const w = quota?.data?.[key];
      if (!w?.enabled) continue;
      const pool = summariseQuotaPool(w.usage);
      // 厂商没报真实数就省略 used，绝不填 0（0=已用尽，会把空账号排到队首）。
      if (!pool) continue;
      const at = Date.parse(w.nextResetTime ?? "");
      // periodHours 才是厂商的权威周期：userHourly 实测 periodHours=24、零点重置，
      // 硬写"每小时额度 + 3600"会让卡片上出现"每小时额度…4 分钟后重置"这种自相矛盾。
      const hours = Number(w.periodHours);
      const hasHours = Number.isFinite(hours) && hours > 0;
      windows.push({
        name: hasHours ? quotaWindowName(hours, fallbackName) : fallbackName,
        // 上游把额度按模型拆成 N 份、但每份都是同一个共享池的镜像：
        // used 用池比例参与路由，display 直接把"总额度/已用/剩余"写成一行。
        used: Math.min(100, Math.max(0, (pool.used / pool.total) * 100)),
        amount: pool.used,
        limit: pool.total,
        display:
          `总额度 ${fmtNum(pool.total)} · 已用 ${fmtNum(pool.used)}` +
          ` · 剩余 ${fmtNum(Math.max(0, pool.total - pool.used))}`,
        unit: "tokens",
        span: hasHours ? Math.round(hours * 3600) : fallbackSpan,
        ...(Number.isFinite(at) ? { resetsAt: new Date(at).toISOString() } : {}),
      });
    }
    if (!windows.length) throw new Error("DevEco 未返回任何可用额度窗口");
    // 只读诊断：credit/query 当前回 `code 124002 用户修改的审核状态非法`（HTTP 401），
    // 插件已回退到 queryUsageQuota；把原因写进 aside，方便判断积分制是否真开通过。
    const creditNote = notBuilt
      ? "积分接口未对该账号开通（credit/query 回 401/124002），额度按新会话周期计算"
      : "积分余额接口不可用，已改用小时/周/月额度窗口";
    return {
      plan: "DevEco Code 新会话额度",
      windows,
      aside: creditNote,
    };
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
        const key = accountKey(auth);
        const cached = catalogs.get(key);
        if (cached && now() - (catalogFetchedAt.get(key) ?? 0) < CATALOG_TTL_MS) {
          return Object.keys(cached.models).length ? cached.models : provider.models;
        }
        if (now() < (catalogRetryAt.get(key) ?? 0)) {
          return provider.models;
        }
        const loading = catalogLoading.get(key);
        if (loading) return loading;

        const load = (async () => {
          let access = await accessOf(auth);
          const requestModels = () =>
            fetchImpl(
              `${ENDPOINTS.studio}/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.${CLIENT_VERSION}`,
              {
                headers: {
                  Authorization: `Bearer ${access}`,
                  "Content-Type": "application/json",
                },
                signal: AbortSignal.timeout(15_000),
              },
            );
          let res = await requestModels();

          if (res.status === 401) {
            access = await accessOf(auth, true);
            res = await requestModels();
          }
          if (res.status === 401) {
            throw expiredError("华为账号登录已失效（HTTP 401），请重新登录");
          }
          if (!res.ok) {
            catalogFailedAt.set(key, now());
            const retrySec = retryAfterOf({ retryAfter: res.headers.get("retry-after") });
            catalogRetryAt.set(
              key,
              now() + Math.max(CATALOG_FAIL_TTL_MS, (retrySec || 30) * 1000),
            );
            return provider.models;
          }

          let body;
          try {
            body = await res.json();
          } catch {
            catalogFailedAt.set(key, now());
            catalogRetryAt.set(key, now() + CATALOG_FAIL_TTL_MS);
            return provider.models;
          }

          const parsed = parseModelConfig(body);
          catalogs.set(key, parsed);
          catalogFetchedAt.set(key, now());
          catalogFailedAt.delete(key);
          catalogRetryAt.delete(key);
          return Object.keys(parsed.models).length ? parsed.models : provider.models;
        })()
          .catch((err) => {
            catalogFailedAt.set(key, now());
            catalogRetryAt.set(key, now() + CATALOG_FAIL_TTL_MS);
            if (err?.signIn === "expired") throw err;
            return provider.models;
          })
          .finally(() => {
            catalogLoading.delete(key);
          });

        catalogLoading.set(key, load);
        return load;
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
        if (auth?.type !== "oauth" || !auth.refresh) {
          return {
            baseURL: maasBase(),
            fetch: async () =>
              new Response(
                JSON.stringify({
                  error: { message: "请先登录华为 DevEco 账号。", type: "auth_error" },
                }),
                {
                  status: 401,
                  headers: {
                    "content-type": "application/json",
                    "X-Magpie-Sign-In": "expired",
                  },
                },
              ),
          };
        }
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
        const key = accountKey(auth);
        const cached = usageCache.get(key);
        if (cached && now() - cached.at < USAGE_SUCCESS_TTL_MS) return cached.value;
        const failedAt = usageFailedAt.get(key);
        if (failedAt && now() - failedAt < USAGE_FAIL_TTL_MS) {
          return usageFailure.get(key) ?? { windows: [], error: "额度读取失败", signIn: "kept" };
        }
        const loading = usageLoading.get(key);
        if (loading) return loading;

        const load = (async () => {
          try {
            const access = await accessOf(auth);
            const value = await usageOf(access);
            const result = {
              ...value,
              ...(auth.username ? { user: auth.username } : {}),
            };
            usageCache.set(key, { at: now(), value: result });
            usageFailedAt.delete(key);
            usageFailure.delete(key);
            return result;
          } catch (err) {
            const result = {
              error: err?.message ?? String(err),
              windows: [],
              signIn: err?.signIn === "expired" ? "expired" : "kept",
            };
            usageFailedAt.set(key, now());
            usageFailure.set(key, result);
            return result;
          }
        })().finally(() => {
          usageLoading.delete(key);
        });

        usageLoading.set(key, load);
        return load;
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
