import assert from "node:assert/strict";
import test from "node:test";
import { isPathWithin, parseCreateIntent, parseTaskIntent, slugifyFeature } from "../core.ts";

test("解析前后端的统一分支创建提示词", () => {
  const intent = parseCreateIntent(
    "创建前后端的 selection-v2 工作树，分支统一使用 feature/selection-v2",
  );
  assert.equal(intent.feature, "selection-v2");
  assert.deepEqual(intent.components.sort(), ["backend", "frontend"]);
  assert.equal(intent.sharedBranch, "feature/selection-v2");
  assert.equal(intent.dryRun, false);
});

test("解析每个组件不同分支", () => {
  const intent = parseCreateIntent(
    "为 calculator 创建 backend 和 frontend，backend 分支 feature/calc-api，frontend 分支 feature/calc-ui --dry-run",
  );
  assert.equal(intent.feature, "calculator");
  assert.deepEqual(intent.components.sort(), ["backend", "frontend"]);
  assert.deepEqual(intent.componentBranches, {
    backend: "feature/calc-api",
    frontend: "feature/calc-ui",
  });
  assert.equal(intent.sharedBranch, undefined);
  assert.equal(intent.dryRun, true);
});

test("支持中文功能工作区名称", () => {
  const intent = parseCreateIntent("某某某工作树，包含前后端");
  assert.equal(intent.feature, "某某某");
  assert.deepEqual(intent.components.sort(), ["backend", "frontend"]);
});

test("没有显式功能名时从共享分支推导", () => {
  const intent = parseCreateIntent("创建前后端工作树，分支为 feature/calculator");
  assert.equal(intent.feature, "calculator");
  assert.equal(intent.sharedBranch, "feature/calculator");
});

test("功能名称转换成安全目录名", () => {
  assert.equal(slugifyFeature("feature/Selection V2"), "selection-v2");
  assert.equal(slugifyFeature("计算器 V2"), "计算器-v2");
  assert.throws(() => slugifyFeature("../"));
});

test("主工作树中的 task 解析功能名和参数", () => {
  const intent = parseTaskIntent(
    "selection-v2 --only backend,frontend --backend-first 实现完整选择器功能",
    false,
  );
  assert.equal(intent.workspace, "selection-v2");
  assert.equal(intent.task, "实现完整选择器功能");
  assert.deepEqual(intent.only, ["backend", "frontend"]);
  assert.equal(intent.backendFirst, true);
});

test("功能工作区根目录中的 task 不消费第一个词", () => {
  const intent = parseTaskIntent("实现前后端计算器功能", true);
  assert.equal(intent.workspace, undefined);
  assert.equal(intent.task, "实现前后端计算器功能");
});

test("路径范围判断阻止父目录逃逸", () => {
  const root = "D:/workspace/worktree/calculator/backend";
  assert.equal(isPathWithin(`${root}/src/App.ts`, root), true);
  assert.equal(isPathWithin("D:/workspace/worktree/calculator/frontend/src/App.ts", root), false);
  assert.equal(isPathWithin("D:/workspace/other-project/src/Main.java", root), false);
});
