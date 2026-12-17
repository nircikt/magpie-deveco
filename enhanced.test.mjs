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
