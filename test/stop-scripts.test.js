import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (name) => readFileSync(path.join(root, name));

test("Windows 停止入口是唯一实现并保留原参数、进程筛选与退出行为", () => {
  const bytes = read("stop-bot-clotho.ps1");
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "PowerShell 5.1 需要 UTF-8 BOM");
  const source = bytes.subarray(3).toString("utf8");
  assert.match(source, /^param\(\[switch\]\$WhatIf\)/m);
  assert.match(source, /Get-NetTCPConnection -LocalPort \$port -State Listen/);
  assert.match(source, /\$proc\.Name -eq "node\.exe"/);
  assert.match(source, /& taskkill\.exe \/PID \$ownerPid \/T \/F/);
  assert.match(source, /if \(\$WhatIf\) \{ exit 0 \}/);
  assert.match(source, /exit 1/);
  assert.doesNotMatch(source, /stop-alice/, "新入口不能再依赖旧脚本");
});

test("旧 stop-alice 入口已移除，bat 直达新实现", () => {
  assert.equal(existsSync(path.join(root, "stop-alice.ps1")), false);
  assert.equal(existsSync(path.join(root, "stop-alice.bat")), false);
  const bat = read("stop-bot-clotho.bat").toString("utf8");
  assert.match(bat, /stop-bot-clotho\.ps1/);
  assert.doesNotMatch(bat, /stop-alice/);
});
