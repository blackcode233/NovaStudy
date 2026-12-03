import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface GithubRepoSummary {
  fullName: string;
  name: string;
  owner: string;
  description: string;
  stars: number;
  language: string | null;
  url: string;
  defaultBranch: string;
  topics: string[];
  updatedAt: string;
}

export interface GithubRepoFileItem {
  path: string;
  size: number;
  extension: string;
  rawUrl: string;
}

export interface GithubRepoInspectResult {
  repo: GithubRepoSummary;
  readmeExcerpt: string;
  readmeTruncated: boolean;
  readmePath?: string;
  studyFiles: GithubRepoFileItem[];
  totalStudyFiles: number;
}

export interface GithubDownloadItem {
  repoPath: string;
  fileName: string;
  tempPath: string;
  sourceUrl: string;
  size: number;
}

const GITHUB_API_HEADERS = {
  Accept: 'application/vnd.github+json',
  'User-Agent': 'LogiNote-Custom-Agent/1.0',
  'X-GitHub-Api-Version': '2022-11-28',
};

const STUDY_EXTENSIONS = new Set(['.md', '.pdf', '.txt', '.docx', '.pptx', '.markdown']);
const MAX_IMPORT_FILES = 10;
const MAX_IMPORT_FILE_BYTES = 50 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20000;

function normalizeRepoSlug(input: string): string {
  const trimmed = String(input || '').trim();
  const urlMatch = trimmed.match(/^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i);
  const slug = urlMatch ? urlMatch[1] : trimmed.replace(/^\/+|\/+$/g, '');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) {
    throw new Error(`无效的 GitHub 仓库标识：${trimmed}（应为 owner/repo 或 GitHub 仓库链接）`);
  }
  return slug;
}

function encodeGitPath(filePath: string): string {
  return filePath
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

async function fetchWithTimeout(url: string, init?: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`请求 GitHub 超时（${Math.round(timeoutMs / 1000)}s）：${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGithubJson<T>(url: string): Promise<T> {
  const res = await fetchWithTimeout(url, { headers: GITHUB_API_HEADERS });
  if (res.status === 403 || res.status === 429) {
    throw new Error('GitHub API 触发频率限制，请稍后重试或减少单次请求数量。');
  }
  if (res.status === 404) {
    throw new Error(`GitHub 资源不存在：${url}`);
  }
  if (!res.ok) {
    throw new Error(`GitHub API 请求失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as T;
}

function mapRepo(raw: Record<string, unknown>): GithubRepoSummary {
  const fullName = String(raw.full_name || '');
  const [owner = '', name = ''] = fullName.split('/');
  return {
    fullName,
    name: String(raw.name || name),
    owner: String((raw.owner as Record<string, unknown> | undefined)?.login || owner),
    description: String(raw.description || ''),
    stars: Number(raw.stargazers_count || 0),
    language: raw.language ? String(raw.language) : null,
    url: String(raw.html_url || `https://github.com/${fullName}`),
    defaultBranch: String(raw.default_branch || 'main'),
    topics: Array.isArray(raw.topics) ? raw.topics.map(String).slice(0, 12) : [],
    updatedAt: String(raw.updated_at || ''),
  };
}

export async function searchGithubLearningResources(input: {
  query: string;
  language?: string;
  limit?: number;
}): Promise<{ query: string; totalCount: number; repositories: GithubRepoSummary[] }> {
  const query = String(input?.query || '').trim();
  if (!query) throw new Error('搜索关键词不能为空');
  const limit = Math.max(1, Math.min(15, Math.floor(Number(input?.limit || 8))));
  const lang = typeof input?.language === 'string' && input.language.trim() ? ` language:${input.language.trim()}` : '';
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(`${query}${lang}`)}&sort=stars&order=desc&per_page=${limit}`;
  const data = await fetchGithubJson<{ total_count?: number; items?: Record<string, unknown>[] }>(url);
  return {
    query,
    totalCount: Number(data.total_count || 0),
    repositories: (data.items || []).map(mapRepo),
  };
}

export async function inspectGithubRepository(input: {
  repo: string;
  maxFiles?: number;
}): Promise<GithubRepoInspectResult> {
  const slug = normalizeRepoSlug(input?.repo || '');
  const maxFiles = Math.max(5, Math.min(80, Math.floor(Number(input?.maxFiles || 50))));
  const repoRaw = await fetchGithubJson<Record<string, unknown>>(`https://api.github.com/repos/${slug}`);
  const repo = mapRepo(repoRaw);

  let readmeExcerpt = '';
  let readmeTruncated = false;
  let readmePath: string | undefined;
  try {
    const readmeMeta = await fetchGithubJson<{ path?: string; content?: string; encoding?: string }>(
      `https://api.github.com/repos/${slug}/readme`,
    );
    readmePath = readmeMeta.path || 'README.md';
    if (readmeMeta.content && readmeMeta.encoding === 'base64') {
      const fullText = Buffer.from(readmeMeta.content.replace(/\n/g, ''), 'base64').toString('utf8');
      if (fullText.length > 12000) {
        readmeExcerpt = fullText.slice(0, 12000);
        readmeTruncated = true;
      } else {
        readmeExcerpt = fullText;
      }
    }
  } catch {
    // README is optional
  }

  let studyFiles: GithubRepoFileItem[] = [];
  let totalStudyFiles = 0;
  try {
    const treeData = await fetchGithubJson<{ tree?: Array<{ path?: string; type?: string; size?: number }> }>(
      `https://api.github.com/repos/${slug}/git/trees/${encodeURIComponent(repo.defaultBranch)}?recursive=1`,
    );
    const allStudy = (treeData.tree || [])
      .filter((entry) => entry.type === 'blob' && typeof entry.path === 'string')
      .map((entry) => {
        const filePath = entry.path as string;
        const ext = path.extname(filePath).toLowerCase();
        return {
          path: filePath,
          size: Number(entry.size || 0),
          extension: ext,
          rawUrl: `https://raw.githubusercontent.com/${slug}/${encodeURIComponent(repo.defaultBranch)}/${encodeGitPath(filePath)}`,
        };
      })
      .filter((item) => STUDY_EXTENSIONS.has(item.extension))
      .filter((item) => !/(^|\/)(node_modules|\.github|LICENSE|CONTRIBUTING|CODE_OF_CONDUCT|CHANGELOG)/i.test(item.path));

    // Prioritize README, PDFs, and top-level markdown files
    allStudy.sort((a, b) => {
      const score = (item: GithubRepoFileItem) => {
        if (/^readme\.md$/i.test(item.path)) return 0;
        if (item.extension === '.pdf') return 1;
        return 2 + item.path.split('/').length;
      };
      return score(a) - score(b) || a.path.localeCompare(b.path);
    });

    totalStudyFiles = allStudy.length;
    studyFiles = allStudy.slice(0, maxFiles);
  } catch {
    // Tree lookup failed (e.g. empty repo)
  }

  return {
    repo,
    readmeExcerpt,
    readmeTruncated,
    readmePath,
    studyFiles,
    totalStudyFiles,
  };
}

