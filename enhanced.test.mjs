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

  test("流式 chat 401 刷新后最多重放一次", async () => {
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
    assert.equal(calls, 2, "流式允许刷新后一次重放");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-magpie-retry"), "auth-refresh-once");
    await res.text();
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
