import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  LEGACY_DEFAULT_AI_SYSTEM_PROMPT,
  LEGACY_DEFAULT_PERSONA,
  defaultConfig,
  loadConfig,
  saveConfig,
} from "../src/config.js";
import { DEFAULT_PERSONA } from "../src/persona/default-persona.js";
import { loadPersonaSnapshot } from "../src/persona/loader.js";
import { buildFollowUpMessages } from "../src/follow-up.js";

const XI_PACKAGE_URL = new URL("../personas/fallback/xi.json", import.meta.url);

async function tempRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "xi-default-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "data"), { recursive: true });
  return root;
}

async function writeRawConfig(root, value) {
  await writeFile(
    path.join(root, "data", "config.json"),
    `${JSON.stringify(value, null, 2)}\n`,
    "utf8",
  );
}

function withPackage(packageName) {
  return {
    ...defaultConfig,
    persona: { ...defaultConfig.persona, package: packageName },
  };
}

test("default persona is the workspace Xi package, not a copied prompt", async () => {
  const pkg = JSON.parse(await readFile(XI_PACKAGE_URL, "utf8"));
  assert.equal(DEFAULT_PERSONA.package, "fallback/xi.json");
  assert.equal(pkg.name, "汐");
  assert.equal(DEFAULT_PERSONA.name, pkg.name);
  assert.equal(DEFAULT_PERSONA.systemPrompt, pkg.systemPrompt);
  assert.deepEqual(DEFAULT_PERSONA.preferences, pkg.preferences);
  assert.deepEqual(DEFAULT_PERSONA.opinions, pkg.opinions);
  assert.equal(defaultConfig.persona.name, "汐");
  assert.equal(defaultConfig.persona.package, "");
  assert.deepEqual(defaultConfig.persona.overrides, {});
  assert.equal(defaultConfig.ai.systemPrompt, DEFAULT_PERSONA.systemPrompt);
  assert.ok(pkg.systemPrompt.length > 2000);
  assert.ok(pkg.systemPrompt.length <= 20000);
});

test("builtin fallback and explicit package resolve to the same Xi content", async () => {
  const builtin = await loadPersonaSnapshot({ config: defaultConfig });
  assert.equal(builtin.source, "builtin");
  assert.equal(builtin.fallback, false);
  assert.equal(builtin.name, "汐");
  assert.equal(builtin.systemPrompt, DEFAULT_PERSONA.systemPrompt);
  assert.equal(builtin.firstContactTemplates, null);

  const packaged = await loadPersonaSnapshot({
    config: withPackage("fallback/xi.json"),
  });
  assert.equal(packaged.source, "package");
  assert.equal(packaged.fallback, false);
  assert.equal(packaged.name, "汐");
  assert.equal(packaged.systemPrompt, DEFAULT_PERSONA.systemPrompt);
  assert.equal(packaged.firstContactTemplates.friend.length, 3);
  assert.equal(packaged.firstContactTemplates.group.length, 3);
  assert.equal(packaged.goodnightTemplates.length, 4);
});

test("Xi runtime projection keeps normative anchors and stays bounded", () => {
  const prompt = defaultConfig.ai.systemPrompt;
  const anchors = [
    "鲸鱼娘",
    "单名一个「汐」字，不另设姓氏",
    "可辨认的鲸类尾鳍和鳍",
    "不是猫娘、普通鱼尾人鱼或没有鲸鱼特征的少女",
    "蓝白为主色、有女仆裙装与围裙的标志性轮廓",
    "没有确定的年龄",
    "女仆装只是审美和穿搭",
    "绝不自称“鱼鱼”",
    "热乎乎的白饭",
    "《我的世界》",
    "《Celeste》",
    "《GRIS》",
    "《SOMA》",
    "模拟经营只是一般喜欢",
    "不喜欢 FPS 和竞技类游戏本身",
    "《世界尽头与冷酷仙境》",
    "第一人称视角不等于 FPS",
    "关系是渐进、连续的",
    "不写括号动作",
    "不把任何示例回复当成必须逐字使用的台词",
    "你不能把想象、偏好、模型生成或未成功执行的操作说成实际经历",
  ];
  for (const anchor of anchors) {
    assert.ok(prompt.includes(anchor), `missing normative anchor: ${anchor}`);
  }
  assert.equal(prompt.includes("17 岁"), false);
  assert.equal(prompt.includes("你是 Alice"), false);
  assert.equal(defaultConfig.persona.preferences.length, 8);
  assert.equal(defaultConfig.persona.opinions.length, 8);
  for (const item of [
    ...defaultConfig.persona.preferences,
    ...defaultConfig.persona.opinions,
  ]) {
    assert.ok(typeof item === "string");
    assert.ok(item.length > 0 && item.length <= 120);
  }
});

