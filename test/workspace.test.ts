import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  componentGitStatus,
  createLinkedWorktree,
  findConfigPath,
  findManifestPath,
  globalConfigPath,
  loadConfig,
  loadManifest,
  saveManifest,
  type WorkspaceComponent,
  type WorkspaceManifest,
} from "../workspace.ts";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number; killed: boolean }> {
  try {
    const result = await execFileAsync("git", ["-C", cwd, ...args], { windowsHide: true });
    return { stdout: result.stdout, stderr: result.stderr, code: 0, killed: false };
  } catch (error: any) {
    return {
      stdout: error.stdout?.toString() ?? "",
      stderr: error.stderr?.toString() ?? error.message,
      code: typeof error.code === "number" ? error.code : 1,
      killed: false,
    };
  }
}

const fakePi = {
  exec(command: string, args: string[], options?: { cwd?: string }) {
    assert.equal(command, "git");
    const index = args.indexOf("-C");
    assert.ok(index >= 0);
    const cwd = args[index + 1];
    return git(cwd, args.slice(index + 2));
  },
} as any;

async function createRepository(root: string): Promise<string> {
  const repo = join(root, "source");
  mkdirSync(repo, { recursive: true });
  await execFileAsync("git", ["init", "-b", "master", repo]);
  await execFileAsync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  await execFileAsync("git", ["-C", repo, "config", "user.name", "Worktree Flow Test"]);
  writeFileSync(join(repo, "README.md"), "test\n", "utf8");
  await execFileAsync("git", ["-C", repo, "add", "README.md"]);
  await execFileAsync("git", ["-C", repo, "commit", "-m", "initial"]);
  return repo;
}

test("真实 Git 仓库中创建并识别链接工作树", async () => {
  const root = mkdtempSync(join(tmpdir(), "worktree-flow-"));
  try {
    const repo = await createRepository(root);
    const target = join(root, "workspace", "backend");
    const component: WorkspaceComponent = {
      name: "backend",
      repository: "backend",
      sourcePath: repo,
      branch: "feature/calculator",
      baseBranch: "master",
      path: target,
      state: "planned",
    };

    const created = await createLinkedWorktree(fakePi, component);
    assert.equal(created.state, "created");
    const status = await componentGitStatus(fakePi, created);
    assert.equal(status.branch, "feature/calculator");
    assert.equal(status.dirty, false);

    const existing = await createLinkedWorktree(fakePi, component);
    assert.equal(existing.state, "existing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("清单支持从功能子目录向上发现", () => {
  const root = mkdtempSync(join(tmpdir(), "worktree-flow-manifest-"));
  try {
    const workspace = join(root, "selection-v2");
    const child = join(workspace, "backend", "src");
    mkdirSync(child, { recursive: true });
    const now = new Date().toISOString();
    const manifest: WorkspaceManifest = {
      version: 1,
      projectName: "demo-project",
      feature: "selection-v2",
      root: workspace,
      sourceCwd: root,
      configPath: join(root, ".pi", "worktree-flow.json"),
      createdAt: now,
      updatedAt: now,
      status: "ready",
      components: {},
    };
    saveManifest(manifest);
    const found = findManifestPath(child);
    assert.equal(found, join(workspace, ".pi-workspace.json"));
    assert.equal(loadManifest(found!).feature, "selection-v2");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("配置支持从主工作树子目录向上发现", () => {
  const root = mkdtempSync(join(tmpdir(), "worktree-flow-config-"));
  try {
    const nested = join(root, "src", "main");
    mkdirSync(join(root, ".pi"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(root, ".pi", "worktree-flow.json"), "{}\n", "utf8");
    assert.equal(findConfigPath(nested), join(root, ".pi", "worktree-flow.json"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("项目配置按字段覆盖全局默认配置", () => {
  const root = mkdtempSync(join(tmpdir(), "worktree-flow-config-merge-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    const project = join(root, "project");
    const agentDir = join(root, "agent");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(join(project, ".pi"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = agentDir;

    writeFileSync(globalConfigPath(), JSON.stringify({
      version: 1,
      worktreeRoot: "../worktrees",
      defaultBaseBranch: "main",
      defaultBranchPrefix: "feature/",
      orchestratorGuard: false,
      repositories: {
        backend: { path: "repos/backend", label: "global backend" },
      },
    }), "utf8");
    const projectConfigPath = join(project, ".pi", "worktree-flow.json");
    writeFileSync(projectConfigPath, JSON.stringify({
      version: 1,
      projectName: "demo",
      defaultBaseBranch: "master",
      repositories: {
        backend: {},
      },
    }), "utf8");

    const config = loadConfig(projectConfigPath, "project");
    assert.equal(config.projectName, "demo");
    assert.equal(config.worktreeRoot, join(root, "worktrees"));
    assert.equal(config.defaultBaseBranch, "master");
    assert.equal(config.defaultBranchPrefix, "feature/");
    assert.equal(config.orchestratorGuard, false);
    assert.equal(config.repositories.backend.path, join(agentDir, "repos", "backend"));
    assert.equal(config.repositories.backend.label, "global backend");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});
