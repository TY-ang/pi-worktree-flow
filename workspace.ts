import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatError, slugifyFeature } from "./core.ts";

export interface RepositoryConfig {
  path: string;
  label?: string;
  defaultBaseBranch?: string;
}

export interface WorktreeFlowConfig {
  version: 1;
  worktreeRoot: string;
  projectName?: string;
  defaultBaseBranch: string;
  defaultBranchPrefix: string;
  orchestratorGuard?: boolean;
  repositories: Record<string, RepositoryConfig>;
}

export type ComponentState = "planned" | "created" | "existing" | "failed" | "removed";

export interface WorkspaceComponent {
  name: string;
  repository: string;
  sourcePath: string;
  branch: string;
  baseBranch: string;
  path: string;
  state: ComponentState;
  error?: string;
}

export interface TaskRunSummary {
  startedAt: string;
  completedAt?: string;
  task: string;
  status: "running" | "completed" | "partial" | "failed";
  components: Record<string, { status: string; exitCode?: number; summary?: string }>;
}

export interface WorkspaceManifest {
  version: 1;
  projectName: string;
  feature: string;
  root: string;
  sourceCwd: string;
  configPath: string;
  createdAt: string;
  updatedAt: string;
  status: "planned" | "ready" | "running" | "partial" | "finished";
  components: Record<string, WorkspaceComponent>;
  lastTask?: TaskRunSummary;
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
}

export type GitExecutor = (
  command: string,
  args: string[],
  options?: { cwd?: string; timeout?: number; signal?: AbortSignal },
) => Promise<GitExecResult>;

export const CONFIG_RELATIVE_PATH = join(".pi", "worktree-flow.json");
export const MANIFEST_FILE = ".pi-workspace.json";

export function globalConfigPath(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "worktree-flow.json");
}

export function findProjectRoot(start: string): string {
  let current = resolve(start);
  while (true) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(start);
    current = parent;
  }
}