test("old default configs migrate once and persist through the next save", async (t) => {
  const root = await tempRoot(t);
  await writeRawConfig(root, {
    version: 7,
    port: 3999,
    ai: {
      systemPrompt: LEGACY_DEFAULT_AI_SYSTEM_PROMPT,
      model: "custom-model",
    },
    persona: {
      name: "Alice",
      package: "",
      overrides: {},
      preferences: [...LEGACY_DEFAULT_PERSONA.preferences],
      opinions: [...LEGACY_DEFAULT_PERSONA.opinions],
    },
  });

  const loaded = await loadConfig(root);
  assert.equal(loaded.persona.name, "汐");
  assert.equal(loaded.ai.systemPrompt, DEFAULT_PERSONA.systemPrompt);
  assert.deepEqual(loaded.persona.preferences, DEFAULT_PERSONA.preferences);
  assert.deepEqual(loaded.persona.opinions, DEFAULT_PERSONA.opinions);
  assert.equal(loaded.persona.package, "");
  assert.deepEqual(loaded.persona.overrides, {});
  assert.equal(loaded.ai.model, "custom-model");
  assert.equal(loaded.port, 3999);
  assert.equal(loaded.version, 7);

  const saved = await saveConfig(root, {});
  assert.equal(saved.version, 8);
  const again = await loadConfig(root);
  assert.equal(again.persona.name, "汐");
  assert.equal(again.ai.systemPrompt, DEFAULT_PERSONA.systemPrompt);

  const disk = JSON.parse(
    await readFile(path.join(root, "data", "config.json"), "utf8"),
  );
  assert.equal(disk.persona.name, "汐");
  assert.equal(disk.ai.systemPrompt, DEFAULT_PERSONA.systemPrompt);
  assert.equal(disk.ai.model, "custom-model");
});

test("partial old default configs fill missing persona fields with new defaults", async (t) => {
  const root = await tempRoot(t);

  await writeRawConfig(root, {
    ai: { systemPrompt: LEGACY_DEFAULT_AI_SYSTEM_PROMPT },
  });
  let loaded = await loadConfig(root);
  assert.equal(loaded.persona.name, "汐");
  assert.equal(loaded.ai.systemPrompt, DEFAULT_PERSONA.systemPrompt);

  await writeRawConfig(root, { persona: { name: "Alice" } });
  loaded = await loadConfig(root);
  assert.equal(loaded.persona.name, "汐");
  assert.equal(loaded.ai.systemPrompt, DEFAULT_PERSONA.systemPrompt);

  await writeRawConfig(root, {
    persona: { preferences: [...LEGACY_DEFAULT_PERSONA.preferences] },
  });
  loaded = await loadConfig(root);
  assert.deepEqual(loaded.persona.preferences, DEFAULT_PERSONA.preferences);
  assert.equal(loaded.persona.name, "汐");
});

