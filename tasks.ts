import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  effectiveConfigProjectName,
  findConfigPath,
  findManifestPath,
  findProjectRoot,
  listManifests,
  loadConfig,
  loadManifest,
  projectWorktreeRoot,
  type WorkspaceManifest,
} from "./workspace.ts";

export type PersistedTaskStatus = "queued" | "running" | "completed" | "partial" | "failed" | "cancelled";
export type PersistedComponentStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "not-started";

export interface PersistedTaskComponent {
  status: PersistedComponentStatus;
  cwd: string;
  branch: string;
  progress?: string;
  toolCount?: number;
  exitCode?: number;
  output?: string;
  stderr?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface PersistedTask {
  id: string;
  feature: string;
  task: string;
  status: PersistedTaskStatus;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  backendFirst: boolean;
  components: Record<string, PersistedTaskComponent>;
  error?: string;
  legacy?: boolean;
}

export interface TaskRegistry {
  version: 1;
  updatedAt: string;
  tasks: PersistedTask[];
}

export interface TaskWorkspaceGroup {
  feature: string;
  status: WorkspaceManifest["status"] | "missing";
  root: string;
  components: string[];
  tasks: PersistedTask[];
}

const REGISTRY_FILE = ".pi-tasks.json";

function resolveConfigForTasks(cwd: string): { configPath: string; projectName: string } {
  const localManifestPath = findManifestPath(cwd);
  if (localManifestPath) {
    const manifest = loadManifest(localManifestPath);
    return { configPath: manifest.configPath, projectName: manifest.projectName };
  }
  const configPath = findConfigPath(cwd);
  if (!configPath) throw new Error("未找到 worktree-flow 配置");
  return { configPath, projectName: effectiveConfigProjectName(cwd, configPath) };
}

export function taskRegistryPath(cwd: string): string {
  const resolved = resolveConfigForTasks(cwd);
  const config = loadConfig(resolved.configPath, resolved.projectName || basename(findProjectRoot(cwd)));
  return join(projectWorktreeRoot(config), REGISTRY_FILE);
}

export function loadTaskRegistry(cwd: string): TaskRegistry {
  const path = taskRegistryPath(cwd);
  if (!existsSync(path)) return { version: 1, updatedAt: new Date(0).toISOString(), tasks: [] };
  const raw = JSON.parse(readFileSync(path, "utf8")) as TaskRegistry;
  if (raw.version !== 1 || !Array.isArray(raw.tasks)) throw new Error("任务注册表无效: " + path);
  return raw;
}

export function saveTaskRegistry(cwd: string, registry: TaskRegistry): void {
  const path = taskRegistryPath(cwd);
  mkdirSync(dirname(path), { recursive: true });
  registry.updatedAt = new Date().toISOString();
  const temp = path + "." + process.pid + ".tmp";
  writeFileSync(temp, JSON.stringify(registry, null, 2) + "\n", "utf8");
  renameSync(temp, path);
}

export function addTaskRecord(cwd: string, task: PersistedTask): void {
  const registry = loadTaskRegistry(cwd);
  registry.tasks.unshift(task);
  saveTaskRegistry(cwd, registry);
}

export function updateTaskRecord(cwd: string, id: string, mutate: (task: PersistedTask) => void): PersistedTask | undefined {
  const registry = loadTaskRegistry(cwd);
  const task = registry.tasks.find((item) => item.id === id);
  if (!task) return undefined;
  mutate(task);
  saveTaskRegistry(cwd, registry);
  return task;
}

function legacyTask(manifest: WorkspaceManifest): PersistedTask | undefined {
  const last = manifest.lastTask;
  if (!last) return undefined;
  const id = "legacy-" + manifest.feature + "-" + last.startedAt.replace(/[^0-9]/g, "").slice(0, 14);
  const components: Record<string, PersistedTaskComponent> = {};
  for (const [name, component] of Object.entries(last.components)) {
    const source = manifest.components[name];
    components[name] = {
      status: component.status as PersistedComponentStatus,
      cwd: source?.path ?? manifest.root,
      branch: source?.branch ?? "",
      exitCode: component.exitCode,
      output: component.summary,
      startedAt: last.startedAt,
      completedAt: last.completedAt,
    };
  }
  return {
    id,
    feature: manifest.feature,
    task: last.task,
    status: last.status,
    createdAt: last.startedAt,
    startedAt: last.startedAt,
    completedAt: last.completedAt,
    backendFirst: false,
    components,
    legacy: true,
  };
}

export function listTaskRecords(cwd: string): PersistedTask[] {
  const registry = loadTaskRegistry(cwd);
  const tasks = [...registry.tasks];
  for (const manifest of listManifests(cwd)) {
    const legacy = legacyTask(manifest);
    if (!legacy) continue;
    const duplicate = tasks.some((item) => item.feature === legacy.feature && item.startedAt === legacy.startedAt);
    if (!duplicate) tasks.push(legacy);
  }
  return tasks.sort((a, b) => (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt));
}

export function listTaskWorkspaceGroups(cwd: string): TaskWorkspaceGroup[] {
  const manifests = listManifests(cwd);
  const localManifestPath = findManifestPath(cwd);
  const localFeature = localManifestPath ? loadManifest(localManifestPath).feature : undefined;
  const tasks = listTaskRecords(cwd).filter((item) => !localFeature || item.feature === localFeature);
  const groups = new Map<string, TaskWorkspaceGroup>();
  for (const manifest of manifests) {
    groups.set(manifest.feature, {
      feature: manifest.feature,
      status: manifest.status,
      root: manifest.root,
      components: Object.keys(manifest.components),
      tasks: [],
    });
  }
  for (const task of tasks) {
    let group = groups.get(task.feature);
    if (!group) {
      group = { feature: task.feature, status: "missing", root: "", components: Object.keys(task.components), tasks: [] };
      groups.set(task.feature, group);
    }
    group.tasks.push(task);
  }
  return [...groups.values()].sort((a, b) => a.feature.localeCompare(b.feature));
}
