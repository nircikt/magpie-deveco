// 增强回归测试：覆盖 dsh-plugin-dev §8 五处零 bug 门补丁。
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { _internal } from "./index.mjs";
import {
  ALL_MODALITIES,
  DEFAULT_MODELS,
  TEXT_ONLY,
  parseModelConfig,
} from "./normalize.mjs";

const { createPlugin } = _internal;
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const makeJwt = (claims = {}) =>
  `${b64url({ alg: "HS256" })}.${b64url({ userId: "1234567", userName: "alice", exp: 1999999999, ...claims })}.sig`;
const JWT = makeJwt();
const AUTH = { type: "oauth", key: "x", refresh: JWT, access: "a", expires: Date.now() + 3_600_000, username: "alice" };
const jsonRes = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const okJwt = () =>
  jsonRes(200, { status: true, userInfo: { accessToken: "fresh", refreshToken: JWT, realName: true, nationalCode: "CN" } });

function fiveBooleans(shape) {
  for (const k of ALL_MODALITIES) assert.equal(typeof shape?.[k], "boolean", `missing boolean ${k}`);
}

describe("增强 1：capabilities 五类布尔", () => {
  test("DEFAULT_MODELS 每条五模态布尔写全", () => {
    for (const [id, m] of Object.entries(DEFAULT_MODELS)) {
      fiveBooleans(m.capabilities.input);
      fiveBooleans(m.capabilities.output);
      assert.equal(typeof m.capabilities.toolcall, "boolean", `${id} toolcall`);
    }
  });
  test("动态 modelConfig 产出 capabilities 五模态布尔写全", () => {
    const parsed = parseModelConfig({
      code: 200,
      body: { inner_models: [{ group_name_cn: "G", model_configs: [
        { model_id: "X", thinking_mode: "on", tool_call_mode: "tool_calls", input_modalities: ["text", "image"], output: 8192, context_window: 100000 },
      ] }] },
    });
    fiveBooleans(parsed.models.X.capabilities.input);
    fiveBooleans(parsed.models.X.capabilities.output);
    assert.equal(parsed.models.X.capabilities.input.image, true);
    assert.equal(parsed.models.X.capabilities.input.audio, false);
    assert.deepEqual(parsed.models.X.capabilities.output, TEXT_ONLY);
  });
});

describe("增强 2：401 刷新后计费 POST 不重放", () => {
  test("非流式 chat 401 只打上游一次", async () => {
    let calls = 0;
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("jwToken/check")) return okJwt();
      if (u.includes("modelConfig")) return jsonRes(200, { code: 200, body: { inner_models: [] } });
      if (u.includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      calls++;
      return jsonRes(401, { error: { message: "expired" } });
    };
    const p = createPlugin({ fetchImpl });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "GLM-5.3", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(calls, 1, "非流式生成 POST 不得重放");
    assert.equal(res.status, 401);
  });

  test("流式 chat 401 默认不自动重放计费 POST", async () => {
    let calls = 0;
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("jwToken/check")) return okJwt();
      if (u.includes("modelConfig")) return jsonRes(200, { code: 200, body: { inner_models: [] } });
      if (u.includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      calls++;
      return calls === 1
        ? jsonRes(401, { error: { message: "expired" } })
        : new Response('delta":{"content":"ok"}}]}\n\]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const p = createPlugin({ fetchImpl });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(calls, 1, "默认不得自动重放");
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept");
    await res.text();
  });

  test("显式 allowAuthReplay 后流式 401 最多重放一次", async () => {
    let calls = 0;
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("jwToken/check")) return okJwt();
      if (u.includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      calls++;
      return calls === 1
        ? jsonRes(401, { error: { message: "expired" } })
        : new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
    };
    const p = createPlugin({ fetchImpl, options: { allowAuthReplay: true } });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(calls, 2);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-magpie-retry"), "auth-refresh-once");
    await res.text();
  });

  test("200 JSON 认证信封也会触发刷新且默认不重放", async () => {
    let chatCalls = 0;
    let refreshCalls = 0;
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("jwToken/check")) {
        refreshCalls++;
        return okJwt();
      }
      if (u.includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      chatCalls++;
      return jsonRes(200, { code: 401, message: "登录已过期" });
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(chatCalls, 1);
    assert.equal(refreshCalls, 1);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept");
  });
});