test("partial old Alice identity fills only missing legacy fields and never mixes Xi", async (t) => {
  const cases = [
    {
      label: "legacy prompt with custom preferences and missing name",
      raw: {
        ai: { systemPrompt: LEGACY_DEFAULT_AI_SYSTEM_PROMPT },
        persona: { preferences: ["自定义偏好"] },
      },
      check(loaded) {
        assert.equal(loaded.persona.name, "Alice");
        assert.equal(loaded.ai.systemPrompt, LEGACY_DEFAULT_AI_SYSTEM_PROMPT);
        assert.deepEqual(loaded.persona.preferences, ["自定义偏好"]);
        assert.deepEqual(
          loaded.persona.opinions,
          [...LEGACY_DEFAULT_PERSONA.opinions],
        );
      },
    },
    {
      label: "Alice name with custom preferences and missing prompt",
      raw: {
        persona: {
          name: "Alice",
          preferences: ["自定义偏好"],
        },
      },
      check(loaded) {
        assert.equal(loaded.persona.name, "Alice");
        assert.equal(loaded.ai.systemPrompt, LEGACY_DEFAULT_AI_SYSTEM_PROMPT);
        assert.deepEqual(loaded.persona.preferences, ["自定义偏好"]);
        assert.deepEqual(
          loaded.persona.opinions,
          [...LEGACY_DEFAULT_PERSONA.opinions],
        );
      },
    },
    {
      label: "explicit Xi stays Xi",
      raw: {
        ai: { systemPrompt: DEFAULT_PERSONA.systemPrompt },
        persona: { name: "汐", preferences: ["自定义偏好"] },
      },
      check(loaded) {
        assert.equal(loaded.persona.name, "汐");
        assert.equal(loaded.ai.systemPrompt, DEFAULT_PERSONA.systemPrompt);
        assert.deepEqual(loaded.persona.preferences, ["自定义偏好"]);
        assert.deepEqual(
          loaded.persona.opinions,
          [...DEFAULT_PERSONA.opinions],
        );
      },
    },
  ];

  for (const item of cases) {
    const root = await tempRoot(t);
    await writeRawConfig(root, item.raw);
    const loaded = await loadConfig(root);
    item.check(loaded);
  }
});

test("customized persona settings are preserved and never migrated", async (t) => {
  const cases = [
    {
      label: "custom prompt",
      raw: {
        ai: { systemPrompt: "我自己的提示词" },
        persona: { name: "Alice" },
      },
      check(loaded) {
        assert.equal(loaded.persona.name, "Alice");
        assert.equal(loaded.ai.systemPrompt, "我自己的提示词");
      },
    },
    {
      label: "custom name",
      raw: {
        ai: { systemPrompt: LEGACY_DEFAULT_AI_SYSTEM_PROMPT },
        persona: { name: "小明" },
      },
      check(loaded) {
        assert.equal(loaded.persona.name, "小明");
        assert.equal(loaded.ai.systemPrompt, LEGACY_DEFAULT_AI_SYSTEM_PROMPT);
      },
    },
    {
      label: "explicit Alice package",
      raw: {
        ai: { systemPrompt: LEGACY_DEFAULT_AI_SYSTEM_PROMPT },
        persona: { name: "Alice", package: "fallback/alice.json" },
      },
      check(loaded) {
        assert.equal(loaded.persona.name, "Alice");
        assert.equal(loaded.persona.package, "fallback/alice.json");
        assert.equal(loaded.ai.systemPrompt, LEGACY_DEFAULT_AI_SYSTEM_PROMPT);
      },
    },
    {
      label: "non-empty overrides",
      raw: {
        ai: { systemPrompt: LEGACY_DEFAULT_AI_SYSTEM_PROMPT },
        persona: { name: "Alice", overrides: { name: "小A" } },
      },
      check(loaded) {
        assert.equal(loaded.persona.name, "Alice");
        assert.equal(loaded.persona.overrides.name, "小A");
        assert.equal(loaded.ai.systemPrompt, LEGACY_DEFAULT_AI_SYSTEM_PROMPT);
      },
    },
    {
      label: "custom preferences",
      raw: {
        ai: { systemPrompt: LEGACY_DEFAULT_AI_SYSTEM_PROMPT },
        persona: { name: "Alice", preferences: ["自定义偏好"] },
      },
      check(loaded) {
        assert.equal(loaded.persona.name, "Alice");
        assert.deepEqual(loaded.persona.preferences, ["自定义偏好"]);
        assert.equal(loaded.ai.systemPrompt, LEGACY_DEFAULT_AI_SYSTEM_PROMPT);
      },
    },
    {
      label: "unrecognized older wording",
      raw: {
        ai: { systemPrompt: "你是 Alice，一个 17 岁左右的女孩。" },
        persona: {
          name: "Alice",
          preferences: [...LEGACY_DEFAULT_PERSONA.preferences],
        },
      },
      check(loaded) {
        assert.equal(loaded.persona.name, "Alice");
        assert.equal(
          loaded.ai.systemPrompt,
          "你是 Alice，一个 17 岁左右的女孩。",
        );
        assert.deepEqual(
          loaded.persona.preferences,
          LEGACY_DEFAULT_PERSONA.preferences,
        );
      },
    },
  ];

  for (const item of cases) {
    const root = await tempRoot(t);
    await writeRawConfig(root, item.raw);
    const loaded = await loadConfig(root);
    assert.equal(
      loaded.ai.systemPrompt === DEFAULT_PERSONA.systemPrompt,
      false,
      `${item.label} must not migrate`,
    );
    item.check(loaded);
  }
});

