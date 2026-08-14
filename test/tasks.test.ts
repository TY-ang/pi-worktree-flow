import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { addTaskRecord, listTaskRecords, loadTaskRegistry, taskRegistryPath } from "../tasks.ts";

test("任务注册表保存历史任务并按时间列出", () => {
  const root = mkdtempSync(join(tmpdir(), "worktree-flow-tasks-"));
  try {
    const project = join(root, "project");
    const worktrees = join(root, "worktrees");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(join(project, ".pi"), { recursive: true });
    writeFileSync(join(project, ".pi", "worktree-flow.json"), JSON.stringify({
      version: 1,
      worktreeRoot: worktrees,
      projectName: "demo",
      repositories: {},
    }), "utf8");
    addTaskRecord(project, {
      id: "demo-task-1",
      feature: "review",
      task: "审核页面",
      status: "completed",
      createdAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:01.000Z",
      backendFirst: false,
      components: {},
    });
    assert.equal(taskRegistryPath(project), join(worktrees, "demo", ".pi-tasks.json"));
    assert.equal(loadTaskRegistry(project).tasks.length, 1);
    assert.equal(listTaskRecords(project)[0].id, "demo-task-1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
