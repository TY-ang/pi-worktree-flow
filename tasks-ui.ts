import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { listTaskWorkspaceGroups, type PersistedTask, type TaskWorkspaceGroup } from "./tasks.ts";

export interface TasksDashboardOptions {
  cwd: string;
  initialFeature?: string;
  cancelTask: (taskId: string) => void;
}

type Page = "workspaces" | "tasks" | "detail";

function crop(value: string, width: number): string {
  if (width < 2) return "";
  let result = "";
  let used = 0;
  for (const char of value) {
    const size = char.codePointAt(0)! > 0xff ? 2 : 1;
    if (used + size > width - 1) return result + "…";
    result += char;
    used += size;
  }
  return result;
}

function elapsed(task: PersistedTask): string {
  const start = Date.parse(task.startedAt ?? task.createdAt);
  const end = task.completedAt ? Date.parse(task.completedAt) : Date.now();
  const seconds = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.floor((end - start) / 1000)) : 0;
  return String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
}

function icon(status: string): string {
  if (status === "running") return "●";
  if (status === "queued") return "○";
  if (status === "completed") return "✓";
  if (status === "cancelled") return "■";
  if (status === "partial") return "◐";
  return "✗";
}

class TasksDashboard {
  private groups: TaskWorkspaceGroup[] = [];
  private page: Page = "workspaces";
  private workspaceIndex = 0;
  private taskIndex = 0;
  private detailScroll = 0;
  private readonly options: TasksDashboardOptions;
  private readonly theme: any;
  private readonly changed: () => void;
  private readonly closed: () => void;

  constructor(options: TasksDashboardOptions, theme: any, changed: () => void, closed: () => void) {
    this.options = options;
    this.theme = theme;
    this.changed = changed;
    this.closed = closed;
    this.reload();
    const initial = this.groups.findIndex((item) => item.feature === options.initialFeature);
    if (initial >= 0) this.workspaceIndex = initial;
  }

  private group(): TaskWorkspaceGroup | undefined { return this.groups[this.workspaceIndex]; }
  private task(): PersistedTask | undefined { return this.group()?.tasks[this.taskIndex]; }

  reload(): void {
    const feature = this.group()?.feature;
    const taskId = this.task()?.id;
    this.groups = listTaskWorkspaceGroups(this.options.cwd);
    if (feature) {
      const index = this.groups.findIndex((item) => item.feature === feature);
      if (index >= 0) this.workspaceIndex = index;
    }
    this.workspaceIndex = Math.max(0, Math.min(this.workspaceIndex, Math.max(0, this.groups.length - 1)));
    if (taskId) {
      const index = this.group()?.tasks.findIndex((item) => item.id === taskId) ?? -1;
      if (index >= 0) this.taskIndex = index;
    }
    this.taskIndex = Math.max(0, Math.min(this.taskIndex, Math.max(0, (this.group()?.tasks.length ?? 1) - 1)));
  }

  private move(delta: number): void {
    if (this.page === "detail") { this.detailScroll = Math.max(0, this.detailScroll + delta); return; }
    if (this.page === "workspaces") {
      this.workspaceIndex = Math.max(0, Math.min(this.groups.length - 1, this.workspaceIndex + delta));
      this.taskIndex = 0;
      return;
    }
    this.taskIndex = Math.max(0, Math.min((this.group()?.tasks.length ?? 1) - 1, this.taskIndex + delta));
  }

  handleInput(data: string): void {
    if (data === "q" || (data === "\u001b" && this.page === "workspaces")) { this.closed(); return; }
    if (data === "r") this.reload();
    else if (data === "\u001b[A" || data === "k") this.move(-1);
    else if (data === "\u001b[B" || data === "j") this.move(1);
    else if (data === "\r" || data === "\n") {
      if (this.page === "workspaces") this.page = "tasks";
      else if (this.page === "tasks" && this.task()) { this.page = "detail"; this.detailScroll = 0; }
    } else if (data === "\u001b" || data === "\u001b[D" || data === "h") {
      if (this.page === "detail") this.page = "tasks";
      else if (this.page === "tasks") this.page = "workspaces";
    } else if (data === "c") {
      const task = this.task();
      if (task && (task.status === "running" || task.status === "queued")) this.options.cancelTask(task.id);
      this.reload();
    }
    this.changed();
  }