describe("增强 3：200 + JSON 业务错误信封归一（A1）", () => {
  test("stream:true 收到 JSON 错误信封被归一为真实错误状态", async () => {
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("modelConfig")) return jsonRes(200, { code: 200, body: { inner_models: [] } });
      if (u.includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      return jsonRes(200, { error: { code: "model_not_found", message: "模型不存在" } });
    };
    const p = createPlugin({ fetchImpl });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 404, "业务码必须变真实 HTTP 状态，不能被当 200 正文吞");
    const body = await res.json();
    assert.match(body.error.message, /模型不存在/);
  });

  test("200 + JSON 成功信封不误伤", async () => {
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("modelConfig")) return jsonRes(200, { code: 200, body: { inner_models: [] } });
      if (u.includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      return jsonRes(200, { code: 200, choices: [{ message: { content: "ok" } }] });
    };
    const p = createPlugin({ fetchImpl });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader("https://x/sse/codeGenie/maas/v2/no-stream/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "GLM-5.3", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
  });

  test("200 + OverLimitRequestBody 是上下文错误，不得伪装成 429", async () => {
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      return jsonRes(200, {
        type: "error",
        error: {
          type: "OverLimitRequestBody",
          code: "400",
          message: "当前对话达到上下文容量上限",
        },
      });
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, "context_length_exceeded");
    assert.equal(body.error.type, "invalid_request_error");
  });
});

describe("增强 4：SSE 真实 data 帧驱动", () => {
  test("多帧 SSE 正文完整透传且内容不丢", async () => {
    const sse = 'delta":{"content":"a"}}]}\n\{"delta":{"content":"b"}}]}\n\]\n\n';
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("modelConfig")) return jsonRes(200, { code: 200, body: { inner_models: [] } });
      if (u.includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const p = createPlugin({ fetchImpl });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const text = await res.text();
    assert.match(text, /"content":"a"/);
    assert.match(text, /"content":"b"/);
  });
});