export function findProjectConfigPath(start: string): string | undefined {
  let current = resolve(start);
  while (true) {
    const candidate = join(current, CONFIG_RELATIVE_PATH);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function findConfigPath(start: string): string | undefined {
  const project = findProjectConfigPath(start);
  if (project) return project;
  const global = globalConfigPath();
  return existsSync(global) ? global : undefined;
}

export function isGlobalConfigPath(path: string): boolean {
  return resolve(path).toLowerCase() === resolve(globalConfigPath()).toLowerCase();
}

export function loadConfig(configPath: string, projectNameOverride?: string): WorktreeFlowConfig {
  const localIsGlobal = isGlobalConfigPath(configPath);
  const localRoot = localIsGlobal ? dirname(configPath) : dirname(dirname(configPath));
  const local = JSON.parse(readFileSync(configPath, "utf8")) as any;
  const inheritedPath = globalConfigPath();
  const inherited = !localIsGlobal && existsSync(inheritedPath)
    ? JSON.parse(readFileSync(inheritedPath, "utf8")) as any
    : {};
  const inheritedRoot = dirname(inheritedPath);

  const worktreeRootValue = local.worktreeRoot ?? inherited.worktreeRoot;
  if (!worktreeRootValue) throw new Error(`配置不完整，缺少 worktreeRoot: ${configPath}`);
  const worktreeRootBase = local.worktreeRoot !== undefined ? localRoot : inheritedRoot;

  const inheritedRepositories = inherited.repositories && typeof inherited.repositories === "object"
    ? inherited.repositories
    : {};
  const localRepositories = local.repositories && typeof local.repositories === "object"
    ? local.repositories
    : {};
  const repositories: Record<string, RepositoryConfig> = {};
  const repositoryNames = new Set([...Object.keys(inheritedRepositories), ...Object.keys(localRepositories)]);
  for (const name of repositoryNames) {
    const inheritedRepository = inheritedRepositories[name] ?? {};
    const localRepository = localRepositories[name] ?? {};
    const pathValue = localRepository.path ?? inheritedRepository.path;
    if (!pathValue) throw new Error(`仓库配置缺少 path: ${name}`);
    repositories[name] = {
      ...inheritedRepository,
      ...localRepository,
      path: resolve(localRepository.path !== undefined ? localRoot : inheritedRoot, pathValue),
    };
  }

  return {
    version: 1,
    worktreeRoot: resolve(worktreeRootBase, worktreeRootValue),
    projectName: local.projectName || projectNameOverride || basename(localRoot),
    defaultBaseBranch: local.defaultBaseBranch || inherited.defaultBaseBranch || "main",
    defaultBranchPrefix: local.defaultBranchPrefix ?? inherited.defaultBranchPrefix ?? "feature/",
    orchestratorGuard: local.orchestratorGuard ?? inherited.orchestratorGuard ?? true,
    repositories,
  };
}

export function saveConfig(configPath: string, config: WorktreeFlowConfig): void {
  writeJsonAtomic(configPath, config);
}

export function saveGlobalConfig(configPath: string, config: WorktreeFlowConfig): void {
  const value = Object.assign({}, config);
  value.projectName = undefined;
  writeJsonAtomic(configPath, value);
}

export function projectWorktreeRoot(config: WorktreeFlowConfig): string {
  if (!config.projectName) throw new Error("当前配置没有项目名，无法确定功能工作区根目录");
  return join(config.worktreeRoot, slugifyFeature(config.projectName));
}

export function effectiveConfigProjectName(cwd: string, configPath: string): string {
  return loadConfig(configPath, basename(findProjectRoot(cwd))).projectName!;
}

export function manifestPath(root: string): string {
  return join(root, MANIFEST_FILE);
}

export function findManifestPath(start: string): string | undefined {
  let current = resolve(start);
  while (true) {
    const candidate = manifestPath(current);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function loadManifest(path: string): WorkspaceManifest {
  const raw = JSON.parse(readFileSync(path, "utf8")) as WorkspaceManifest;
  if (raw.version !== 1 || !raw.feature || !raw.root || !raw.components) {
    throw new Error(`功能工作区清单无效: ${path}`);
  }
  return {
    ...raw,
    projectName: raw.projectName || basename(dirname(raw.root)),
  };
}

export function saveManifest(manifest: WorkspaceManifest): void {
  manifest.updatedAt = new Date().toISOString();
  writeJsonAtomic(manifestPath(manifest.root), manifest);
}

function writeJsonAtomic(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temp, path);
}

export function resolveManifest(cwd: string, explicitFeature?: string): WorkspaceManifest {
  const local = findManifestPath(cwd);
  if (local && !explicitFeature) return loadManifest(local);

  const configPath = findConfigPath(cwd);
  if (!configPath) {
    throw new Error("未找到 .pi/worktree-flow.json；请从主工作树或功能工作区运行命令");
  }
  const config = loadConfig(configPath, basename(findProjectRoot(cwd)));
  if (!explicitFeature) throw new Error("请指定功能工作区名称");
  const path = manifestPath(join(projectWorktreeRoot(config), slugifyFeature(explicitFeature)));
  if (!existsSync(path)) throw new Error(`功能工作区不存在: ${explicitFeature}`);
  return loadManifest(path);
}

export function listManifests(cwd: string): WorkspaceManifest[] {
  const local = findManifestPath(cwd);
  if (local) return [loadManifest(local)];
  const configPath = findConfigPath(cwd);
  if (!configPath) return [];
  const root = projectWorktreeRoot(loadConfig(configPath, basename(findProjectRoot(cwd))));
  if (!existsSync(root)) return [];
  const manifests: WorkspaceManifest[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = manifestPath(join(root, entry.name));
    if (!existsSync(path)) continue;
    try {
      manifests.push(loadManifest(path));
    } catch {
      // Ignore invalid manifests in list mode; explicit status still reports the error.
    }
  }
  return manifests.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function gitExec(
  pi: ExtensionAPI,
  repo: string,
  args: string[],
  timeout = 30_000,
): Promise<GitExecResult> {
  return pi.exec("git", ["-C", repo, ...args], { timeout });
}

export async function validateRepository(pi: ExtensionAPI, path: string): Promise<void> {
  if (!existsSync(path)) throw new Error(`仓库目录不存在: ${path}`);
  const result = await gitExec(pi, path, ["rev-parse", "--show-toplevel"]);
  if (result.code !== 0) throw new Error(`不是有效 Git 工作树: ${path}\n${result.stderr.trim()}`);
}

export async function localBranchExists(pi: ExtensionAPI, repo: string, branch: string): Promise<boolean> {
  const result = await gitExec(pi, repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  return result.code === 0;
}

export async function resolveBaseRef(pi: ExtensionAPI, repo: string, baseBranch: string): Promise<string> {
  for (const ref of [baseBranch, `origin/${baseBranch}`]) {
    const result = await gitExec(pi, repo, ["rev-parse", "--verify", "--quiet", ref]);
    if (result.code === 0) return ref;
  }
  throw new Error(`基准分支不存在: ${baseBranch}（仓库 ${repo}）`);
}

function normalizeComparablePath(value: string): string {
  const normalized = resolve(value).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function registeredWorktreeMatches(
  pi: ExtensionAPI,
  sourcePath: string,
  targetPath: string,
  branch: string,
): Promise<boolean> {
  const result = await gitExec(pi, sourcePath, ["worktree", "list", "--porcelain"]);
  if (result.code !== 0) return false;
  const blocks = result.stdout.split(/\r?\n(?=worktree )/);
  return blocks.some((block) => {
    const worktree = block.match(/^worktree (.+)$/m)?.[1];
    const registeredBranch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
    return worktree
      && normalizeComparablePath(worktree) === normalizeComparablePath(targetPath)
      && registeredBranch === branch;
  });
}

export async function createLinkedWorktree(
  pi: ExtensionAPI,
  component: WorkspaceComponent,
): Promise<WorkspaceComponent> {
  try {
    await validateRepository(pi, component.sourcePath);
    if (normalizeComparablePath(component.sourcePath) === normalizeComparablePath(component.path)) {
      throw new Error("目标 Worktree 不能等于来源主工作树");
    }
    if (existsSync(component.path)) {
      if (await registeredWorktreeMatches(pi, component.sourcePath, component.path, component.branch)) {
        return { ...component, state: "existing", error: undefined };
      }
      throw new Error(`目标目录已存在，但不是来源仓库的目标分支 Worktree: ${component.path}`);
    }

    const branchExists = await localBranchExists(pi, component.sourcePath, component.branch);
    const args = branchExists
      ? ["worktree", "add", component.path, component.branch]
      : [
          "worktree",
          "add",
          "-b",
          component.branch,
          component.path,
          await resolveBaseRef(pi, component.sourcePath, component.baseBranch),
        ];
    const result = await gitExec(pi, component.sourcePath, args, 120_000);
    if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || "git worktree add 失败");
    return { ...component, state: "created", error: undefined };
  } catch (error) {
    return { ...component, state: "failed", error: formatError(error) };
  }
}

export async function componentGitStatus(
  pi: ExtensionAPI,
  component: WorkspaceComponent,
): Promise<{ branch: string; dirty: boolean; changes: number; error?: string }> {
  const branchResult = await gitExec(pi, component.path, ["branch", "--show-current"]);
  const statusResult = await gitExec(pi, component.path, ["status", "--porcelain"]);
  if (branchResult.code !== 0 || statusResult.code !== 0) {
    return {
      branch: "?",
      dirty: false,
      changes: 0,
      error: (branchResult.stderr || statusResult.stderr || "Git 状态读取失败").trim(),
    };
  }
  const lines = statusResult.stdout.split(/\r?\n/).filter(Boolean);
  return { branch: branchResult.stdout.trim(), dirty: lines.length > 0, changes: lines.length };
}
