import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve } from "node:path";
import {
  formatError,
  isPathWithin,
  isWritePathWithin,
  normalizeComponentName,
  parseCreateIntent,
  parseTaskIntent,
  resolveToolPath,
  shellMentionsParentEscape,
  slugifyFeature,
} from "./core.ts";
import {
  componentGitStatus,
  createLinkedWorktree,
  effectiveConfigProjectName,
  findConfigPath,
  findManifestPath,
  findProjectConfigPath,
  findProjectRoot,
  globalConfigPath,
  isGlobalConfigPath,
  gitExec,
  listManifests,
  loadConfig,
  loadManifest,
  MANIFEST_FILE,
  resolveManifest,
  saveConfig,
  saveGlobalConfig,
  saveManifest,
  type WorkspaceComponent,
  type WorkspaceManifest,
  type WorktreeFlowConfig,
} from "./workspace.ts";
import { runWorker, type WorkerRequest, type WorkerResult } from "./worker.ts";
import { addTaskRecord, updateTaskRecord, type PersistedTask, type PersistedTaskStatus } from "./tasks.ts";
import { showTasksDashboard } from "./tasks-ui.ts";

const EXTENSION_PATH = fileURLToPath(import.meta.url);
const ACTIVE_TASKS = new Map<string, AbortController>();
const HELP = `worktree-flow 命令：
/worktree create <自然语言描述> [--dry-run]
/worktree status [功能工作区]
/worktree finish [功能工作区] [--cleanup]
/worktree config [show|project|global|guard]
/worktree tasks [功能工作区]
/task [功能工作区] [--only backend,frontend] [--backend-first] <任务内容>`;

function emit(pi: ExtensionAPI, content: string): void {
  pi.sendMessage({ customType: "worktree-flow", content, display: true });
}

function quote(value: string): string {
  return value.includes(" ") ? `"${value}"` : value;
}

async function askRequired(ctx: ExtensionCommandContext, title: string, initial = ""): Promise<string> {
  if (!ctx.hasUI) throw new Error(`${title}不能为空`);
  const value = await ctx.ui.input(title, initial);
  if (!value?.trim()) throw new Error(`已取消：${title}`);
  return value.trim();
}

async function askComponents(ctx: ExtensionCommandContext, config: WorktreeFlowConfig): Promise<string[]> {
  if (!ctx.hasUI) throw new Error("请在创建描述中明确参与组件，例如：backend,frontend");
  const availability = (name: string) => config.repositories[name] ? "已配置" : "未配置，将继续询问仓库路径";
  const presets = [
    { label: `仅 backend（${availability("backend")}）`, value: ["backend"] },
    { label: `仅 frontend（${availability("frontend")}）`, value: ["frontend"] },
    { label: "backend + frontend", value: ["backend", "frontend"] },
    { label: "自定义组件（随后输入逗号分隔名称）", value: [] },
  ];
  const selected = await ctx.ui.select("选择参与组件（↑↓选择，Enter 确认）", presets.map((item) => item.label));
  if (!selected) throw new Error("已取消：参与组件选择");
  const preset = presets.find((item) => item.label === selected);
  if (preset?.value.length) return preset.value;
  const custom = await askRequired(ctx, "自定义参与组件（例如 backend,frontend）", "backend,frontend");
  return custom.split(/[,，+]/).map(normalizeComponentName).filter(Boolean);
}

async function askSharedBranch(ctx: ExtensionCommandContext, defaultBranch: string): Promise<string> {
  if (!ctx.hasUI) return defaultBranch;
  const useDefault = `使用默认分支：${defaultBranch}`;
  const selected = await ctx.ui.select("选择统一分支名（Enter 使用默认值）", [useDefault, "输入自定义分支名"]);
  if (!selected) throw new Error("已取消：统一分支名选择");
  if (selected === useDefault) return defaultBranch;
  return askRequired(ctx, "自定义统一分支名", defaultBranch);
}