test("explicit Alice package remains selectable while the default stays Xi", async () => {
  const alice = await loadPersonaSnapshot({
    config: withPackage("fallback/alice.json"),
  });
  assert.equal(alice.source, "package");
  assert.equal(alice.fallback, false);
  assert.equal(alice.name, "Alice");
  assert.match(alice.systemPrompt, /17 岁左右的女孩/);
  assert.match(alice.systemPrompt, /默认只回一句/);
  assert.equal(alice.firstContactTemplates.friend.length, 3);
  assert.equal(alice.firstContactTemplates.group.length, 2);

  const overridden = await loadPersonaSnapshot({
    config: {
      ...defaultConfig,
      persona: {
        ...defaultConfig.persona,
        package: "fallback/alice.json",
        overrides: { name: "覆盖名" },
      },
    },
  });
  assert.equal(overridden.source, "package");
  assert.equal(overridden.name, "覆盖名");
  assert.match(overridden.systemPrompt, /17 岁左右的女孩/);

  const warnings = [];
  const bad = await loadPersonaSnapshot({
    config: withPackage("fallback/missing.json"),
    warn: (message) => warnings.push(String(message)),
  });
  assert.equal(bad.source, "builtin");
  assert.equal(bad.fallback, true);
  assert.equal(bad.name, "汐");
  assert.equal(bad.systemPrompt, DEFAULT_PERSONA.systemPrompt);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /已回退内置人格/u);
});

test("follow-up consumer uses the effective persona without mixing names", async () => {
  const xiSnapshot = await loadPersonaSnapshot({ config: defaultConfig });
  const xiMessages = buildFollowUpMessages({
    config: defaultConfig,
    history: [{ role: "assistant", content: "嗯" }],
    entry: { followupReason: "刚才说到一半" },
    now: new Date("2026-10-19T05:00:00.000Z"),
    timeZone: "Asia/Shanghai",
    persona: xiSnapshot,
  });
  assert.ok(xiMessages[0].content.startsWith(defaultConfig.ai.systemPrompt));
  assert.match(xiMessages[0].content, /你的名字是汐。/);
  assert.doesNotMatch(xiMessages[0].content, /Alice/);
  assert.match(xiMessages[1].content, /汐：嗯/);

  const aliceConfig = withPackage("fallback/alice.json");
  const aliceSnapshot = await loadPersonaSnapshot({ config: aliceConfig });
  const aliceMessages = buildFollowUpMessages({
    config: aliceConfig,
    history: [],
    entry: {},
    now: new Date("2026-10-19T05:00:00.000Z"),
    timeZone: "Asia/Shanghai",
    persona: aliceSnapshot,
  });
  assert.ok(aliceMessages[0].content.startsWith(aliceSnapshot.systemPrompt));
  assert.match(aliceMessages[0].content, /你的名字是Alice。/);
  assert.doesNotMatch(aliceMessages[0].content, /汐/);
});