  private breadcrumb(): string {
    if (this.page === "workspaces") return "Worktrees";
    if (this.page === "tasks") return "Worktrees > " + (this.group()?.feature ?? "-");
    return "Worktrees > " + (this.group()?.feature ?? "-") + " > " + (this.task()?.id ?? "-");
  }

  private workspaceLines(width: number): string[] {
    if (!this.groups.length) return ["尚未登记功能工作区。"];
    return this.groups.map((group, index) => {
      const running = group.tasks.filter((item) => item.status === "running" || item.status === "queued").length;
      const done = group.tasks.filter((item) => item.status === "completed").length;
      const failed = group.tasks.filter((item) => item.status === "failed" || item.status === "partial").length;
      const prefix = index === this.workspaceIndex ? "> " : "  ";
      return crop(prefix + group.feature.padEnd(18) + " " + group.status.padEnd(9) + " running " + running + " / done " + done + " / failed " + failed, width);
    });
  }

  private taskLines(width: number): string[] {
    const tasks = this.group()?.tasks ?? [];
    if (!tasks.length) return ["当前工作树还没有任务记录。"];
    return tasks.map((task, index) => crop(
      (index === this.taskIndex ? "> " : "  ") + icon(task.status) + " " + task.id.padEnd(28) + " " + task.status.padEnd(10) + " " + elapsed(task) + "  " + task.task,
      width,
    ));
  }

  private detailLines(width: number): string[] {
    const task = this.task();
    if (!task) return ["任务不存在。"];
    const lines = ["状态：" + task.status, "耗时：" + elapsed(task), "任务：" + task.task, "创建：" + task.createdAt, "", "组件："];
    for (const [name, component] of Object.entries(task.components)) {
      lines.push("  " + icon(component.status) + " " + name + " — " + component.status + (component.progress ? " — " + component.progress : ""));
      lines.push("    分支：" + component.branch, "    路径：" + component.cwd);
      if (component.toolCount !== undefined) lines.push("    工具调用：" + component.toolCount);
      if (component.exitCode !== undefined) lines.push("    退出码：" + component.exitCode);
      if (component.output) {
        lines.push("    结果：");
        for (const outputLine of component.output.split("\n").slice(0, 14)) lines.push("      " + outputLine);
      }
      if (component.stderr) lines.push("    错误：" + component.stderr.split("\n")[0]);
    }
    if (task.error) lines.push("", "错误：" + task.error);
    return lines.slice(this.detailScroll, this.detailScroll + 28).map((line) => crop(line, width));
  }

  render(width: number): string[] {
    const lines = [
      this.theme.fg("accent", this.theme.bold(this.breadcrumb())),
      this.theme.fg("dim", "↑↓/jk 选择或滚动 • Enter 进入 • Esc/← 返回 • r 刷新 • c 取消 • q 关闭"),
      this.theme.fg("borderMuted", "─".repeat(Math.max(1, Math.min(width, 80)))),
    ];
    const body = this.page === "workspaces" ? this.workspaceLines(width) : this.page === "tasks" ? this.taskLines(width) : this.detailLines(width);
    for (const line of body) lines.push(line.startsWith("> ") ? this.theme.fg("accent", line) : line);
    return lines;
  }

  invalidate(): void {}
}

export async function showTasksDashboard(ctx: ExtensionCommandContext, options: TasksDashboardOptions): Promise<void> {
  if (ctx.mode !== "tui") throw new Error("/worktree tasks 独立页面仅支持 TUI 模式");
  await ctx.ui.custom<void>((tui, theme, _keys, done) => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const close = () => { if (timer) clearInterval(timer); done(undefined); };
    const dashboard = new TasksDashboard(options, theme, () => tui.requestRender(), close);
    timer = setInterval(() => { dashboard.reload(); tui.requestRender(); }, 1_000);
    return {
      render: (width: number) => dashboard.render(width),
      handleInput: (data: string) => dashboard.handleInput(data),
      invalidate: () => dashboard.invalidate(),
    };
  });
}