function formatCreatePreview(manifest: WorkspaceManifest): string {
  const lines = [
    `项目：${manifest.projectName}`,
    `功能工作区：${manifest.feature}`,
    `根目录：${manifest.root}`,
    "",
  ];
  for (const component of Object.values(manifest.components)) {
    lines.push(
      `[${component.name}]`,
      `  来源：${component.sourcePath}`,
      `  分支：${component.branch}`,
      `  基准：${component.baseBranch}`,
      `  目标：${component.path}`,
    );
  }
  return lines.join("\n");
}

async function ensureCreateInputs(
  args: string,
  ctx: ExtensionCommandContext,
): Promise<{
  configPath: string;
  config: WorktreeFlowConfig;
  manifest: WorkspaceManifest;
  dryRun: boolean;
  configChanged: boolean;
}> {
  const configPath = findConfigPath(ctx.cwd);
  if (!configPath) throw new Error(`未找到配置：${join(ctx.cwd, ".pi", "worktree-flow.json")}`);
  const config = loadConfig(configPath, effectiveConfigProjectName(ctx.cwd, configPath));
  const intent = parseCreateIntent(args);

  const featureInput = intent.feature ?? (await askRequired(ctx, "功能工作区名称"));
  const feature = slugifyFeature(featureInput);
  let components = intent.components;
  if (components.length === 0) components = await askComponents(ctx, config);
  components = [...new Set(components)];
  const sharedBranch = intent.sharedBranch
    ?? (Object.keys(intent.componentBranches).length === 0
      ? await askSharedBranch(ctx, `${config.defaultBranchPrefix}${feature}`)
      : undefined);

  const root = resolve(config.worktreeRoot, config.projectName, feature);
  if (!isPathWithin(root, config.worktreeRoot)) throw new Error(`功能目录越界: ${root}`);
  if (existsSync(join(root, MANIFEST_FILE))) throw new Error(`功能工作区已登记，请使用 status 查看: ${feature}`);
  if (existsSync(root) && readdirSync(root).length > 0) {
    throw new Error(`功能目录已存在且非空，拒绝写入：${root}`);
  }

  const workspaceComponents: Record<string, WorkspaceComponent> = {};
  let configChanged = false;
  for (const name of components) {
    let repository = config.repositories[name];
    if (!repository?.path) {
      const path = await askRequired(ctx, `${name} 来源仓库绝对路径`);
      repository = { path };
      config.repositories[name] = repository;
      configChanged = true;
    }
    const sourcePath = resolve(repository.path);
    if (isPathWithin(root, sourcePath)) {
      throw new Error(`功能工作区不能放在来源主工作树内部：${root} ← ${sourcePath}`);
    }
    const branch = intent.componentBranches[name]
      ?? sharedBranch
      ?? `${config.defaultBranchPrefix}${feature}`;
    const baseBranch = intent.baseBranch
      ?? repository.defaultBaseBranch
      ?? config.defaultBaseBranch;
    workspaceComponents[name] = {
      name,
      repository: name,
      sourcePath,
      branch,
      baseBranch,
      path: join(root, name),
      state: "planned",
    };
  }

  const now = new Date().toISOString();
  return {
    configPath,
    config,
    dryRun: intent.dryRun,
    configChanged,
    manifest: {
      version: 1,
      projectName: config.projectName,
      feature,
      root,
      sourceCwd: ctx.cwd,
      configPath,
      createdAt: now,
      updatedAt: now,
      status: "planned",
      components: workspaceComponents,
    },
  };
}

function defaultWorktreeConfig(cwd: string) {
  return { version: 1, worktreeRoot: join(homedir(), "worktrees"), projectName: basename(findProjectRoot(cwd)), defaultBaseBranch: "main", defaultBranchPrefix: "feature/", orchestratorGuard: true, repositories: {} };
}