const waitFor = async (predicate, timeoutMs = 1_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe("增强 5：DevEco 队列与限流", () => {
  test("流式取消也会调用 exitSessionQueue 且最多一次", async () => {
    let exitCalls = 0;
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) {
        exitCalls++;
        return jsonRes(200, { code: 200 });
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'),
            );
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const abort = new AbortController();
    const res = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", {
      method: "POST",
      signal: abort.signal,
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const body = res.text().catch(() => "");
    abort.abort();
    await body;
    await waitFor(() => exitCalls === 1);
    assert.equal(exitCalls, 1);
  });

  test("exitSessionQueue 完成后才允许下一轮开始", async () => {
    const order = [];
    let chats = 0;
    const fetchImpl = async (url) => {
      const textUrl = String(url);
      if (textUrl.includes("exitSessionQueue")) {
        order.push("exit");
        await new Promise((resolve) => setTimeout(resolve, 20));
        return jsonRes(200, { code: 200 });
      }
      chats++;
      order.push(`chat${chats}`);
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const p = createPlugin({
      fetchImpl,
      timezone: () => "Asia/Shanghai",
      options: { turnCooldownMs: 0 },
    });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const request = {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    };
    await (await loader("https://x/sse/codeGenie/maas/v2/chat/completions", request)).text();
    await (await loader("https://x/sse/codeGenie/maas/v2/chat/completions", request)).text();
    assert.deepEqual(order, ["chat1", "exit", "chat2", "exit"]);
  });

  test("上游 429 缺失 Retry-After 时补齐", async () => {
    let exitCalls = 0;
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) {
        exitCalls++;
        return jsonRes(200, { code: 200 });
      }
      return jsonRes(429, {
        error: { message: "New session request rate exceeded. Please retry later." },
      });
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "20");
    await waitFor(() => exitCalls === 1);
  });

  test("模型目录请求单飞且命中 TTL 缓存", async () => {
    let modelsCalls = 0;
    const fetchImpl = async (url) => {
      if (!String(url).includes("modelConfig")) throw new Error("unexpected request");
      modelsCalls++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return jsonRes(200, {
        code: 200,
        body: {
          inner_models: [
            {
              group_name_cn: "G",
              model_configs: [
                {
                  model_id: "GLM-5.3",
                  thinking_mode: "on",
                  tool_call_mode: "tool_calls",
                  input_modalities: ["text"],
                  output: 8192,
                  context_window: 100000,
                },
              ],
            },
          ],
        },
      });
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const auth = { ...AUTH, expires: Date.now() + 3_600_000 };
    const provider = { models: { fallback: true } };
    const [first, second] = await Promise.all([
      p.provider.models(provider, { auth }),
      p.provider.models(provider, { auth }),
    ]);
    assert.equal(modelsCalls, 1);
    assert.ok(first["GLM-5.3"]);
    assert.equal(second["GLM-5.3"].id, "GLM-5.3");
    await p.provider.models(provider, { auth });
    assert.equal(modelsCalls, 1);
  });

  test("403 New session request rate exceeded 归一为 429", async () => {
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      return jsonRes(403, {
        error: { message: "New session request rate exceeded. Please retry later." },
      });
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "20");
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept");
  });

  test("TTFB 超时会释放闸门并允许下一轮", async () => {
    let chatCalls = 0;
    const fetchImpl = async (url, init) => {
      if (String(url).includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      chatCalls++;
      if (chatCalls === 1) {
        return new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
        });
      }
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const p = createPlugin({
      fetchImpl,
      timezone: () => "Asia/Shanghai",
      options: { ttfbTimeoutMs: 20, turnCooldownMs: 0 },
    });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const request = {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    };
    const first = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", request);
    assert.equal(first.status, 503);
    const second = await loader("https://x/sse/codeGenie/maas/v2/chat/completions", request);
    assert.equal(second.status, 200);
    await second.text();
  });

  test("非流式响应在 body 被读取后才释放服务端队列", async () => {
    let exitCalls = 0;
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) {
        exitCalls++;
        return jsonRes(200, { code: 200 });
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
                ),
              );
              controller.close();
            }, 20);
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader("https://x/sse/codeGenie/maas/v2/no-stream/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "GLM-5.3", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(exitCalls, 0);
    await res.text();
    await waitFor(() => exitCalls === 1);
  });
});
// --- 2026-12-26 抓包复现的两处缺陷回归 -------------------------------------
// 上游把"新会话并发超限"写成 HTTP 200 + SSE 首帧 event: error
// （data 里 type=UserSessionLimitExceeded、code=403），插件原先把首帧当普通错误抛，
// 宿主只能看到 "the stream broke off before the model answered"。
const NL = String.fromCharCode(10);
const frame = (...rows) => rows.join(NL) + NL + NL;

const LIMIT_JSON =
  '{"error":{"message":"New session request rate exceeded. Please retry later or set up a custom model.","type":"UserSessionLimitExceeded","code":"403"}}';
const SESSION_LIMIT_FRAME = frame("id: 0", "data: ", "event: error", "data: " + LIMIT_JSON);

const sseResponse = (chunks) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );

const chatRequest = {
  method: "POST",
  body: JSON.stringify({ model: "GLM-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
};
const CHAT_URL = "https://x/sse/codeGenie/maas/v2/chat/completions";
const CONTENT_FRAME = frame(
  "id: 0",
  'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"p"}}]}',
);

describe("增强 6：200 + SSE 首帧 event:error 必须归成真实状态码", () => {
  test("首帧限流帧 → 429 + Retry-After + X-DevEco-Limit: session，正文可操作", async () => {
    let chatCalls = 0;
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      chatCalls++;
      return sseResponse([SESSION_LIMIT_FRAME]);
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader(CHAT_URL, chatRequest);
    assert.equal(chatCalls, 1, "限流不得重放计费 POST");
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "20");
    assert.equal(res.headers.get("x-deveco-limit"), "session");
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept");
    const body = await res.json();
    assert.equal(body.error.type, "rate_limit_error");
    assert.match(body.error.message, /新会话并发已达上限/);
    assert.match(body.error.message, /账号本身没坏/);
  });

  test("限流帧跨分片到达也能判出", async () => {
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      return sseResponse([
        frame("id: 0", "data: ", "event: error", "data: " + LIMIT_JSON.slice(0, 40)),
        LIMIT_JSON.slice(40) + NL + NL,
      ]);
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader(CHAT_URL, chatRequest);
    assert.equal(res.status, 429);
  });

  test("首帧是正常正文片时原样透传且不丢字节", async () => {
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      return sseResponse([
        CONTENT_FRAME,
        frame("id: 1", 'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"ong"}}]}'),
        frame("id: 2", "data: [DONE]"),
      ]);
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader(CHAT_URL, chatRequest);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes('"content":"p"'), "首帧正文不得被首帧探测吞掉");
    assert.ok(text.includes('"content":"ong"'));
    assert.ok(text.includes("[DONE]"));
  });

  test("心跳注释帧先到时不会误判，正文照旧", async () => {
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      return sseResponse([frame(": ping"), CONTENT_FRAME, frame("id: 1", "data: [DONE]")]);
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader(CHAT_URL, chatRequest);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes(": ping"));
    assert.ok(text.includes('"content":"p"'));
  });

  test("上游吐任何内容前就关流 → 502 而不是空回答", async () => {
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      return sseResponse([]);
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader(CHAT_URL, chatRequest);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.match(body.error.message, /关闭了流/);
  });

  test("流中后到的限流帧：error 事件带 429 语义而不是裸断流", async () => {
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      return sseResponse([CONTENT_FRAME, SESSION_LIMIT_FRAME]);
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader(CHAT_URL, chatRequest);
    assert.equal(res.status, 200);
    await assert.rejects(
      () => res.text(),
      (err) => {
        assert.match(err.message, /新会话并发已达上限/);
        assert.equal(err.status, 429);
        assert.equal(err.type, "rate_limit_error");
        assert.equal(err.code, "403");
        return true;
      },
    );
  });
});

describe("增强 7：额度窗口给出总额度与已用绝对值", () => {
  test("按模型拆分的镜像 usage 取池值，display 是「已用 / 总额度」", async () => {
    const usageMap = {};
    for (const id of ["glm-5.3", "deepseek-v4.1-flash", "openpangu"]) {
      usageMap[id] = { total: 500000000, used: 22319024, remaining: 477680976 };
    }
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("/codeGenie/credit/query")) {
        return jsonRes(401, { code: 124002, message: "用户修改的审核状态非法" });
      }
      if (u.includes("/sse/codeGenie/queryUsageQuota")) {
        return jsonRes(200, {
          code: 200,
          message: "success",
          data: {
            userMonthly: { enabled: false },
            userWeekly: { enabled: false },
            userHourly: {
              enabled: true,
              nextResetTime: "2026-12-27 00:00:00",
              periodHours: 24,
              usage: usageMap,
            },
          },
        });
      }
      return jsonRes(200, {});
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const auth = { ...AUTH, expires: Date.now() + 3_600_000 };
    const usage = await p.auth.usage(() => Promise.resolve(auth));
    assert.equal(usage.windows.length, 1);
    const [win] = usage.windows;
    assert.equal(win.name, "每日额度", "periodHours=24 必须叫每日额度");
    assert.equal(win.limit, 500000000, "不得把一个池乘上模型数量");
    assert.equal(win.amount, 22319024);
    assert.equal(win.span, 86400, "span 必须跟 periodHours 走");
    assert.equal(win.unit, "tokens");
    assert.equal(win.display, "总额度 500,000,000 · 已用 22,319,024 · 剩余 477,680,976");
    assert.ok(Math.abs(win.used - 4.4638048) < 1e-6);
    assert.equal(win.resetsAt, new Date("2026-12-27 00:00:00").toISOString());
    assert.match(usage.aside, /积分/);
  });

  test("上游没报真实数值时不虚报 used=0", async () => {
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("/codeGenie/credit/query")) return jsonRes(200, { code: 409 });
      return jsonRes(200, {
        data: { userHourly: { enabled: true, usage: { "m-1": { total: 0, used: 0 } } } },
      });
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai" });
    const auth = { ...AUTH, expires: Date.now() + 3_600_000 };
    const usage = await p.auth.usage(() => Promise.resolve(auth));
    assert.equal(usage.windows.length, 0);
    assert.match(usage.error, /额度窗口/);
  });
