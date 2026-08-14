import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export type ComponentName = "backend" | "frontend" | string;

export interface CreateIntent {
  feature?: string;
  components: string[];
  sharedBranch?: string;
  componentBranches: Record<string, string>;
  baseBranch?: string;
  dryRun: boolean;
}

export interface TaskIntent {
  workspace?: string;
  task: string;
  only: string[];
  backendFirst: boolean;
}

const COMPONENT_ALIASES: Record<string, string[]> = {
  backend: ["backend", "后端", "服务端"],
  frontend: ["frontend", "前端"],
};

const TOKEN_PATTERN = "[A-Za-z0-9][A-Za-z0-9._/-]*";

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

export function normalizeComponentName(value: string): string {
  const normalized = value.trim().toLowerCase();
  for (const [name, aliases] of Object.entries(COMPONENT_ALIASES)) {
    if (aliases.some((alias) => alias.toLowerCase() === normalized)) return name;
  }
  return normalized.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

export function slugifyFeature(value: string): string {
  const withoutPrefix = value.trim().replace(/^refs\/heads\//i, "").replace(/^feature\//i, "");
  const slug = withoutPrefix
    .normalize("NFKC")
    .replace(/[\\/]+/g, "-")
    .replace(/[^\p{Letter}\p{Number}._-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .toLowerCase();
  if (!slug) throw new Error("功能名称无法转换为安全目录名");
  if (slug === "." || slug === "..") throw new Error("功能名称不合法");
  return slug;
}

function extractComponentBranches(text: string): Record<string, string> {
  const branches: Record<string, string> = {};
  for (const [name, aliases] of Object.entries(COMPONENT_ALIASES)) {
    for (const alias of aliases) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const patterns = [
        new RegExp(`${escaped}\\s*(?:分支(?:名)?|branch)\\s*(?:使用|为|是|[:：=])?\\s*(${TOKEN_PATTERN})`, "i"),
        new RegExp(`${escaped}\\s*[=:：]\\s*(${TOKEN_PATTERN})`, "i"),
        new RegExp(`${escaped}\\s*(?:使用|用)\\s*(${TOKEN_PATTERN})`, "i"),
      ];
      for (const pattern of patterns) {
        const match = text.match(pattern);
        if (match?.[1] && !["工作树", "worktree"].includes(match[1].toLowerCase())) {
          branches[name] = match[1];
          break;
        }
      }
      if (branches[name]) break;
    }
  }
  return branches;
}

function extractFeature(text: string, branch?: string): string | undefined {
  const chineseFeature = "[\\u3400-\\u9fff][\\u3400-\\u9fffA-Za-z0-9_-]*";
  const patterns = [
    new RegExp(`(?:功能|工作区)\\s*(?:名称|名)?\\s*(?:为|是|叫|[:：=])?\\s*(${chineseFeature})`, "i"),
    new RegExp(`(${chineseFeature})\\s*(?:功能)?(?:工作区|工作树)`, "i"),
    new RegExp(`(?:功能|工作区)\\s*(?:名称|名)?\\s*(?:为|是|叫|[:：=])?\\s*(${TOKEN_PATTERN})`, "i"),
    new RegExp(`(?:为|给)\\s*(${TOKEN_PATTERN})\\s*(?:创建|建立|生成)`, "i"),
    new RegExp(`(${TOKEN_PATTERN})\\s*(?:功能)?(?:工作区|工作树|worktree)`, "i"),
    new RegExp(`(?:创建|建立|生成)\\s*(${TOKEN_PATTERN})\\s*(?:的)?`, "i"),
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const candidate = match[1].replace(/[，,。.;；]+$/g, "");
      const lowered = candidate.toLowerCase();
      if (candidate.includes("创建") || candidate.includes("建立") || candidate.includes("生成") || candidate.includes("前后端") || candidate.includes("后端") || candidate.includes("前端")) continue;
      if (!["backend", "frontend", "worktree"].includes(lowered)) return candidate;
    }
  }
  if (branch) return branch.split("/").filter(Boolean).at(-1);
  return undefined;
}

export function parseCreateIntent(input: string): CreateIntent {
  const text = input.trim();
  const components: string[] = [];
  const lower = text.toLowerCase();

  if (/前后端/.test(text)) components.push("backend", "frontend");
  for (const [name, aliases] of Object.entries(COMPONENT_ALIASES)) {
    if (aliases.some((alias) => lower.includes(alias.toLowerCase()))) components.push(name);
  }

  const componentBranches = extractComponentBranches(text);
  const explicitSharedBranchMatch = text.match(
    new RegExp(`(?:统一分支|分支统一|所有(?:组件|项目)?分支)\\s*(?:使用|为|是|[:：=])?\\s*(${TOKEN_PATTERN})`, "i"),
  );
  const genericSharedBranchMatch = Object.keys(componentBranches).length === 0
    ? text.match(new RegExp(`(?:分支(?:名)?|branch)\\s*(?:使用|为|是|[:：=])\\s*(${TOKEN_PATTERN})`, "i"))
    : undefined;
  const sharedBranchMatch = explicitSharedBranchMatch ?? genericSharedBranchMatch;
  const baseMatch = text.match(
    new RegExp(`(?:基于|从|base(?:Branch)?\\s*[=:]?)\\s*(${TOKEN_PATTERN})(?:\\s*分支)?`, "i"),
  );
  const sharedBranch = sharedBranchMatch?.[1];

  return {
    feature: extractFeature(text, sharedBranch ?? Object.values(componentBranches)[0]),
    components: unique(components),
    sharedBranch,
    componentBranches,
    baseBranch: baseMatch?.[1],
    dryRun: /(?:--dry-run|--preview|仅预览|只预览|dry\s*run)/i.test(text),
  };
}

export function parseTaskIntent(input: string, hasCurrentWorkspace: boolean): TaskIntent {
  let text = input.trim();
  const onlyMatch = text.match(/--only(?:=|\s+)\s*([^\s]+)/i);
  const only = onlyMatch?.[1]
    ? unique(onlyMatch[1].split(/[,，+]/).map(normalizeComponentName).filter(Boolean))
    : [];
  text = text.replace(/--only(?:=|\s+)\s*[^\s]+/i, " ");

  const backendFirst = /--backend-first\b/i.test(text);
  text = text.replace(/--backend-first\b/gi, " ").replace(/\s+/g, " ").trim();

  if (hasCurrentWorkspace) return { task: text, only, backendFirst };

  const match = text.match(/^("[^"]+"|'[^']+'|\S+)\s+([\s\S]+)$/);
  if (!match) return { task: "", workspace: text || undefined, only, backendFirst };
  return {
    workspace: match[1].replace(/^['"]|['"]$/g, ""),
    task: match[2].trim(),
    only,
    backendFirst,
  };
}

export function isPathWithin(candidate: string, root: string): boolean {
  const resolvedCandidate = resolve(candidate);
  const resolvedRoot = resolve(root);
  const rel = relative(resolvedRoot, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function isWritePathWithin(candidate: string, root: string): boolean {
  const canonicalRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  let existingAncestor = resolve(candidate);
  const suffix: string[] = [];
  while (!existsSync(existingAncestor)) {
    const parent = dirname(existingAncestor);
    if (parent === existingAncestor) break;
    suffix.unshift(existingAncestor.slice(parent.length).replace(/^[\\/]+/, ""));
    existingAncestor = parent;
  }
  const canonicalAncestor = existsSync(existingAncestor) ? realpathSync(existingAncestor) : existingAncestor;
  return isPathWithin(resolve(canonicalAncestor, ...suffix), canonicalRoot);
}

export function resolveToolPath(pathValue: string, cwd: string): string {
  const stripped = pathValue.startsWith("@") ? pathValue.slice(1) : pathValue;
  return resolve(cwd, stripped);
}

export function shellMentionsParentEscape(command: string): boolean {
  return /(?:^|[\s"'])\.\.(?:[\\/]|$)/.test(command);
}

export function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