function configForScope(ctx: ExtensionCommandContext, scope: string) {
  const projectPath = join(findProjectRoot(ctx.cwd), ".pi", "worktree-flow.json");
  const globalPath = globalConfigPath();
  const effectivePath = findConfigPath(ctx.cwd);
  const fallback = effectivePath ? loadConfig(effectivePath, basename(findProjectRoot(ctx.cwd))) : defaultWorktreeConfig(ctx.cwd);
  if (scope === "global") {
    return {
      path: globalPath,
      config: existsSync(globalPath) ? loadConfig(globalPath, basename(findProjectRoot(ctx.cwd))) : defaultWorktreeConfig(ctx.cwd),
    };
  }
  return { path: projectPath, config: existsSync(projectPath) ? loadConfig(projectPath, basename(findProjectRoot(ctx.cwd))) : fallback };
}

async function handleConfig(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
  const parts = args.trim() ? args.trim().split(/\s+/) : [];
  const action = (parts[0] || "show").toLowerCase();
  const projectPath = findProjectConfigPath(ctx.cwd);
  const globalPath = globalConfigPath();
  const effectivePath = findConfigPath(ctx.cwd);
  if (action === "show" || action === "list") {
    if (!effectivePath) { emit(pi, "没有找到项目级或全局配置。使用 /worktree config project 或 /worktree config global 创建。"); return; }
    const config = loadConfig(effectivePath, basename(findProjectRoot(ctx.cwd)));
    emit(pi, ["## worktree-flow 配置", "", "生效范围：" + (isGlobalConfigPath(effectivePath) ? "global" : existsSync(globalPath) ? "project + global defaults" : "project"), "生效文件：" + effectivePath, "项目配置：" + (projectPath || "不存在"), "全局配置：" + globalPath, "工作树根目录：" + config.worktreeRoot, "项目名：" + (config.projectName || "未设置"), "基准分支：" + config.defaultBaseBranch, "分支前缀：" + config.defaultBranchPrefix, "主工作树保护：" + (config.orchestratorGuard === false ? "关闭" : "开启"), "仓库映射：" + (Object.keys(config.repositories).join(", ") || "暂无")].join("\n"));
    return;
  }
  if (action === "guard") {
    const value = (parts[1] || "").toLowerCase();
    if (value !== "on" && value !== "off") throw new Error("用法：/worktree config guard on|off [--global]");
    const scope = parts.includes("--global") ? "global" : "project";
    const target = configForScope(ctx, scope);
    target.config.orchestratorGuard = value === "on";
    mkdirSync(dirname(target.path), { recursive: true });
    if (scope === "global") saveGlobalConfig(target.path, target.config);
    else saveConfig(target.path, target.config);
    emit(pi, "已" + (value === "on" ? "开启" : "关闭") + " " + scope + " 主工作树保护：" + target.path);
    return;
  }
  if (action !== "project" && action !== "global") throw new Error("用法：/worktree config [show|project|global]");
  const scope = action;
  const target = configForScope(ctx, scope);
  target.config.worktreeRoot = await askRequired(ctx, "Worktree 根目录", target.config.worktreeRoot);
  if (scope === "project") target.config.projectName = await askRequired(ctx, "项目名", target.config.projectName || basename(findProjectRoot(ctx.cwd)));
  target.config.defaultBaseBranch = await askRequired(ctx, "默认基准分支", target.config.defaultBaseBranch);
  target.config.defaultBranchPrefix = await askRequired(ctx, "默认分支前缀", target.config.defaultBranchPrefix);
  mkdirSync(dirname(target.path), { recursive: true });
  if (scope === "global") saveGlobalConfig(target.path, target.config);
  else saveConfig(target.path, target.config);
  emit(pi, "已保存 " + scope + " 配置：" + target.path);
}

