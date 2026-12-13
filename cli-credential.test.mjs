import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { readLocalCliCredential, jwtExpiry, refreshLocalCliAccess } from "./src/cli-credential.mjs";

function gcmEnc(key, plain) {
  const iv = Buffer.alloc(12, 7);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const out = Buffer.concat([c.update(plain), c.final()]);
  return { ciphertext: out.toString("base64"), iv: iv.toString("base64"), authTag: c.getAuthTag().toString("base64") };
}

const kek = Buffer.alloc(32, 1);
const dek = Buffer.alloc(32, 2);
const jwt = `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ userName: "tester", exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.sig`;

function fakeFs() {
  const files = {
    "/home/.config/deveco/keys/kek-v1.bin": kek,
    "/home/.config/deveco/token.dek": JSON.stringify({ kekId: "kek-v1", ...gcmEnc(kek, dek) }),
    "/home/.config/deveco/token.enc": JSON.stringify(gcmEnc(dek, Buffer.from(jwt))),
    "/home/.local/share/deveco/auth.json": JSON.stringify({ deveco: {
      type: "oauth", isRealName: true, expires: Date.now() + 1_800_000,
      access: gcmEnc(dek, Buffer.from("a".repeat(136))),
    } }),
  };
  return {
    readFile: async (p) => {
      if (!(p in files)) throw new Error("ENOENT " + p);
      return files[p];
    },
  };
}

const pathImpl = {
  join: (...parts) => parts.join("/"),
};

describe("本机 CLI 凭据读取", () => {
  test("解密两层 GCM 后拿到 access / jwt / 元数据", async () => {
    const c = await readLocalCliCredential({
      fsImpl: fakeFs(), pathImpl, osImpl: { homedir: () => "/home" },
    });
    assert.equal(c.access.length, 136);
    assert.equal(c.jwt, jwt);
    assert.equal(c.isRealName, true);
    assert.equal(c.username, "tester");
    assert.ok(jwtExpiry(c.jwt) > Date.now());
  });

  test("缺文件时安全返回 null", async () => {
    const c = await readLocalCliCredential({
      fsImpl: { readFile: async () => { throw new Error("ENOENT"); } },
      pathImpl, osImpl: { homedir: () => "/missing" },
    });
    assert.equal(c, null);
  });

  test("jwtExpiry 对非法 JWT 返回 0", () => {
    assert.equal(jwtExpiry("not-a-jwt"), 0);
  });

  test("HTTP 续期解析 accessToken", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ status: true, userInfo: { accessToken: "fresh-access" } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    };
    const out = await refreshLocalCliAccess(fetchImpl, jwt);
    assert.equal(out.access, "fresh-access");
    assert.match(calls[0].url, /jwToken\/check$/);
    assert.equal(calls[0].init.headers.refresh, "true");
    assert.equal(calls[0].init.headers.jwtToken, jwt);
  });
});
