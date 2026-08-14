import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import worktreeFlow from "../index.ts";

function fakeRuntime(cwd: string) {
  const commands = new Map<string, any>();
  const handlers = new Map<string, any[]>();
  const messages: any[] = [];
  const pi = {
    registerCommand(name: string, value: any) {
      commands.set(name, value);
    },
    on(name: string, handler: any) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    sendMessage(message: any) {
      messages.push(message);
    },
    async exec() {
      throw new Error("dry-run 不应执行命令");
    },
  } as any;
  const ctx = {
    cwd,
    hasUI: true,
    signal: undefined,
    ui: {
      input: async () => undefined,
      confirm: async () => false,
      notify() {},
      setStatus() {},
    },
  } as any;
  return { pi, ctx, commands, handlers, messages };
}

test("/worktree create dry-run 生成计划且不创建目录", async () => {
  const root = mkdtempSync(join(tmpdir(), "worktree-flow-extension-"));
  try {
    const project = join(root, "project");
    const worktreeRoot = join(root, "worktrees");
    mkdirSync(join(project, ".pi"), { recursive: true });
    writeFileSync(
      join(project, ".pi", "worktree-flow.json"),
      `${JSON.stringify({
        version: 1,
        worktreeRoot,
        projectName: "demo-project",
        defaultBaseBranch: "master",
        defaultBranchPrefix: "feature/",
        repositories: { backend: { path: project } },
      })}\n`,
      "utf8",
    );

    const runtime = fakeRuntime(project);
    worktreeFlow(runtime.pi);
    const command = runtime.commands.get("worktree");
    assert.ok(command);
    await command.handler(
      "create 为 calculator 创建后端工作树，分支统一使用 feature/calculator --dry-run",
      runtime.ctx,
    );

    assert.equal(existsSync(join(worktreeRoot, "demo-project", "calculator")), false);
    assert.equal(runtime.messages.length, 1);
    assert.match(runtime.messages[0].content, /Worktree 创建预览/);
    assert.match(runtime.messages[0].content, /feature\/calculator/);
    assert.match(runtime.messages[0].content, /项目：demo-project/);
    assert.match(runtime.messages[0].content, /demo-project.*calculator.*backend/s);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("交互式创建提供组件选项和默认分支名", async () => {
  const root = mkdtempSync(join(tmpdir(), "worktree-flow-interactive-"));
  try {
    const project = join(root, "project");
    const worktreeRoot = join(root, "worktrees");
    mkdirSync(join(project, ".pi"), { recursive: true });
    writeFileSync(join(project, ".pi", "worktree-flow.json"), JSON.stringify({
      version: 1,
      worktreeRoot,
      projectName: "demo-project",
      defaultBaseBranch: "master",
      defaultBranchPrefix: "feature/",
      repositories: { backend: { path: project } },
    }), "utf8");

    const runtime = fakeRuntime(project);
    runtime.ctx.ui.select = async (_title: string, items: string[]) => items[0];
    runtime.ctx.ui.input = async (_title: string, initial: string) => initial;
    worktreeFlow(runtime.pi);
    await runtime.commands.get("worktree").handler("create 为 review 创建工作树 --dry-run", runtime.ctx);

    assert.match(runtime.messages[0].content, /\[backend\]/);
    assert.match(runtime.messages[0].content, /feature\/review/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("编排会话阻止直接写入主工作树", async () => {
  const root = mkdtempSync(join(tmpdir(), "worktree-flow-main-guard-"));
  try {
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "worktree-flow.json"), "{\"worktreeRoot\":\"D:/worktree\",\"repositories\":{}}\n", "utf8");
    const runtime = fakeRuntime(root);
    worktreeFlow(runtime.pi);
    const guard = runtime.handlers.get("tool_call")?.[0];
    assert.ok(guard);
    const blockedWrite = await guard({ toolName: "write", input: { path: "src/Main.java" } }, runtime.ctx);
    assert.equal(blockedWrite.block, true);
    const blockedBash = await guard({ toolName: "bash", input: { command: "git add ." } }, runtime.ctx);
    assert.equal(blockedBash.block, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Worker 路径保护阻止写入目标工作树之外", async () => {
  const scope = join(tmpdir(), "worktree-flow-scope", "backend");
  const previous = process.env.PI_WORKTREE_FLOW_WORKER_SCOPE;
  process.env.PI_WORKTREE_FLOW_WORKER_SCOPE = scope;
  try {
    const runtime = fakeRuntime(scope);
    worktreeFlow(runtime.pi);
    const guard = runtime.handlers.get("tool_call")?.[0];
    assert.ok(guard);

    const allowed = await guard({ toolName: "write", input: { path: "src/App.ts" } });
    assert.equal(allowed, undefined);
    const blocked = await guard({ toolName: "edit", input: { path: "../frontend/App.ts" } });
    assert.equal(blocked.block, true);
    const bashBlocked = await guard({ toolName: "bash", input: { command: "cd ../frontend && npm test" } });
    assert.equal(bashBlocked.block, true);
  } finally {
    if (previous === undefined) delete process.env.PI_WORKTREE_FLOW_WORKER_SCOPE;
    else process.env.PI_WORKTREE_FLOW_WORKER_SCOPE = previous;
  }
});