async function handleCreate(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): Promise<void> {
  const prepared = await ensureCreateInputs(args, ctx);
  const preview = formatCreatePreview(prepared.manifest);
  if (prepared.dryRun) {
    emit(pi, `## Worktree 创建预览（dry-run）\n\n\`\`\`text\n${preview}\n\`\`\`\n\n未执行 Git 操作。`);
    return;
  }

  if (!ctx.hasUI) throw new Error("非交互模式必须使用 --dry-run");
  const confirmed = await ctx.ui.confirm("确认创建多仓库功能工作区？", preview);
  if (!confirmed) {
    ctx.ui.notify("已取消，未执行 Git 操作", "info");
    return;
  }

  mkdirSync(prepared.manifest.root, { recursive: true });
  saveManifest(prepared.manifest);
  if (prepared.configChanged) {
    if (isGlobalConfigPath(prepared.configPath)) saveGlobalConfig(prepared.configPath, prepared.config);
    else saveConfig(prepared.configPath, prepared.config);
  }

  for (const [name, component] of Object.entries(prepared.manifest.components)) {
    ctx.ui.setStatus("worktree-flow", `创建 ${prepared.manifest.feature}/${name}`);
    prepared.manifest.components[name] = await createLinkedWorktree(pi, component);
    saveManifest(prepared.manifest);
  }

  const failed = Object.values(prepared.manifest.components).filter((item) => item.state === "failed");
  prepared.manifest.status = failed.length === 0 ? "ready" : "partial";
  saveManifest(prepared.manifest);
  ctx.ui.setStatus("worktree-flow", `${prepared.manifest.feature}: ${prepared.manifest.status}`);

  const details = Object.values(prepared.manifest.components)
    .map((item) => `- ${item.name}: ${item.state}${item.error ? ` — ${item.error}` : ""}`)
    .join("\n");
  emit(
    pi,
    `## 功能工作区创建${failed.length === 0 ? "完成" : "部分失败"}\n\n${details}\n\n清单：\`${join(prepared.manifest.root, MANIFEST_FILE)}\``,
  );
}

async function handleStatus(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): Promise<void> {
  const feature = args.trim() || undefined;
  if (!feature && !findManifestPath(ctx.cwd)) {
    const manifests = listManifests(ctx.cwd);
    if (manifests.length === 0) {
      emit(pi, "尚未登记功能工作区。");
      return;
    }
    emit(
      pi,
      `## 功能工作区\n\n${manifests.map((item) => `- ${item.feature}: ${item.status} — ${item.root}`).join("\n")}`,
    );
    return;
  }

  const manifest = resolveManifest(ctx.cwd, feature);
  const lines = [`## ${manifest.feature} 状态`, ""];
  for (const component of Object.values(manifest.components)) {
    if (!existsSync(component.path)) {
      lines.push(`- ${component.name}: ${component.state}，目录不存在 — ${component.path}`);
      continue;
    }
    const status = await componentGitStatus(pi, component);
    lines.push(
      `- ${component.name}: ${status.error ? `错误 ${status.error}` : `${status.branch}，${status.dirty ? `${status.changes} 个变更` : "clean"}`} — ${component.path}`,
    );
  }
  if (manifest.lastTask) lines.push("", `最近任务：${manifest.lastTask.status} — ${manifest.lastTask.task}`);
  emit(pi, lines.join("\n"));
}

