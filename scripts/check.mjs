// 发布前自检 —— 动态 import 真调用 + 契约真值断言 + 全源码安全扫描
// 用法：node scripts/check.mjs   （退出码 0 = 全过）
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const problems = [];
const ok = [];
const check = (cond, label) => (cond ? ok : problems).push(label);

// 1. manifest
check(pkg.type === "module", "package.json type=module");
check(pkg.main === "./index.mjs", "main 指向 index.mjs");
check(!!pkg.magpie?.name, "magpie.name 存在");
check(!!pkg.magpie?.icon, "magpie.icon 存在");
check(!(pkg.files ?? []).some((f) => f.includes("verify-release")), "发布工具不入包");

// 2. SVG 图标可解码且闭合
const icon = String(pkg.magpie?.icon ?? "");
let svg = "";
try { svg = Buffer.from(icon.split(",")[1], "base64").toString("utf8"); } catch {}
check(svg.includes("<svg") && svg.includes("</svg>"), "SVG 图标可解码且闭合");
const dq = (svg.match(/"/g) ?? []).length;
const sq = (svg.match(/'/g) ?? []).length;
check(dq % 2 === 0 && sq % 2 === 0, `SVG 引号成对 (":${dq} ',:${sq})`);

// 3. 入口仅一个插件工厂 + 钩子形状 + 真调用
const mod = await import(new URL("../index.mjs", import.meta.url));
const factories = Object.entries(mod).filter(([, v]) => typeof v === "function" && v !== mod._internal?.createPlugin);
check(factories.length === 1, `入口只导出一个插件工厂（${factories.map(([n]) => n).join(",")}）`);
const hooks = await factories[0][1]({ client: {} }, {});
check(typeof hooks.config === "function" && !!hooks.auth && hooks.provider?.id === "deveco", "返回 config/auth/provider 且 provider.id=deveco");
check(hooks.auth?.provider === "deveco", "auth.provider=deveco");

const cfg = {};
await hooks.config(cfg);
const models = cfg.provider?.deveco?.models ?? {};
check(Object.keys(models).length > 0, "未登录有静态模型");
for (const [id, m] of Object.entries(models)) {
  check(typeof m.id === "string" && !!m.name, `${id} 有 id/name`);
  check(typeof m.capabilities?.toolcall === "boolean", `${id} capabilities.toolcall 布尔`);
  for (const k of ["text", "image", "audio", "video", "pdf"]) {
    check(typeof m.capabilities?.input?.[k] === "boolean", `${id} capabilities.input.${k} 布尔`);
    check(typeof m.capabilities?.output?.[k] === "boolean", `${id} capabilities.output.${k} 布尔`);
  }
  check(Array.isArray(m.modalities?.input), `${id} modalities.input 数组`);
  check(!("apiId" in m), `${id} 无过时字段 apiId`);
}

// 未登录回退 / loader 真形状
const pm = await hooks.provider.models(cfg.provider.deveco, { auth: { type: "api", key: "" } });
check(Object.keys(pm ?? {}).length > 0, "provider.models 未登录回退非空");
const loader = await hooks.auth.loader(async () => ({
  type: "oauth", key: "x", refresh: "a.b.c", access: "x", expires: Date.now() + 3_600_000,
}));
check(typeof loader.baseURL === "string" && typeof loader.fetch === "function", "loader 给 baseURL+fetch");

// login 方法含三路
check(hooks.auth.methods?.length === 3, `auth.methods 三路登录（实际 ${hooks.auth.methods?.length}）`);
check(hooks.auth.methods?.some((m) => /本机/.test(m.label ?? "")), "含本机 CLI 免扫码登录");

// 4. 安全扫描：无真实 token / 本机绝对路径 / U+FFFD / 打印明文
const files = [
  "index.mjs",
  "normalize.mjs",
  "src/cli-credential.mjs",
  "src/turn-gate.mjs",
  "README.md",
  "package.json",
];
for (const f of files) {
  const text = readFileSync(join(root, f), "utf8");
  check(!text.includes("\uFFFD"), `${f} 无 U+FFFD 替换字符`);
  check(!/C:\\Users\\|D:\\DSH NEXT/.test(text), `${f} 无本机绝对路径硬编码`);
  check(!/\beyJ[A-Za-z0-9_-]{20,}\./.test(text), `${f} 无硬编码 JWT`);
  check(!/console\.log\([^)]*(access|token|jwt)/i.test(text), `${f} 无明文 token 打印`);
}

console.log(`PASS ${ok.length}`);
if (problems.length) {
  console.error(`FAIL ${problems.length}:`);
  for (const p of problems) console.error("  - " + p);
  process.exit(1);
}
console.log("all checks passed");
