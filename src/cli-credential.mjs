// 从本机 DevEco Code CLI 的登录态读取凭据（路线 A）。
// 只读取、只在内存返回，绝不打印明文 token，绝不写回任何凭据文件。
// 参考：muzi131313/magpie-deveco-plugin src/token.mjs、441777523/src/local.mjs。
import { createDecipheriv } from "node:crypto";

export const DEVECO_STUDIO = "https://cn.devecostudio.huawei.com";

function gcmDecrypt(key, env, field) {
  if (!env || !env.iv || !env.authTag) throw new Error("本机 DevEco 凭据字段缺失");
  const value = env[field] ?? env.ciphertext ?? env.encryptedDek;
  if (!value) throw new Error("本机 DevEco 凭据密文字段缺失");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"));
  d.setAuthTag(Buffer.from(env.authTag, "base64"));
  return Buffer.concat([d.update(Buffer.from(value, "base64")), d.final()]);
}

async function readJson(fs, p) {
  const text = await fs.readFile(p, "utf8");
  return JSON.parse(text);
}

/**
 * 返回 { access, jwt, expires, username, metadata } 或 null。
 * 通过注入 fs/os/path 便于测试；默认 Node ESM 动态 import。
 */
export async function readLocalCliCredential({ fsImpl, osImpl, pathImpl, home } = {}) {
  const fs = fsImpl ?? (await import("node:fs/promises")).default;
  const os = osImpl ?? (await import("node:os")).default;
  const path = pathImpl ?? (await import("node:path")).default;
  const root = home ?? process.env.DEVECO_HOME ?? os.homedir();

  const authFile = path.join(root, ".local", "share", "deveco", "auth.json");
  const dekFile = path.join(root, ".config", "deveco", "token.dek");
  const tokenFile = path.join(root, ".config", "deveco", "token.enc");
  const keysDir = path.join(root, ".config", "deveco", "keys");

  let rec;
  try {
    rec = (await readJson(fs, authFile)).deveco;
  } catch {
    return null;
  }
  if (!rec || rec.type !== "oauth" || !rec.access) return null;

  const dekEnv = await readJson(fs, dekFile);
  const kekId = String(dekEnv.kekId || "kek-v1").replace(/[^a-zA-Z0-9_-]/g, "");
  const kek = await fs.readFile(path.join(keysDir, `${kekId}.bin`));
  if (kek.length !== 32) return null;
  const dek = gcmDecrypt(kek, dekEnv, "encryptedDek");
  if (dek.length !== 32) return null;

  let access = "";
  try {
    access = gcmDecrypt(dek, rec.access, "ciphertext").toString("utf8");
  } catch {
    return null;
  }
  if (!access) return null;

  let jwt = "";
  try {
    jwt = gcmDecrypt(dek, await readJson(fs, tokenFile), "ciphertext").toString("utf8");
  } catch {
    // token.enc 缺失不影响当前 access 的使用，只是无法自续期。
  }

  let username = "";
  if (jwt) {
    try {
      const p = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
      username = typeof p.userName === "string" ? p.userName.trim() : "";
    } catch {
      jwt = "";
    }
  }

  return {
    access,
    jwt,
    expires: Number(rec.expires) || 0,
    isRealName: rec.isRealName === true,
    username,
  };
}

export function jwtExpiry(jwt) {
  if (!jwt) return 0;
  try {
    const p = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
    return Number(p.exp) ? Number(p.exp) * 1000 : 0;
  } catch {
    return 0;
  }
}

/** 用长期 JWT 刷新 accessToken；返回 { access, expires } 或抛错。 */
export async function refreshLocalCliAccess(fetchImpl, jwt, fetchOptions = {}) {
  if (!jwt) throw new Error("本机 DevEco CLI 未保存可续期的 JWT，请在 CLI 重新扫码登录");
  const exp = jwtExpiry(jwt);
  if (exp && Date.now() >= exp) {
    throw new Error("本机 DevEco CLI 的 JWT 已过期，请在 CLI 重新扫码登录");
  }
  const res = await fetchImpl(
    `${DEVECO_STUDIO}/authrouter/auth/api/jwToken/check`,
    {
      headers: { refresh: "true", jwtToken: jwt },
      signal: AbortSignal.timeout(30_000),
      ...fetchOptions,
    },
  );
  if (res.status === 401 || res.status === 403) {
    throw new Error("本机 DevEco CLI 登录态已失效，请在 CLI 重新扫码登录");
  }
  if (!res.ok) throw new Error(`DevEco token 续期失败（HTTP ${res.status}）`);
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error("DevEco token 续期返回了非 JSON 响应");
  }
  const info = body?.userInfo;
  if (!body?.status || !info?.accessToken) throw new Error("DevEco token 续期未返回 accessToken");
  return { access: info.accessToken, expires: Date.now() + 30 * 60 * 1000 };
}