function buildSessionContext(ctx: ExtensionCommandContext): string {
  const entries = ctx.sessionManager.getBranch() as any[];
  const messages = entries
    .filter((entry) => entry?.type === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant"))
    .map((entry) => {
      const message = entry.message;
      const parts = Array.isArray(message.content)
        ? message.content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n")
        : String(message.content ?? "");
      return `${message.role}: ${parts}`;
    })
    .filter((text) => text.trim());
  const recent = messages.slice(-8).join("\n\n");
  if (Buffer.byteLength(recent, "utf8") <= 12 * 1024) return recent;
  return recent.slice(-12 * 1024);
}

function workerRequest(manifest: WorkspaceManifest, component: WorkspaceComponent, task: string, sharedContext?: string): WorkerRequest {
  return {
    feature: manifest.feature,
    component: component.name,
    cwd: component.path,
    branch: component.branch,
    task,
    sharedContext,
  };
}

async function dispatchWorkers(
  manifest: WorkspaceManifest,
  components: WorkspaceComponent[],
  task: string,
  backendFirst: boolean,
  sharedContext: string,
  signal: AbortSignal,
  onProgress: (component: string, message: string) => void,
): Promise<WorkerResult[]> {
  const run = (component: WorkspaceComponent, extraContext?: string) =>
    runWorker(
      workerRequest(manifest, component, task, [sharedContext, extraContext].filter(Boolean).join("\n\n")),
      EXTENSION_PATH,
      signal,
      (message) => onProgress(component.name, message),
    );

  const backend = components.find((component) => component.name === "backend");
  if (!backendFirst || !backend || components.length === 1) return Promise.all(components.map((component) => run(component)));

  const backendResult = await run(backend);
  if (backendResult.exitCode !== 0) return [backendResult];
  const rest = components.filter((component) => component !== backend);
  const followUps = await Promise.all(rest.map((component) => run(component, `backend Worker 返回：\n${backendResult.output}`)));
  return [backendResult, ...followUps];
}

function createTaskId(feature: string): string {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  return `${feature}-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

function setTaskStatus(ctx: ExtensionCommandContext): void {
  const count = ACTIVE_TASKS.size;
  ctx.ui.setStatus("worktree-flow", count > 0 ? `worktree-flow: ${count} running` : "worktree-flow: tasks idle");
}

function cancelPersistedTask(cwd: string, taskId: string): void {
  const active = ACTIVE_TASKS.get(taskId);
  if (active) active.abort();
  updateTaskRecord(cwd, taskId, (task) => {
    if (task.status !== "running" && task.status !== "queued") return;
    task.status = "cancelled";
    task.completedAt = new Date().toISOString();
    for (const component of Object.values(task.components)) {
      if (component.status === "running" || component.status === "queued") component.status = "cancelled";
    }
  });
}

async function executePersistedTask(
  pi: ExtensionAPI,
  taskId: string,
  registryCwd: string,
  manifest: WorkspaceManifest,
  components: WorkspaceComponent[],
  taskText: string,
  backendFirst: boolean,
  sharedContext: string,
  controller: AbortController,
  ctx: ExtensionCommandContext,
): Promise<void> {
  try {
    const results = await dispatchWorkers(
      manifest,
      components,
      taskText,
      backendFirst,
      sharedContext,
      controller.signal,
      (componentName, message) => {
        updateTaskRecord(registryCwd, taskId, (task) => {
          const component = task.components[componentName];
          if (!component) return;
          component.status = "running";
          component.progress = message.replace(new RegExp(`^${componentName}:\s*`), "");
          component.startedAt ??= new Date().toISOString();
          const count = message.match(/已执行\s+(\d+)\s+个工具/);
          if (count) component.toolCount = Number(count[1]);
        });
        setTaskStatus(ctx);
      },
    );

    const cancelled = controller.signal.aborted;
    const success = results.filter((result) => result.exitCode === 0).length;
    const finalStatus: PersistedTaskStatus = cancelled
      ? "cancelled"
      : success === results.length ? "completed" : success === 0 ? "failed" : "partial";
    const completedAt = new Date().toISOString();

    updateTaskRecord(registryCwd, taskId, (task) => {
      task.status = finalStatus;
      task.completedAt = completedAt;
      for (const component of components) {
        if (!results.some((result) => result.component === component.name)) {
          task.components[component.name].status = cancelled ? "cancelled" : "not-started";
          task.components[component.name].completedAt = completedAt;
        }
      }
      for (const result of results) {
        const component = task.components[result.component];
        component.status = cancelled ? "cancelled" : result.exitCode === 0 ? "completed" : "failed";
        component.exitCode = result.exitCode;
        component.output = result.output;
        component.stderr = result.stderr;
        component.progress = undefined;
        component.completedAt = completedAt;
      }
    });

    manifest.status = finalStatus === "completed" ? "ready" : "partial";
    if (manifest.lastTask) {
      manifest.lastTask.completedAt = completedAt;
      manifest.lastTask.status = finalStatus === "cancelled" ? "failed" : finalStatus;
      for (const component of components) {
        const result = results.find((item) => item.component === component.name);
        manifest.lastTask.components[component.name] = result
          ? { status: result.exitCode === 0 && !cancelled ? "completed" : "failed", exitCode: result.exitCode, summary: result.output.slice(0, 2000) }
          : { status: "not-started" };
      }
    }
    saveManifest(manifest);
    ctx.ui.notify(`任务 ${taskId}: ${finalStatus}`, finalStatus === "completed" ? "info" : "warning");
    emit(pi, `任务 ${taskId} 已${finalStatus === "completed" ? "完成" : finalStatus === "cancelled" ? "取消" : "结束"}；使用 /worktree tasks 查看详情。`);
  } catch (error) {
    const message = formatError(error);
    const completedAt = new Date().toISOString();
    updateTaskRecord(registryCwd, taskId, (task) => {
      task.status = controller.signal.aborted ? "cancelled" : "failed";
      task.error = message;
      task.completedAt = completedAt;
    });
    manifest.status = "partial";
    if (manifest.lastTask) {
      manifest.lastTask.status = "failed";
      manifest.lastTask.completedAt = completedAt;
    }
    saveManifest(manifest);
    ctx.ui.notify(`任务 ${taskId} 失败：${message}`, "error");
  } finally {
    ACTIVE_TASKS.delete(taskId);
    setTaskStatus(ctx);
  }
}

async function handleTasksPage(args: string, ctx: ExtensionCommandContext): Promise<void> {
  await showTasksDashboard(ctx, {
    cwd: ctx.cwd,
    initialFeature: args.trim() || undefined,
    cancelTask: (taskId) => cancelPersistedTask(ctx.cwd, taskId),
  });
}

async function handleTask(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): Promise<void> {
  const localManifestPath = findManifestPath(ctx.cwd);
  let intent = parseTaskIntent(args, Boolean(localManifestPath));
  let manifest: WorkspaceManifest;

  if (localManifestPath) {
    manifest = loadManifest(localManifestPath);
  } else {
    const manifests = listManifests(ctx.cwd);
    const explicit = intent.workspace
      ? manifests.find((item) => item.feature.toLowerCase() === intent.workspace!.toLowerCase())
      : undefined;
    if (explicit) {
      manifest = explicit;
    } else {
      // 首词不是已登记的功能名时，将整段文本视为任务，并通过下拉框选择目标工作区。
      intent = parseTaskIntent(args, true);
      if (manifests.length === 0) throw new Error("尚未登记功能工作区；请先使用 /worktree create");
      if (!ctx.hasUI) {
        throw new Error(`请指定功能工作区名称，可选：${manifests.map((item) => item.feature).join(", ")}`);
      }
      const options = manifests.map((item) => {
        const components = Object.keys(item.components).join(", ") || "无组件";
        return `${item.feature}（${item.status}；${components}）`;
      });
      const selected = await ctx.ui.select("选择任务目标功能工作区（↑↓选择，Enter 确认）", options);
      if (!selected) throw new Error("已取消：任务目标功能工作区选择");
      const selectedIndex = options.indexOf(selected);
      if (selectedIndex < 0) throw new Error("功能工作区选择无效");
      manifest = manifests[selectedIndex];
    }
  }

  let task = intent.task;
  if (!task) task = await askRequired(ctx, "复合任务内容（例如：实现登录接口）");

  const components = Object.values(manifest.components).filter((component) => {
    if (intent.only.length > 0 && !intent.only.includes(component.name)) return false;
    return ["created", "existing"].includes(component.state) && existsSync(component.path);
  });
  if (components.length === 0) throw new Error("没有可派发的组件 Worktree；请先检查工作区状态");

  for (let index = 0; index < components.length; index++) {
    for (let next = index + 1; next < components.length; next++) {
      if (isPathWithin(components[index].path, components[next].path) || isPathWithin(components[next].path, components[index].path)) {
        throw new Error(`组件工作树路径重叠，拒绝并行派发：${components[index].path} / ${components[next].path}`);
      }
    }
  }

  for (const component of components) {
    const status = await componentGitStatus(pi, component);
    if (status.error) throw new Error(`${component.name} 状态异常: ${status.error}`);
    if (status.branch !== component.branch) {
      throw new Error(`${component.name} 分支不匹配：期望 ${component.branch}，实际 ${status.branch}`);
    }
  }

  const startedAt = new Date().toISOString();
  manifest.status = "running";
  manifest.lastTask = {
    startedAt,
    task,
    status: "running",
    components: Object.fromEntries(components.map((component) => [component.name, { status: "running" }])),
  };
  saveManifest(manifest);

  const taskId = createTaskId(manifest.feature);
  const persistedTask: PersistedTask = {
    id: taskId,
    feature: manifest.feature,
    task,
    status: "running",
    createdAt: startedAt,
    startedAt,
    backendFirst: intent.backendFirst,
    components: Object.fromEntries(components.map((component) => [component.name, {
      status: "queued",
      cwd: component.path,
      branch: component.branch,
    }])),
  };
  addTaskRecord(ctx.cwd, persistedTask);

  const controller = new AbortController();
  ACTIVE_TASKS.set(taskId, controller);
  setTaskStatus(ctx);
  emit(pi, `任务 ${taskId} 已在后台派发到 ${components.map((item) => item.name).join(", ")}；使用 /worktree tasks 查看。`);
  const sharedContext = buildSessionContext(ctx);
  void executePersistedTask(
    pi,
    taskId,
    ctx.cwd,
    manifest,
    components,
    task,
    intent.backendFirst,
    sharedContext,
    controller,
    ctx,
  );
}

function isLikelyMutatingCommand(command: string): boolean {
  return [
    /\b(?:git\s+(?:add|commit|push|pull|merge|rebase|reset|checkout|switch|stash|clean)|git\s+worktree\s+(?:add|remove|prune))\b/i,
    /\b(?:rm|rmdir|del|erase|move|mv|cp|copy|mkdir|New-Item|Set-Content|Out-File|tee)\b/i,
    /\b(?:npm|pnpm|yarn|mvn|gradle|cargo)\s+(?:install|ci|add|remove|clean|test|package|compile|build)\b/i,
    /(?:^|[^>])>>?(?:\s*[^>])/,
  ].some((pattern) => pattern.test(command));
}

function isOrchestratorAllowedPath(pathValue: string, cwd: string): boolean {
  const target = resolveToolPath(pathValue, cwd);
  const projectRoot = findProjectRoot(cwd);
  if (isPathWithin(target, join(projectRoot, "docs"))) return true;
  if (isPathWithin(target, join(projectRoot, ".pi", "extensions", "worktree-flow"))) return true;
  if (target.toLowerCase() === join(projectRoot, ".pi", "worktree-flow.json").toLowerCase()) return true;
  const fileName = basename(target).toLowerCase();
  return ["readme.md", "agents.md", "claude.md", "contributing.md", "changelog.md"].includes(fileName);
}

function registerScopeGuard(pi: ExtensionAPI): void {
  const scope = process.env.PI_WORKTREE_FLOW_WORKER_SCOPE;
  const resolvedScope = scope ? resolve(scope) : undefined;

  pi.on("tool_call", (event, ctx) => {
    if (resolvedScope) {
      if ((event.toolName === "write" || event.toolName === "edit") && typeof (event.input as any).path === "string") {
        const target = resolveToolPath((event.input as any).path, resolvedScope);
        if (!isWritePathWithin(target, resolvedScope)) {
          return { block: true, reason: `Worker 只允许写入 ${resolvedScope}` };
        }
      }
      if (event.toolName === "bash" && typeof (event.input as any).command === "string") {
        const command = (event.input as any).command as string;
        if (/\b(?:cd|pushd|popd|Set-Location)\b/i.test(command) || /\bgit\s+-C\b/i.test(command) || shellMentionsParentEscape(command)) {
          return { block: true, reason: "Worker 禁止切换目录、使用 git -C 或通过 .. 越出当前工作树" };
        }
      }
      return undefined;
    }

    // 主工作树/功能工作区会话只负责编排；代码写入必须通过 /task Worker 完成。
    const configPath = findConfigPath(ctx.cwd);
    if (!configPath && !findManifestPath(ctx.cwd)) return undefined;
    if (configPath) {
      try {
        const config = loadConfig(configPath, effectiveConfigProjectName(ctx.cwd, configPath));
        if (config.orchestratorGuard === false) return undefined;
      } catch {
        // 配置错误交给具体命令报告；保护器不阻塞启动。
      }
    }
    if (event.toolName === "write" || event.toolName === "edit") {
      if (typeof (event.input as any).path === "string" && isOrchestratorAllowedPath((event.input as any).path, ctx.cwd)) return undefined;
      return { block: true, reason: "当前是编排会话，请通过 /task 将业务代码修改派发到功能 Worktree" };
    }
    if (event.toolName === "bash" && typeof (event.input as any).command === "string" && isLikelyMutatingCommand((event.input as any).command)) {
      return { block: true, reason: "编排会话禁止执行修改性 Bash；请使用 /worktree 或 /task" };
    }
    return undefined;
  });
}

export default function worktreeFlow(pi: ExtensionAPI) {
  registerScopeGuard(pi);

  pi.on("input", async (event, ctx) => {
    if (process.env.PI_WORKTREE_FLOW_WORKER_SCOPE) return { action: "continue" };
    if (event.source === "extension" || event.streamingBehavior || event.images?.length) return { action: "continue" };
    if (!event.text.trim() || event.text.trim().startsWith("/")) return { action: "continue" };
    if (!findManifestPath(ctx.cwd)) return { action: "continue" };
    try {
      await handleTask(pi, event.text.trim(), ctx as ExtensionCommandContext);
    } catch (error) {
      const message = formatError(error);
      ctx.ui.notify(message, "error");
      emit(pi, `任务派发失败：${message}`);
    }
    return { action: "handled" };
  });

  pi.on("session_start", (_event, ctx) => {
    const manifestPath = findManifestPath(ctx.cwd);
    if (manifestPath) {
      try {
        const manifest = loadManifest(manifestPath);
        ctx.ui.setStatus("worktree-flow", `workspace: ${manifest.feature}`);
      } catch {
        ctx.ui.setStatus("worktree-flow", "workspace: invalid manifest");
      }
    } else if (findConfigPath(ctx.cwd)) {
      const configPath = findConfigPath(ctx.cwd)!;
      const config = loadConfig(configPath, effectiveConfigProjectName(ctx.cwd, configPath));
      ctx.ui.setStatus("worktree-flow", config.orchestratorGuard === false ? "worktree-flow: guard disabled" : "worktree-flow: orchestrator");
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    for (const controller of ACTIVE_TASKS.values()) controller.abort();
    ACTIVE_TASKS.clear();
    ctx.ui.setStatus("worktree-flow", undefined);
  });

  pi.registerCommand("worktree", {
    description: "多仓库功能工作区：create | status | finish | config | tasks",
    handler: async (args, ctx) => {
      const match = args.trim().match(/^(create|status|finish|config|tasks|help)\b\s*([\s\S]*)$/i);
      if (!match || match[1].toLowerCase() === "help") {
        emit(pi, HELP);
        return;
      }
      const action = match[1].toLowerCase();
      const rest = match[2] ?? "";
      try {
        if (action === "create") await handleCreate(pi, rest, ctx);
        else if (action === "status") await handleStatus(pi, rest, ctx);
        else if (action === "finish") await handleFinish(pi, rest, ctx);
        else if (action === "config") await handleConfig(pi, rest, ctx);
        else if (action === "tasks") await handleTasksPage(rest, ctx);
      } catch (error) {
        const message = formatError(error);
        ctx.ui.notify(message, "error");
        emit(pi, `worktree-flow 失败：${message}`);
      }
    },
  });

  pi.registerCommand("task", {
    description: "向功能工作区下发跨组件复合任务",
    handler: async (args, ctx) => {
      try {
        await handleTask(pi, args, ctx);
      } catch (error) {
        const message = formatError(error);
        ctx.ui.notify(message, "error");
        emit(pi, `任务派发失败：${message}`);
      }
    },
  });
}