// exit 失败 → 会话留在账本 → 下一次撞限流时先重放 exit 再重试一次。

});

describe("增强 8：新会话限流自愈（释放残留槽位后重试一次）", () => {
  test("exit 曾失败的会话在下次限流时被释放并重试成功", async () => {
    const events = [];
    let chatPhase = 0;
    let exitShouldFail = true;
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("exitSessionQueue")) {
        events.push(exitShouldFail ? "exit-fail" : "exit-ok");
        return exitShouldFail ? jsonRes(500, { code: 500, message: "busy" }) : jsonRes(200, { code: 200 });
      }
      chatPhase++;
      events.push("chat" + chatPhase);
      if (chatPhase === 1) return sseResponse([CONTENT_FRAME, frame("id: 1", "data: [DONE]")]);
      if (chatPhase === 2) return sseResponse([SESSION_LIMIT_FRAME]);
      return sseResponse([CONTENT_FRAME, frame("id: 1", "data: [DONE]")]);
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai", options: { turnCooldownMs: 0 } });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;

    // 第一轮：正常出流，但 exitSessionQueue 被上游拒（槽位没释放，账本保留）。
    const first = await loader(CHAT_URL, { ...chatRequest, headers: { "x-deveco-session": "ses-a" } });
    assert.equal(first.status, 200);
    await first.text();
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.ok(events.includes("exit-fail"), "第一轮 exit 必须被判失败");
    assert.equal(events.filter((e) => e.startsWith("chat")).length, 1);

    // 第二轮：撞限流 → 自愈重放 exit(ses-a) 成功 → 退避 → 原样重试一次。
    exitShouldFail = false;
    const second = await loader(CHAT_URL, { ...chatRequest, headers: { "x-deveco-session": "ses-b" } });
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("x-deveco-retry"), "session-slot-once");
    assert.equal(events.filter((e) => e.startsWith("chat")).length, 3, "只允许重试一次");
    assert.ok(events.includes("exit-ok"), "重试前必须真的释放过残留会话");
    const text = await second.text();
    assert.ok(text.includes('"content":"p"'));
  });

  test("没有残留会话时不重试，直接 429", async () => {
    let chatCalls = 0;
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) return jsonRes(200, { code: 200 });
      chatCalls++;
      return sseResponse([SESSION_LIMIT_FRAME]);
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai", options: { turnCooldownMs: 0 } });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;
    const res = await loader(CHAT_URL, { ...chatRequest, headers: { "x-deveco-session": "ses-only" } });
    assert.equal(res.status, 429);
    assert.equal(chatCalls, 1);
    assert.equal(res.headers.get("x-deveco-retry"), null);
  });
});

// 宿主拿到答案就不再读流是常态：轮次的退出/闸门释放不能依赖消费者把流读完。
describe("增强 9：宿主不读完流也必须释放槽位与闸门", () => {
  test("不消费响应体时 exitSessionQueue 仍被调用，下一轮不被闸门卡住", async () => {
    let chatCalls = 0;
    let exitCalls = 0;
    const fetchImpl = async (url) => {
      if (String(url).includes("exitSessionQueue")) {
        exitCalls++;
        return jsonRes(200, { code: 200 });
      }
      chatCalls++;
      return sseResponse([CONTENT_FRAME, frame("id: 1", "data: [DONE]")]);
    };
    const p = createPlugin({ fetchImpl, timezone: () => "Asia/Shanghai", options: { turnCooldownMs: 0 } });
    const loader = (await p.auth.loader(() => Promise.resolve(AUTH))).fetch;

    const first = await loader(CHAT_URL, { ...chatRequest, headers: { "x-deveco-session": "ses-lazy" } });
    assert.equal(first.status, 200);
    // 故意不读 body。
    const deadline = Date.now() + 2000;
    while (exitCalls === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(exitCalls, 1, "未消费的流也必须归还槽位");

    const started = Date.now();
    const second = await loader(CHAT_URL, { ...chatRequest, headers: { "x-deveco-session": "ses-next" } });
    assert.equal(second.status, 200);
    assert.ok(Date.now() - started < 1500, "闸门不得因为上一轮没被读完而卡住");
    assert.equal(chatCalls, 2);
    await second.text();
  });
});
