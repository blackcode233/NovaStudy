import { registerTool } from '../toolRegistry';
import { resolveNoteByTitleOrAlias } from '../../noteResolver';
import { documentBindingApproval } from '../documentBindings';
import type { AgentRuntimeContext } from '../types';

export const GITHUB_RESOURCE_TOOLS = [
  'search_github_learning_resources',
  'inspect_github_repository',
  'import_github_resources_to_library',
] as const;

function getGithubApi() {
  const api = typeof window !== 'undefined' ? window.electronAPI?.githubResources : undefined;
  if (!api) {
    throw new Error('GitHub 开源资源功能仅在定制版桌面端可用，请重启应用后重试。');
  }
  return api;
}

function resolveBindProjectId(ctx: AgentRuntimeContext, bindProjectId?: string, bindProjectTitle?: string): string | undefined {
  const notes = ctx.getNotes();
  if (bindProjectId) {
    const found = notes.find((n) => n.id === bindProjectId && n.noteType === 'project');
    if (found) return found.id;
  }
  if (bindProjectTitle) {
    const resolved = resolveNoteByTitleOrAlias(notes, bindProjectTitle);
    if (resolved?.noteType === 'project') return resolved.id;
  }
  return undefined;
}

export function registerGithubResourceTools(): void {
  registerTool({
    name: 'search_github_learning_resources',
    description: '在 GitHub 上按关键词搜索高质量开源学习资料、教材、笔记、课程仓库（按 Star 排序）。只读，不下载文件。可用于“帮我在 GitHub 找高数/信号与系统/信号处理资源”等场景。',
    parameters: {
      type: 'object',
      required: ['query'],
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '搜索关键词，支持中英文，例如 "signals and systems notes" 或 "信号与系统 笔记"' },
        language: { type: 'string', description: '可选编程语言过滤，如 Python、MATLAB' },
        limit: { type: 'integer', minimum: 1, maximum: 15, description: '返回数量，默认 8' },
      },
    },
    location: 'renderer',
    permission: 'readonly',
    execute: async (args) => {
      const api = getGithubApi();
      return api.search({
        query: String(args.query || '').trim(),
        language: typeof args.language === 'string' ? args.language.trim() : undefined,
        limit: args.limit !== undefined ? Number(args.limit) : 8,
      });
    },
  });

  registerTool({
    name: 'inspect_github_repository',
    description: '查看指定 GitHub 仓库的 README 大纲内容和可导入的学习文件清单（Markdown/PDF/TXT/DOCX/PPTX）。只读，不下载。常用于提取开源资料章节结构，或在导入资料库前挑选要下载的文件。',
    parameters: {
      type: 'object',
      required: ['repo'],
      additionalProperties: false,
      properties: {
        repo: { type: 'string', description: 'GitHub 仓库标识（owner/repo）或完整 GitHub URL' },
        maxFiles: { type: 'integer', minimum: 5, maximum: 80, description: '最多列出多少个学习文件，默认 50' },
      },
    },
    location: 'renderer',
    permission: 'readonly',
    execute: async (args) => {
      const api = getGithubApi();
      return api.inspect({
        repo: String(args.repo || '').trim(),
        maxFiles: args.maxFiles !== undefined ? Number(args.maxFiles) : 50,
      });
    },
  });

  registerTool({
    name: 'import_github_resources_to_library',
    description: '一键将指定 GitHub 仓库的 README 及选中的 Markdown/PDF/TXT 等学习文件下载并导入 LogiNote 本地资料库，自动触发后台解析与向量化索引；可同时设置资料分类并自动绑定到指定学习项目。导入后返回的 documentIds 可继续用于生成或关联学习计划与章节。',
    parameters: {
      type: 'object',
      required: ['repo'],
      additionalProperties: false,
      properties: {
        repo: { type: 'string', description: 'GitHub 仓库标识（owner/repo）或完整 GitHub URL' },
        branch: { type: 'string', description: '可选分支名，省略时自动使用默认分支' },
        filePaths: {
          type: 'array',
          maxItems: 10,
          items: { type: 'string' },
          description: '仓库内要导入的文件路径列表（来自 inspect_github_repository 的 studyFiles），最多 10 个；省略时默认导入 README.md',
        },
        includeReadme: { type: 'boolean', description: '是否同时导入 README.md，默认 filePaths 为空时为 true' },
        category: { type: 'string', description: '可选资料库分类名称，例如“信号与系统”“数字信号处理”“高数”' },
        bindProjectId: { type: 'string', description: '可选：导入后自动绑定到的已有项目稳定 ID' },
        bindProjectTitle: { type: 'string', description: '可选：导入后自动绑定到的已有项目标题' },
      },
    },
    location: 'renderer',
    permission: 'write',
    requiresConfirmation: true,
    confirmation: (args) => {
      const repo = String(args.repo || '').trim();
      const files = Array.isArray(args.filePaths) ? args.filePaths.map(String) : [];
      const fileSummary = files.length > 0 ? files.join('、') : 'README.md';
      const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined;
      const bindTitle = typeof args.bindProjectTitle === 'string' && args.bindProjectTitle.trim() ? args.bindProjectTitle.trim() : undefined;
      return {
        title: `确认从 GitHub 导入资料到本地资料库`,
        description: `仓库 ${repo} → 下载并导入 ${files.length || 1} 个文件到本地资料库并建立索引。`,
        impacts: [
          `来源仓库：${repo}`,
          `待导入文件：${fileSummary}`,
          ...(category ? [`资料分类：${category}`] : []),
          ...(bindTitle ? [`导入后自动绑定到项目：${bindTitle}`] : []),
          '文件会保存到本地资料库并在后台自动解析与索引，后续可直接用于生成学习计划、章节与答疑。',
        ],
      };
    },
    execute: async (args, ctx) => {
      const api = getGithubApi();
      const filePaths = Array.isArray(args.filePaths) ? args.filePaths.map(String) : undefined;
      const res = await api.importToLibrary({
        repo: String(args.repo || '').trim(),
        branch: typeof args.branch === 'string' ? args.branch.trim() : undefined,
        filePaths,
        includeReadme: typeof args.includeReadme === 'boolean' ? args.includeReadme : undefined,
        category: typeof args.category === 'string' ? args.category.trim() : undefined,
      });

      const importedIds = (res.documents || []).map((doc) => doc.id);
      let boundProjectId: string | undefined;
      let bindingError: string | undefined;
      if (importedIds.length > 0 && ctx.documentBindings) {
        const targetProjectId = resolveBindProjectId(
          ctx,
          typeof args.bindProjectId === 'string' ? args.bindProjectId.trim() : undefined,
          typeof args.bindProjectTitle === 'string' ? args.bindProjectTitle.trim() : undefined,
        );
        if (targetProjectId) {
          try {
            const catalog = await ctx.documentBindings.read();
            const command = { action: 'bind' as const, documentIds: importedIds, projectNoteIds: [targetProjectId] };
            await ctx.documentBindings.apply(command, documentBindingApproval(catalog, command));
            boundProjectId = targetProjectId;
          } catch (err) {
            bindingError = err instanceof Error ? err.message : String(err);
          }
        }
      }

      return {
        saved: res.ok,
        repo: res.repo,
        importedCount: importedIds.length,
        documentIds: importedIds,
        documents: res.documents,
        boundProjectId,
        ...(bindingError ? { bindingError } : {}),
        ...(res.errors?.length ? { errors: res.errors } : {}),
      };
    },
  });
}
