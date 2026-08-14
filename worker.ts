import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, isAbsolute, relative } from "node:path";

export interface WorkerRequest {
  feature: string;
  component: string;
  cwd: string;
  branch: string;
  task: string;
  sharedContext?: string;
}

export interface WorkerResult {
  component: string;
  cwd: string;
  exitCode: number;
  output: string;
  stderr: string;
  stopReason?: string;
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
  if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  const execName = basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  if (!isGenericRuntime) return { command: process.execPath, args };
  return { command: process.platform === "win32" ? "pi.cmd" : "pi", args };
}

function buildWorkerPrompt(request: WorkerRequest): string {
  return [
    `你是功能 ${request.feature} 的 ${request.component} 执行 Worker。`,
    `当前工作目录已经绑定到：${request.cwd}`,
    `当前目标分支：${request.branch}`,
    "只允许修改当前工作目录及其子目录；禁止修改主工作树、来源仓库或其他组件工作树。",
    "开始前读取当前项目的 AGENTS.md/CLAUDE.md 和相关代码。",
    "不要创建、切换或删除 Git Worktree；不要提交、推送或重写 Git 历史。",
    "当前 Worker 不提供 Bash 工具；完成实现后报告建议的验证命令，由用户或主会话自行执行。",
    "只使用 read、grep、find、ls、edit、write 完成代码工作。",
    request.sharedContext ? `其他组件已完成并返回以下上下文：\n${request.sharedContext}` : "",
    `复合任务：\n${request.task}`,
    "最终回复必须包含：修改摘要、修改文件、验证命令及结果、接口/契约变化、遗留问题。",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function extractText(message: any): string {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return "";
  return message.content
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n");
}

function capText(value: string, maxBytes = 50 * 1024): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let result = value.slice(0, maxBytes);
  while (Buffer.byteLength(result, "utf8") > maxBytes) result = result.slice(0, -1);
  return `${result}\n\n[输出已截断]`;
}

export async function runWorker(
  request: WorkerRequest,
  extensionPath: string,
  signal?: AbortSignal,
  onProgress?: (message: string) => void,
): Promise<WorkerResult> {
  const args = [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--approve",
    "--no-extensions",
    "-e",
    extensionPath,
    "--tools",
    "read,grep,find,ls,edit,write",
    buildWorkerPrompt(request),
  ];
  const invocation = getPiInvocation(args);
  const messages: any[] = [];
  let stderr = "";
  let buffer = "";
  let stopReason: string | undefined;
  let toolCount = 0;
  const startedAt = Date.now();
  onProgress?.(`${request.component}: Worker 已启动`);

  const exitCode = await new Promise<number>((resolve) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: request.cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PI_WORKTREE_FLOW_WORKER_SCOPE: request.cwd,
        PI_WORKTREE_FLOW_COMPONENT: request.component,
        PI_WORKTREE_FLOW_FEATURE: request.feature,
      },
    });

    const heartbeat = setInterval(() => {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      onProgress?.(`${request.component}: 运行中 ${seconds}s，已执行 ${toolCount} 个工具`);
    }, 10_000);

    const processLine = (line: string) => {
      if (!line.trim()) return;
      try {
        const event = JSON.parse(line);
        if (event.type === "tool_execution_start") {
          toolCount += 1;
          const pathTarget = event.args?.path;
          const textTarget = event.args?.pattern ?? event.args?.query;
          const target = typeof pathTarget === "string" && pathTarget
            ? isAbsolute(pathTarget) ? relative(request.cwd, pathTarget) || "." : pathTarget
            : typeof textTarget === "string" ? textTarget : "";
          onProgress?.(`${request.component}: ${event.toolName}${target ? ` — ${target}` : ""}`);
        }
        if (event.type === "tool_execution_end" && event.isError) {
          onProgress?.(`${request.component}: ${event.toolName} 执行失败`);
        }
        if (event.type === "message_end" && event.message) {
          messages.push(event.message);
          if (event.message.role === "assistant") {
            stopReason = event.message.stopReason;
            const latest = extractText(event.message);
            if (latest) onProgress?.(`${request.component}: Worker 已返回结果`);
          }
        }
      } catch {
        // JSON mode may still emit non-JSON diagnostics; stderr is reported separately.
      }
    };

    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) processLine(line);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearInterval(heartbeat);
      stderr += `${error.message}\n`;
      resolve(1);
    });
    child.on("close", (code) => {
      clearInterval(heartbeat);
      if (buffer.trim()) processLine(buffer);
      onProgress?.(`${request.component}: Worker 已结束，退出码 ${code ?? 1}`);
      resolve(code ?? 1);
    });

    if (signal) {
      const abort = () => child.kill("SIGTERM");
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    }
  });

  let output = "";
  for (let index = messages.length - 1; index >= 0; index--) {
    output = extractText(messages[index]);
    if (output) break;
  }

  return {
    component: request.component,
    cwd: request.cwd,
    exitCode,
    output: capText(output || stderr.trim() || "Worker 未返回文本结果"),
    stderr: capText(stderr.trim(), 16 * 1024),
    stopReason,
  };
}