function safeImportFileName(repoName: string, repoPath: string): string {
  const ext = path.extname(repoPath).toLowerCase() || '.md';
  const normalizedExt = ext === '.markdown' ? '.md' : ext;
  const baseNoExt = repoPath
    .slice(0, repoPath.length - ext.length)
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(-90);
  const prefix = repoName.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
  return `${prefix}__${baseNoExt || 'README'}${normalizedExt}`;
}

export async function downloadGithubFilesToTemp(input: {
  repo: string;
  branch?: string;
  filePaths?: string[];
  includeReadme?: boolean;
}): Promise<{
  tempDir: string;
  repo: GithubRepoSummary;
  files: GithubDownloadItem[];
  errors: string[];
}> {
  const slug = normalizeRepoSlug(input?.repo || '');
  const repoRaw = await fetchGithubJson<Record<string, unknown>>(`https://api.github.com/repos/${slug}`);
  const repo = mapRepo(repoRaw);
  const branch = (input?.branch && String(input.branch).trim()) || repo.defaultBranch || 'main';

  const requested: string[] = [];
  const rawPaths = Array.isArray(input?.filePaths)
    ? input.filePaths.map((p) => String(p || '').trim().replace(/^\/+/, '')).filter(Boolean)
    : [];
  for (const p of rawPaths) {
    if (!requested.includes(p)) requested.push(p);
  }
  if (input?.includeReadme !== false && requested.length === 0) {
    requested.push('README.md');
  } else if (input?.includeReadme === true && !requested.some((p) => /^readme\.md$/i.test(p))) {
    requested.unshift('README.md');
  }

  const limited = requested.slice(0, MAX_IMPORT_FILES);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loginote-github-'));
  const files: GithubDownloadItem[] = [];
  const errors: string[] = [];

  for (const repoPath of limited) {
    const ext = path.extname(repoPath).toLowerCase();
    if (!STUDY_EXTENSIONS.has(ext)) {
      errors.push(`跳过不支持的文件格式：${repoPath}`);
      continue;
    }
    const rawUrl = `https://raw.githubusercontent.com/${slug}/${encodeURIComponent(branch)}/${encodeGitPath(repoPath)}`;
    const blobUrl = `https://github.com/${slug}/blob/${encodeURIComponent(branch)}/${encodeGitPath(repoPath)}`;
    try {
      const res = await fetchWithTimeout(rawUrl, { headers: { 'User-Agent': GITHUB_API_HEADERS['User-Agent'] } }, 30000);
      if (!res.ok) {
        errors.push(`下载失败（HTTP ${res.status}）：${repoPath}`);
        continue;
      }
      const contentLen = Number(res.headers.get('content-length') || 0);
      if (contentLen > MAX_IMPORT_FILE_BYTES) {
        errors.push(`文件超过 50 MB 已跳过：${repoPath}`);
        continue;
      }
      const arrBuf = await res.arrayBuffer();
      if (arrBuf.byteLength > MAX_IMPORT_FILE_BYTES) {
        errors.push(`文件超过 50 MB 已跳过：${repoPath}`);
        continue;
      }
      const fileName = safeImportFileName(repo.name, repoPath);
      const tempPath = path.join(tempDir, fileName);
      await fs.writeFile(tempPath, Buffer.from(arrBuf));
      files.push({
        repoPath,
        fileName,
        tempPath,
        sourceUrl: blobUrl,
        size: arrBuf.byteLength,
      });
    } catch (err) {
      errors.push(`下载失败：${repoPath}（${err instanceof Error ? err.message : String(err)}）`);
    }
  }

  return { tempDir, repo, files, errors };
}
