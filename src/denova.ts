import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { redactTomlText } from "./toml.js";

const execFileAsync = promisify(execFile);

export interface Book {
  id?: string;
  name: string;
  path: string;
  author?: string;
  type?: string;
  storeDir?: string;
  location?: { kind?: string; path?: string };
  created_at?: string;
  updated_at?: string;
  last_opened_at?: string;
  archived_at?: string;
}

export type ManuscriptStructure = "chapters" | "volumes" | "sections";

export interface ManuscriptNode {
  index: number;
  path: string;
  title: string;
  directory: boolean;
  children?: ManuscriptNode[];
}

export interface ChapterRef {
  order: number;
  index?: number;
  title: string;
  filename: string;
  relPath: string;
  bytes: number;
  kind?: "chapter" | "section";
  level?: "volume" | "chapter" | "section";
  volume?: string;
  volumePath?: string;
  chapter?: string;
  chapterPath?: string;
  sectionOrder?: number;
  chapterOrder?: number;
  ancestors?: ManuscriptNode[];
}

export interface LoreItem {
  id: string;
  enabled?: boolean;
  type?: string;
  name?: string;
  importance?: string;
  tags?: string[];
  brief_description?: string;
  keywords?: string[];
  load_mode?: string;
  content?: string;
  index_memberships?: Array<{ group_id: string; detail: string; [key: string]: unknown }>;
  materials?: {
    entries: Array<{ asset_id: string; name?: string; description?: string; [key: string]: unknown }>;
    cover_asset_id?: string;
    [key: string]: unknown;
  };
  image?: unknown;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface LoreAsset {
  id: string;
  path?: string;
  url?: string;
  original_name?: string;
  mime_type?: string;
  size_bytes?: number;
  created_at?: string;
  source?: { kind?: string; meta_path?: string; url?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface LoreDocument {
  version: number;
  categories?: Array<Record<string, unknown>>;
  items: LoreItem[];
  assets?: LoreAsset[];
  index_guide?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface Entry {
  path: string; // relative to project
  type: "file" | "dir";
}

export function humanizeBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const kb = n / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/** Resolve the Denova home data directory (folder containing books.json). */
export function resolveHomeDir(): string {
  const env = process.env.DENOVA_DIR;
  if (env && env.trim()) return path.resolve(env.trim());

  // Optional config file in the current working directory.
  const cfgPath = path.resolve(process.cwd(), ".denova-mcp.json");
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
      if (cfg.denovaDir) return path.resolve(cfg.denovaDir);
    } catch {
      /* ignore malformed config */
    }
  }
  throw new Error(
    "无法定位 Denova 数据目录。请设置环境变量 DENOVA_DIR（例如 DENOVA_DIR=/path/to/denova/.denova），或在当前目录创建 .denova-mcp.json 并写入 { \"denovaDir\": \"...\" }。"
  );
}

function readJson<T>(file: string): T {
  const raw = fs.readFileSync(file, "utf-8");
  return JSON.parse(raw) as T;
}

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx");
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), "utf-8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function resolveProjectFilePath(projectDir: string, relPath: string): string {
  const base = path.resolve(projectDir);
  const full = path.resolve(base, relPath);
  const relative = path.relative(base, full);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`拒绝访问作品目录之外的文件：${relPath}`);
  }
  const realBase = fs.realpathSync(base);
  let current = realBase;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new Error(`拒绝访问符号链接路径：${relPath}`);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") break;
      throw e;
    }
  }
  return full;
}

function resolveRegisteredProjectPath(homeDir: string, location?: { kind?: string; path?: string }, fallbackName?: string): string {
  if (location?.path) {
    if (location.kind === "managed") return path.resolve(homeDir, location.path);
    if (/^[A-Za-z]:[\\/]/.test(location.path) || /^\\\\/.test(location.path)) return path.normalize(location.path);
    if (location.path.startsWith("/")) return path.posix.normalize(location.path);
    return location.path;
  }
  return path.join(homeDir, "projects", fallbackName ?? "");
}

/** List books/projects registered in projects.json, falling back to books.json. */
export function listBooks(homeDir: string): Book[] {
  // Denova >= 0.4: projects.json (v5, with store_dir / location). Fall back to
  // the legacy books.json so both versions keep working.
  const projectsPath = path.join(homeDir, "projects.json");
  if (fs.existsSync(projectsPath)) {
    const doc = readJson<{
      projects?: Array<{
        id?: string;
        name?: string;
        type?: string;
        store_dir?: string;
        location?: { kind?: string; path?: string };
        created_at?: string;
        updated_at?: string;
        last_opened_at?: string;
        archived_at?: string;
      }>;
    }>(projectsPath);
    return (doc.projects ?? [])
      .filter((p) => p.type !== "agents")
      .map((p) => {
        const name = p.name ?? p.store_dir ?? p.id ?? "未命名作品";
        const projectPath = resolveRegisteredProjectPath(homeDir, p.location, name);
        return {
          id: p.id,
          name,
          path: projectPath,
          type: p.type,
          storeDir: p.store_dir,
          location: p.location,
          created_at: p.created_at,
          updated_at: p.updated_at,
          last_opened_at: p.last_opened_at,
          archived_at: p.archived_at,
        };
      });
  }
  const booksPath = path.join(homeDir, "books.json");
  if (!fs.existsSync(booksPath)) return [];
  const doc = readJson<{ books?: Book[]; current?: string }>(booksPath);
  return (doc.books ?? []).map((b) => ({
    ...b,
    path: b.path ? path.resolve(b.path) : path.join(homeDir, "projects", b.name),
  }));
}

function currentBookId(homeDir: string): string | undefined {
  const projectsPath = path.join(homeDir, "projects.json");
  if (!fs.existsSync(projectsPath)) return undefined;
  const doc = readJson<{ current_book_id?: string }>(projectsPath);
  return doc.current_book_id || undefined;
}

export function currentBook(homeDir: string): string | undefined {
  const projectsPath = path.join(homeDir, "projects.json");
  if (fs.existsSync(projectsPath)) {
    const currentId = currentBookId(homeDir);
    const doc = readJson<{ projects?: Array<{ id?: string; name?: string }> }>(projectsPath);
    const cur = (doc.projects ?? []).find((p) => p.id === currentId);
    return cur?.name;
  }
  const booksPath = path.join(homeDir, "books.json");
  if (!fs.existsSync(booksPath)) return undefined;
  const doc = readJson<{ current?: string }>(booksPath);
  return doc.current;
}

/** Resolve a project record by name/id/store dir/path. Falls back to `current`, then the first book. */
export function resolveProject(homeDir: string, name?: string): Book {
  const books = listBooks(homeDir);
  if (name) {
    const candidates = [path.resolve(name), path.resolve(homeDir, name)];
    const hit = books.find((b) => b.name === name || b.id === name || b.storeDir === name
      || candidates.includes(path.resolve(b.path)));
    if (hit) return hit;
    const byDir = path.join(homeDir, "projects", name);
    if (fs.existsSync(byDir)) return { name: path.basename(byDir), path: byDir };
    throw new Error(`找不到项目「${name}」。可用: ${listBooks(homeDir).map((b) => b.name).join("、") || "（无）"}`);
  }
  const currentId = currentBookId(homeDir);
  const activeBooks = books.filter((book) => !book.archived_at);
  if (currentId) {
    const hit = activeBooks.find((b) => b.id === currentId);
    if (hit) return hit;
  }
  const cur = currentBook(homeDir);
  if (cur) {
    const hit = activeBooks.find((b) => b.name === cur);
    if (hit) return hit;
  }
  if (activeBooks.length > 0) return activeBooks[0];
  if (books.length > 0) throw new Error("Denova 中的项目均已归档；请显式指定要访问的项目。");
  throw new Error("Denova 中没有任何项目(book)。请先在 Denova 中创建作品，或指定 project 参数。");
}

/** Resolve a project directory by name. Falls back to `current` book. */
export function resolveProjectDir(homeDir: string, name?: string): string {
  return resolveProject(homeDir, name).path;
}

export function listProjectFiles(projectDir: string, maxDepth = 6): Entry[] {
  const entries: Entry[] = [];
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > maxDepth) return;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    names.sort((a, b) => a.localeCompare(b, "zh"));
    for (const n of names) {
      if (n === ".git" || n === "node_modules") continue;
      const full = path.join(dir, n);
      const relPath = rel ? `${rel}/${n}` : n;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      const isDir = stat.isDirectory();
      if (isDir) {
        entries.push({ path: relPath, type: "dir" });
        walk(full, relPath, depth + 1);
      } else {
        entries.push({ path: relPath, type: "file" });
      }
    }
  };
  walk(projectDir, "", 0);
  return entries;
}

function readProjectFile(projectDir: string, relPath: string): string | null {
  const full = path.join(projectDir, relPath);
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) return null;
  return fs.readFileSync(full, "utf-8");
}

/** Guess the default outline file for a project. */
function outlineCandidates(projectDir: string): string[] {
  const c = [
    "setting/outline.md",
    "設定/outline.md",
    "大纲.md",
    "大纲 2.md",
    "設定.md",
  ];
  return c;
}

export function readFileWithList(projectDir: string, relPath: string): {
  exists: boolean;
  content: string | null;
  fullPath: string;
} {
  const full = resolveProjectFilePath(projectDir, relPath);
  const exists = fs.existsSync(full) && !fs.statSync(full).isDirectory();
  const content = exists ? fs.readFileSync(full, "utf-8") : null;
  return { exists, content, fullPath: full };
}

/* ------------------------------- chapters ------------------------------- */

const NUMBERED_COMPONENT_RE = /^(v|ch|s)(\d+)-(.+)$/i;
const CHAPTER_FILE_RE = /^ch(\d+)-(.+)\.(md|txt)$/i;
const SECTION_FILE_RE = /^s(\d+)-(.+)\.(md|txt)$/i;

function componentTitle(name: string): string {
  const withoutExt = name.replace(/\.(md|txt)$/i, "");
  const match = withoutExt.match(NUMBERED_COMPONENT_RE);
  return match?.[3] ?? withoutExt;
}

function chineseOrdinal(value: string): number | undefined {
  if (!/^[零〇一二三四五六七八九十百千万]+$/.test(value)) return undefined;
  const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  let total = 0;
  let current = 0;
  for (const rune of value) {
    if (rune in digits) current = digits[rune];
    else if (rune in units) total += (current || 1) * units[rune], current = 0;
  }
  return total + current;
}

function componentOrdinal(name: string): number | undefined {
  const prefixed = name.match(NUMBERED_COMPONENT_RE);
  if (prefixed) return parseInt(prefixed[2], 10);
  const english = name.match(/^(?:chapter|section|volume)\s*(\d+)\b/i);
  if (english) return parseInt(english[1], 10);
  const chinese = name.match(/第([零〇一二三四五六七八九十百千万]+)/);
  return chinese ? chineseOrdinal(chinese[1]) : undefined;
}

function componentIndex(name: string): number {
  return componentOrdinal(name) ?? 0;
}

function compareComponentNames(a: string, b: string): number {
  const ordinalA = componentOrdinal(a);
  const ordinalB = componentOrdinal(b);
  if (ordinalA !== undefined && ordinalB !== undefined) {
    const byNumber = ordinalA - ordinalB;
    if (byNumber !== 0) return byNumber;
  } else if (ordinalA !== undefined) {
    return -1;
  } else if (ordinalB !== undefined) {
    return 1;
  }
  return a.localeCompare(b, "zh");
}

function inferManuscriptStructure(projectDir: string): ManuscriptStructure {
  const chaptersRoot = path.join(projectDir, "chapters");
  let hasVolumes = false;
  let hasSections = false;
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || hasSections) return;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const full = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (depth === 0) hasVolumes = true;
        if (depth >= 1) hasSections = true;
        walk(full, depth + 1);
      }
    }
  };
  walk(chaptersRoot, 0);
  return hasSections ? "sections" : hasVolumes ? "volumes" : "chapters";
}

export function readManuscriptStructure(projectDir: string): ManuscriptStructure {
  const file = path.join(projectDir, "chapters", ".structure.json");
  if (fs.existsSync(file)) {
    const doc = readJson<{ structure?: string }>(file);
    if (doc.structure === "chapters" || doc.structure === "volumes" || doc.structure === "sections") {
      return doc.structure;
    }
    throw new Error(`无效的 Denova 章节结构：${String(doc.structure)}（可选 chapters/volumes/sections）。`);
  }
  return inferManuscriptStructure(projectDir);
}

function buildManuscriptNodes(projectDir: string): ManuscriptNode[] {
  const chaptersRoot = path.join(projectDir, "chapters");
  const walk = (dir: string, rel: string): ManuscriptNode[] => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    names.sort(compareComponentNames);
    const out: ManuscriptNode[] = [];
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const full = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${name}` : name;
      const relPath = path.posix.join("chapters", childRel);
      if (stat.isDirectory()) {
        const children = walk(full, childRel);
        out.push({ index: componentIndex(name), path: relPath, title: componentTitle(name), directory: true, children });
      } else if (/\.(md|txt)$/i.test(name)) {
        out.push({ index: componentIndex(name), path: relPath, title: componentTitle(name), directory: false });
      }
    }
    return out;
  };
  return walk(chaptersRoot, "");
}

export function listManuscript(projectDir: string): {
  structure: ManuscriptStructure;
  manuscript: ManuscriptNode[];
  prose_file_count: number;
  chapter_count: number;
} {
  const structure = readManuscriptStructure(projectDir);
  const manuscript = buildManuscriptNodes(projectDir);
  let proseFileCount = 0;
  let chapterCount = 0;
  const walk = (nodes: ManuscriptNode[], depth: number) => {
    for (const node of nodes) {
      if (node.directory) {
        if (structure === "sections" && depth === 2) chapterCount++;
        walk(node.children ?? [], depth + 1);
      } else {
        proseFileCount++;
        if (structure !== "sections") chapterCount++;
      }
    }
  };
  walk(manuscript, 1);
  return { structure, manuscript, prose_file_count: proseFileCount, chapter_count: chapterCount };
}

export function listChapters(projectDir: string): ChapterRef[] {
  const doc = listManuscript(projectDir);
  const out: ChapterRef[] = [];
  const walk = (nodes: ManuscriptNode[], ancestors: ManuscriptNode[], depth: number) => {
    for (const node of nodes) {
      if (node.directory) {
        walk(node.children ?? [], [...ancestors, { index: node.index, path: node.path, title: node.title, directory: true }], depth + 1);
        continue;
      }
      const filename = path.posix.basename(node.path);
      const sectionMatch = filename.match(SECTION_FILE_RE);
      const chapterMatch = filename.match(CHAPTER_FILE_RE);
      const volumeAncestor = depth > 1 ? ancestors[0] : undefined;
      const chapterAncestor = doc.structure === "sections" && depth > 2 ? ancestors[1] : undefined;
      out.push({
        order: out.length + 1,
        index: node.index,
        title: node.title,
        filename,
        relPath: node.path,
        bytes: fs.statSync(resolveProjectFilePath(projectDir, node.path)).size,
        kind: doc.structure === "sections" ? "section" : "chapter",
        level: doc.structure === "sections" ? "section" : "chapter",
        volume: volumeAncestor?.title,
        volumePath: volumeAncestor?.path,
        chapter: chapterAncestor?.title,
        chapterPath: chapterAncestor?.path,
        sectionOrder: sectionMatch ? parseInt(sectionMatch[1], 10) : undefined,
        chapterOrder: chapterMatch ? parseInt(chapterMatch[1], 10) : undefined,
        ancestors,
      });
    }
  };
  walk(doc.manuscript, [], 1);
  return out;
}

export interface ChapterWriteOptions {
  title: string;
  body: string;
  order?: number;
  volumeDir?: string | null; // null -> auto
  groupSize?: number;
}

/** Build the target relative chapter path honoring Denova layout. */
export function buildChapterRelPath(projectDir: string, opts: ChapterWriteOptions): string {
  const structure = readManuscriptStructure(projectDir);
  if (structure === "sections") {
    throw new Error("当前作品使用 sections 结构。请用 path 显式指定最深层 section 文件（例如 chapters/v00001-卷/ch00001-章/s00001-节.md）；MCP 不会把整章正文误写成单个 section。");
  }
  if (opts.order !== undefined && (!Number.isSafeInteger(opts.order) || opts.order < 1)) {
    throw new Error("章节 order 必须是正整数。");
  }
  const existing = listChapters(projectDir);
  let order = opts.order;
  let volumeDir = opts.volumeDir ?? undefined;
  if (structure === "volumes") {
    if (volumeDir && (!/^v\d+-.+$/i.test(volumeDir) || path.basename(volumeDir) !== volumeDir || /[\\/]/.test(volumeDir))) {
      throw new Error(`无效的卷目录名：${volumeDir}（应为 v00001-卷名 这样的单层目录）`);
    }
    if (!volumeDir) {
      const last = [...existing].reverse().find((chapter) => chapter.volumePath);
      volumeDir = last?.volumePath ? path.posix.basename(last.volumePath) : "v00001-第1卷";
    }
    const inVolume = existing.filter((chapter) => chapter.volumePath && path.posix.basename(chapter.volumePath) === volumeDir);
    order ??= inVolume.length > 0 ? Math.max(...inVolume.map((chapter) => chapter.chapterOrder ?? chapter.order)) + 1 : 1;
  } else {
    if (volumeDir) throw new Error("只有 volumes 结构可以指定 volume_dir。");
    order ??= existing.length > 0 ? Math.max(...existing.map((chapter) => chapter.chapterOrder ?? chapter.order)) + 1 : 1;
  }

  const safeTitle = path.basename(
    opts.title
      .replace(/[\\\/:*?"<>|\n\r]/g, "")
      .replace(/\s+/g, " ")
      .trim() || "无题"
  );
  const filename = `ch${String(order).padStart(5, "0")}-${safeTitle}.md`;
  return structure === "volumes"
    ? path.posix.join("chapters", volumeDir!, filename)
    : path.posix.join("chapters", filename);
}

export function writeChapter(projectDir: string, relPath: string, body: string): void {
  const normalized = relPath.replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (parts[0] !== "chapters" || parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) {
    throw new Error("章节路径必须位于 chapters/ 内，且不能包含空段、隐藏段、. 或 ..。");
  }
  const structure = readManuscriptStructure(projectDir);
  if (structure === "sections") {
    if (parts.length !== 4 || !/\.(md|txt)$/i.test(parts[3])) {
      throw new Error("sections 结构只接受最深层文本文件路径：chapters/卷目录/章目录/section.md");
    }
  } else if (structure === "volumes") {
    if (parts.length !== 3 || !/\.(md|txt)$/i.test(parts[2])) {
      throw new Error("volumes 结构只接受 chapters/卷目录/章节.md 形式的文本路径。");
    }
  } else if (parts.length !== 2 || !/\.(md|txt)$/i.test(parts[1])) {
    throw new Error("chapters 结构只接受 chapters/章节.md 形式的文本路径。");
  }
  const full = resolveProjectFilePath(projectDir, normalized);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body, "utf-8");
}

export function readChapter(projectDir: string, orderOrPath: string | number): {
  relPath: string;
  content: string;
  aggregated?: boolean;
  sections?: Array<{ relPath: string; title: string; content: string }>;
} | null {
  const chapters = listChapters(projectDir);
  let ch: ChapterRef | undefined;
  if (typeof orderOrPath === "number") {
    ch = chapters.find((c) => c.order === orderOrPath);
  } else {
    const s = String(orderOrPath).trim().replace(/\\/g, "/");
    ch = chapters.find((c) => c.relPath === s);
    if (!ch) ch = chapters.find((c) => c.relPath.endsWith("/" + s) || c.filename === s || c.title === s);
    if (!ch && /^\d+$/.test(s)) ch = chapters.find((c) => c.order === parseInt(s, 10));
  }
  if (ch) {
    const full = resolveProjectFilePath(projectDir, ch.relPath);
    return { relPath: ch.relPath, content: fs.readFileSync(full, "utf-8") };
  }

  if (typeof orderOrPath === "string" && readManuscriptStructure(projectDir) === "sections") {
    const requested = String(orderOrPath).trim().replace(/\\/g, "/");
    const findChapterDir = (nodes: ManuscriptNode[], depth: number): ManuscriptNode | undefined => {
      for (const node of nodes) {
        if (depth === 2 && node.directory && (node.path === requested || (!requested.startsWith("chapters/") && node.path === `chapters/${requested}`))) {
          return node;
        }
        const nested = findChapterDir(node.children ?? [], depth + 1);
        if (nested) return nested;
      }
      return undefined;
    };
    const chapterDir = findChapterDir(listManuscript(projectDir).manuscript, 1);
    if (chapterDir) {
      const sections = chapters
        .filter((c) => c.chapterPath === chapterDir.path)
        .map((c) => ({
          relPath: c.relPath,
          title: c.title,
          content: fs.readFileSync(resolveProjectFilePath(projectDir, c.relPath), "utf-8"),
        }));
      return {
        relPath: chapterDir.path,
        content: sections.map((s) => `## ${s.title}\n\n${s.content}`).join("\n\n"),
        aggregated: true,
        sections,
      };
    }
  }
  return null;
}

/* ------------------------------ lore / 资料库 ---------------------------- */

const LORE_CATEGORIES = ["character", "location", "faction", "item", "world"];
const LORE_BUILTIN_LABELS: Record<string, string[]> = {
  character: ["Character", "角色"],
  location: ["Location", "地点"],
  faction: ["Organization", "组织"],
  item: ["Item", "物品"],
  world: ["Worldbuilding", "世界设定"],
};
const LORE_BUILTIN_DISPLAY: Record<string, string> = {
  character: "Character",
  location: "Location",
  faction: "Organization",
  item: "Item",
  world: "Worldbuilding",
};

function defaultLoreDocument(): LoreDocument {
  return {
    version: 3,
    categories: LORE_CATEGORIES.map((id) => ({ id })),
    items: [],
    assets: [],
    index_guide: {
      intro_markdown: "",
      groups: [],
      automatic_details: {},
      group_order: [],
      item_order: {},
    },
  };
}

function normalizeLoreDocument(raw: unknown): LoreDocument {
  const defaults = defaultLoreDocument();
  if (Array.isArray(raw)) {
    return { ...defaults, items: raw as LoreItem[] };
  }
  if (!raw || typeof raw !== "object") return defaults;
  const doc = raw as Partial<LoreDocument>;
  const items = Array.isArray(doc.items)
    ? doc.items.map((item) => ({
        ...item,
        id: normalizeLoreId(String(item.id ?? "")),
        name: typeof item.name === "string" ? item.name.trim() : item.name,
      }))
    : [];
  const categories = Array.isArray(doc.categories) && doc.categories.length > 0
    ? [...doc.categories]
    : [...(defaults.categories ?? [])];
  const categoryIds = new Set(categories.map((category) => String(category.id ?? "")));
  for (const item of items) {
    if (typeof item.type === "string" && item.type && !categoryIds.has(item.type)) {
      categories.push({ id: item.type, name: item.type });
      categoryIds.add(item.type);
    }
  }
  return {
    ...defaults,
    ...doc,
    version: 3,
    categories,
    items,
    assets: Array.isArray(doc.assets) ? doc.assets : defaults.assets,
    index_guide: doc.index_guide && typeof doc.index_guide === "object"
      ? doc.index_guide
      : defaults.index_guide,
  };
}

function normalizeLoreId(id: string): string {
  return id.replace(/[^\p{L}\p{N}_-]/gu, "");
}

function loreBytes(value: string): number {
  return Buffer.byteLength(value, "utf-8");
}

function validatePortableAssetPath(value: string): void {
  if (!value.startsWith("assets/") || value.includes("\\") || value !== value.normalize("NFC") || loreBytes(value) > 2048) {
    throw new Error(`无效的 lore 素材路径：${value}`);
  }
  for (const component of value.split("/")) {
    if (!component || component === "." || component === ".." || loreBytes(component) > 240 || /[<>:"\\|?*]/.test(component) || /[\u0000-\u001f]/.test(component) || /[ .]$/.test(component) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(component)) {
      throw new Error(`无效的 lore 素材路径段：${component}`);
    }
  }
}

function validateHttpsUrl(value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`无效的 HTTPS 素材 URL：${value}`);
  }
  if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password || /[\r\n\\]/.test(value) || loreBytes(value) > 8192) {
    throw new Error(`无效的 HTTPS 素材 URL：${value}`);
  }
}

function validateLoreDocument(doc: LoreDocument): void {
  const itemIds = new Set<string>();
  const itemNames = new Set<string>();
  for (const item of doc.items) {
    const id = normalizeLoreId(String(item.id ?? ""));
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!id) throw new Error("lore 条目 id 不能为空。");
    if (itemIds.has(id)) throw new Error(`lore 条目 id 重复：${id}`);
    if (!name) throw new Error(`lore 条目 ${id} 的 name 不能为空。`);
    if (name.includes("[[") || name.includes("]]")) throw new Error(`lore 条目 ${id} 的 name 不能包含 [[ 或 ]]。`);
    const nameKey = name.toLowerCase();
    if (itemNames.has(nameKey)) throw new Error(`lore 条目 name 重复：${name}`);
    itemIds.add(id);
    itemNames.add(nameKey);
  }
  const categories = doc.categories ?? [];
  if (categories.length < 1 || categories.length > 256) throw new Error("lore categories 数量必须在 1..256 之间。");
  const categoryIds = new Set<string>();
  const displayNames = new Set<string>();
  for (const category of categories) {
    const id = typeof category.id === "string" ? category.id : "";
    const name = typeof category.name === "string" ? category.name : "";
    if (!id || normalizeLoreId(id) !== id || loreBytes(id) > 64 || categoryIds.has(id)) {
      throw new Error(`无效或重复的 lore 分类 id：${id}`);
    }
    if (name !== name.trim() || loreBytes(name) > 128 || /[\r\n\t]/.test(name)) {
      throw new Error(`lore 分类 ${id} 的 name 不合法。`);
    }
    if (id === "character" && name !== "") throw new Error("character 分类的 name 必须为空。");
    if (!name && !(id in LORE_BUILTIN_LABELS)) throw new Error(`自定义 lore 分类 ${id} 必须提供 name。`);
    const displayValues = name ? [name] : LORE_BUILTIN_LABELS[id] ?? [id];
    for (const displayValue of displayValues) {
      const displayKey = displayValue.toLowerCase();
      if (displayNames.has(displayKey)) throw new Error(`lore 分类显示名称重复：${displayValue}`);
      displayNames.add(displayKey);
    }
    categoryIds.add(id);
  }
  if (!categoryIds.has("character")) throw new Error("lore categories 必须包含 character。");
  for (const item of doc.items) {
    if (!categoryIds.has(item.type ?? "")) {
      throw new Error(`lore 条目 ${item.id} 使用了不存在的分类：${item.type ?? "（空）"}`);
    }
  }

  const guide = doc.index_guide ?? {};
  const groups = Array.isArray(guide.groups) ? guide.groups as Array<Record<string, unknown>> : [];
  if (groups.length > 256) throw new Error("lore index_guide.groups 不能超过 256 个。");
  if (typeof guide.intro_markdown === "string" && loreBytes(guide.intro_markdown) > 64 * 1024) {
    throw new Error("lore index_guide.intro_markdown 超过 64 KiB。");
  }
  const groupIds = new Set<string>();
  const groupNames = new Set<string>();
  for (const group of groups) {
    const id = typeof group.id === "string" ? group.id : "";
    const name = typeof group.name === "string" ? group.name : "";
    const purpose = typeof group.purpose === "string" ? group.purpose : "";
    const defaultDetail = group.default_detail;
    if (!id || normalizeLoreId(id) !== id || loreBytes(id) > 64 || groupIds.has(id)) {
      throw new Error(`无效或重复的 lore 索引分组 id：${id}`);
    }
    const nameKey = name.trim().toLowerCase();
    if (!nameKey || name !== name.trim() || loreBytes(name) > 256 || /[\r\n\t]/.test(name) || groupNames.has(nameKey)) {
      throw new Error(`lore 索引分组 ${id} 的 name 不合法或重复。`);
    }
    if (loreBytes(purpose) > 1024) throw new Error(`lore 索引分组 ${id} 的 purpose 超过 1024 字节。`);
    if (defaultDetail !== "name" && defaultDetail !== "brief" && defaultDetail !== "full") {
      throw new Error(`lore 索引分组 ${id} 的 default_detail 必须是 name/brief/full。`);
    }
    groupIds.add(id);
    groupNames.add(nameKey);
  }
  const automaticDetails = guide.automatic_details && typeof guide.automatic_details === "object" && !Array.isArray(guide.automatic_details)
    ? guide.automatic_details as Record<string, unknown>
    : {};
  if (Object.keys(automaticDetails).length > 513) throw new Error("lore automatic_details 不能超过 513 项。");
  for (const [key, detail] of Object.entries(automaticDetails)) {
    if (key !== "resident" && !/^(auto|manual):.+$/.test(key)) throw new Error(`无效的 lore automatic_details key：${key}`);
    if (detail !== "name" && detail !== "brief" && detail !== "full") throw new Error(`无效的 lore automatic_details detail：${String(detail)}`);
  }
  for (const item of doc.items) {
    const seenGroups = new Set<string>();
    for (const membership of item.index_memberships ?? []) {
      if (!groupIds.has(membership.group_id) || seenGroups.has(membership.group_id)) {
        throw new Error(`lore 条目 ${item.id} 的索引分组无效或重复：${membership.group_id}`);
      }
      if (!["inherit", "name", "brief", "full"].includes(membership.detail)) {
        throw new Error(`lore 条目 ${item.id} 的索引 detail 无效：${membership.detail}`);
      }
      seenGroups.add(membership.group_id);
    }
  }

  const assets = doc.assets ?? [];
  const assetIds = new Set<string>();
  const assetPaths = new Set<string>();
  const assetUrls = new Set<string>();
  for (const asset of assets) {
    if (!asset.id || asset.id.startsWith("legacy:") || assetIds.has(asset.id)) {
      throw new Error(`无效或重复的 lore 素材 id：${asset.id}`);
    }
    const hasPath = Boolean(asset.path);
    const hasUrl = Boolean(asset.url);
    if (hasPath === hasUrl) throw new Error(`lore 素材 ${asset.id} 必须且只能设置 path 或 url。`);
    if (hasPath) {
      validatePortableAssetPath(asset.path!);
      const pathKey = asset.path!.toLowerCase();
      if (assetPaths.has(pathKey)) throw new Error(`lore 素材路径重复：${asset.path}`);
      assetPaths.add(pathKey);
    } else {
      validateHttpsUrl(asset.url!);
      if (assetUrls.has(asset.url!)) throw new Error(`lore 素材 URL 重复：${asset.url}`);
      assetUrls.add(asset.url!);
      if (!asset.mime_type?.startsWith("image/") || asset.source?.meta_path) {
        throw new Error(`远程 lore 素材 ${asset.id} 必须是 image 且不能设置 meta_path。`);
      }
    }
    if (!asset.mime_type?.startsWith("image/") && !asset.mime_type?.startsWith("audio/")) {
      throw new Error(`lore 素材 ${asset.id} 的 mime_type 必须是 image/ 或 audio/。`);
    }
    if (asset.size_bytes !== undefined && (!Number.isFinite(asset.size_bytes) || asset.size_bytes < 0)) {
      throw new Error(`lore 素材 ${asset.id} 的 size_bytes 不能为负数。`);
    }
    if (asset.source?.url) validateHttpsUrl(asset.source.url);
    if (asset.source?.meta_path) validatePortableAssetPath(asset.source.meta_path);
    assetIds.add(asset.id);
  }
  const assetById = new Map(assets.map((asset) => [asset.id, asset]));
  for (const item of doc.items) {
    if (item.materials === undefined) continue;
    if (!item.materials || !Array.isArray(item.materials.entries)) {
      throw new Error(`lore 条目 ${item.id} 的 materials.entries 必须是数组。`);
    }
    const linked = new Set<string>();
    for (const entry of item.materials.entries) {
      if (!assetIds.has(entry.asset_id) || linked.has(entry.asset_id)) {
        throw new Error(`lore 条目 ${item.id} 的素材引用无效或重复：${entry.asset_id}`);
      }
      linked.add(entry.asset_id);
    }
    const cover = item.materials.cover_asset_id;
    if (cover && (!linked.has(cover) || !assetById.get(cover)?.mime_type?.startsWith("image/"))) {
      throw new Error(`lore 条目 ${item.id} 的封面必须是已关联的 image 素材。`);
    }
  }
}

function loreCandidates(projectDir: string): string[] {
  return [
    path.join(projectDir, "setting", "lore", "items.json"),
    path.join(projectDir, ".denova", "lore", "items.json"),
  ];
}

function loreFile(projectDir: string): string {
  for (const candidate of loreCandidates(projectDir)) {
    const safe = resolveProjectFilePath(projectDir, path.relative(projectDir, candidate));
    if (fs.existsSync(safe)) return safe;
  }
  return resolveProjectFilePath(projectDir, path.relative(projectDir, loreCandidates(projectDir)[0]));
}

export function listLoreItems(projectDir: string): LoreItem[] {
  const file = loreFile(projectDir);
  if (!fs.existsSync(file)) return [];
  return normalizeLoreDocument(readJson<unknown>(file)).items;
}

export function readLoreItems(projectDir: string, ids?: string[]): LoreItem[] {
  const all = listLoreItems(projectDir);
  if (ids && ids.length > 0) {
    const set = new Set(ids);
    return all.filter((it) => set.has(it.id));
  }
  return all.filter((it) => it.enabled !== false);
}

export interface LoreQuery {
  ids?: string[];
  names?: string[];
  group_names?: string[];
  keywords?: string[];
  types?: string[];
  load_modes?: string[];
  match?: "any" | "all";
  detail?: "index" | "full";
  limit?: number;
  offset?: number;
}

function loreIndexItem(item: LoreItem) {
  return {
    id: item.id,
    name: item.name,
    type: item.type,
    importance: item.importance,
    enabled: item.enabled !== false,
    tags: item.tags ?? [],
    brief_description: item.brief_description,
    keywords: item.keywords ?? [],
    load_mode: item.load_mode,
    index_memberships: item.index_memberships ?? [],
  };
}

function selectLoreGroups(doc: LoreDocument, enabledItems: LoreItem[], requestedNames: string[]): { itemIds: Set<string>; groups: Array<Record<string, unknown>> } {
  const authoredGroups = Array.isArray(doc.index_guide?.groups)
    ? doc.index_guide.groups as Array<Record<string, unknown>>
    : [];
  const resolved: Array<{ name: string; purpose: unknown; body_markdown: unknown; defaultDetail?: unknown; itemIds: Set<string> }> = [];
  const assigned = new Set<string>();
  for (const group of authoredGroups) {
    const id = typeof group.id === "string" ? group.id : "";
    const itemIds = new Set(enabledItems.filter((item) => (item.index_memberships ?? []).some((membership) => membership.group_id === id)).map((item) => item.id));
    for (const itemId of itemIds) assigned.add(itemId);
    resolved.push({
      name: typeof group.name === "string" ? group.name : id,
      purpose: group.purpose,
      body_markdown: group.body_markdown,
      defaultDetail: group.default_detail,
      itemIds,
    });
  }
  const automatic = new Map<string, { baseName: string; itemIds: Set<string> }>();
  for (const item of enabledItems) {
    if (assigned.has(item.id)) continue;
    const category = (doc.categories ?? []).find((entry) => entry.id === item.type);
    const categoryName = typeof category?.name === "string" && category.name
      ? category.name
      : LORE_BUILTIN_DISPLAY[item.type ?? ""] ?? item.type ?? "";
    const mode = item.load_mode === "resident" ? "resident" : item.load_mode === "auto" ? "auto" : "manual";
    const baseName = mode === "resident"
      ? "Resident"
      : `${categoryName} · ${mode === "auto" ? "On demand" : "Manual"}`;
    const key = mode === "resident" ? "resident" : `${item.type ?? ""}:${mode}`;
    const bucket = automatic.get(key) ?? { baseName, itemIds: new Set<string>() };
    bucket.itemIds.add(item.id);
    automatic.set(key, bucket);
  }
  const usedNames = new Set(resolved.map((group) => group.name.trim().toLowerCase()));
  for (const { baseName, itemIds } of automatic.values()) {
    let name = baseName;
    let suffix = 2;
    while (usedNames.has(name.trim().toLowerCase())) name = `${baseName} (${suffix++})`;
    usedNames.add(name.trim().toLowerCase());
    resolved.push({ name, purpose: "", body_markdown: "", itemIds });
  }

  const requested = new Set(requestedNames.map((name) => name.trim().toLowerCase()));
  const selected = resolved.filter((group) => requested.has(group.name.trim().toLowerCase()));
  const missing = [...requested].filter((name) => !selected.some((group) => group.name.trim().toLowerCase() === name));
  if (missing.length > 0) throw new Error(`未知的 lore 索引分组：${missing.join("、")}`);
  const itemIds = new Set<string>();
  for (const group of selected) for (const itemId of group.itemIds) itemIds.add(itemId);
  return {
    itemIds,
    groups: selected.map((group) => ({ name: group.name, purpose: group.purpose ?? "", body_markdown: group.body_markdown ?? "", default_detail: group.defaultDetail ?? "" })),
  };
}

export function queryLoreItems(projectDir: string, query: LoreQuery = {}): unknown {
  const file = loreFile(projectDir);
  const doc = fs.existsSync(file) ? normalizeLoreDocument(readJson<unknown>(file)) : defaultLoreDocument();
  const categoryIds = new Set((doc.categories ?? []).map((category) => String(category.id ?? "")));
  for (const type of query.types ?? []) {
    if (!categoryIds.has(type)) throw new Error(`未知的 lore 分类：${type}。请先读取分类目录。`);
  }
  for (const mode of query.load_modes ?? []) {
    if (!["resident", "auto", "manual"].includes(mode)) throw new Error(`无效的 lore load_mode：${mode}`);
  }
  const enabledItems = doc.items.filter((item) => item.enabled !== false);
  const hasExact = Boolean(query.ids?.length || query.names?.length);
  if (query.ids?.length && query.names?.length) {
    throw new Error("ids 与 names 不能同时使用；请选择一种精确查询方式。");
  }
  const normalizedKeywords: string[] = [];
  const seenKeywords = new Set<string>();
  for (const keyword of query.keywords ?? []) {
    const normalized = keyword.trim().replace(/\s+/g, " ");
    const key = normalized.toLowerCase();
    if (normalized && !seenKeywords.has(key)) {
      seenKeywords.add(key);
      normalizedKeywords.push(normalized);
    }
  }
  const filters = [query.group_names, normalizedKeywords, query.types, query.load_modes].filter((v) => v && v.length > 0);
  if (hasExact && (filters.length > 0 || query.match)) {
    throw new Error("ids/names 不能与 group_names/keywords/types/load_modes/match 搜索条件组合。");
  }
  const offset = Math.max(0, query.offset ?? 0);
  const limit = query.limit && query.limit > 0 ? query.limit : 10;

  if (!hasExact && filters.length === 0) {
    const page = enabledItems.slice(offset, offset + limit);
    return {
      categories: doc.categories ?? [],
      total: enabledItems.length,
      offset,
      returned: page.length,
      next_offset: offset + page.length < enabledItems.length ? offset + page.length : null,
      items: page.map(loreIndexItem),
    };
  }

  let matches: LoreItem[];
  let selectedGroups: Array<Record<string, unknown>> = [];
  if (hasExact) {
    const byId = new Map(enabledItems.map((item) => [item.id, item]));
    const byName = new Map(enabledItems.map((item) => [(item.name ?? "").trim().toLowerCase(), item]));
    matches = (query.ids ?? []).map((id) => byId.get(id)).filter((item): item is LoreItem => Boolean(item));
    if (query.names) {
      matches = query.names.map((name) => byName.get(name.trim().toLowerCase())).filter((item): item is LoreItem => Boolean(item));
    }
  } else {
    const groupSelection = query.group_names?.length
      ? selectLoreGroups(doc, enabledItems, query.group_names)
      : null;
    selectedGroups = groupSelection?.groups ?? [];
    const keywords = normalizedKeywords;
    const types = new Set(query.types ?? []);
    const loadModes = new Set(query.load_modes ?? []);
    const matchAll = query.match === "all";
    const scored = enabledItems.map((item) => {
      if (groupSelection && !groupSelection.itemIds.has(item.id)) return null;
      if (types.size > 0 && !types.has(item.type ?? "")) return null;
      if (loadModes.size > 0 && !loadModes.has(item.load_mode ?? "")) return null;
      let score = 0;
      if (keywords.length > 0) {
        for (const keyword of keywords) {
          const needle = keyword.toLowerCase();
          const sourceScore = item.id.toLowerCase().includes(needle) ? 120
            : (item.name ?? "").toLowerCase().includes(needle) ? 115
              : (item.keywords ?? []).some((value) => value.toLowerCase().includes(needle)) ? 105
                : (item.tags ?? []).some((value) => value.toLowerCase().includes(needle)) ? 95
                  : (item.brief_description ?? "").toLowerCase().includes(needle) ? 60
                    : (item.content ?? "").toLowerCase().includes(needle) ? 40 : 0;
          if (sourceScore === 0) {
            if (matchAll) return null;
            continue;
          }
          score += sourceScore;
        }
        if (score === 0) return null;
      }
      return { item, score };
    }).filter((entry): entry is { item: LoreItem; score: number } => entry !== null);
    const importanceRank: Record<string, number> = { major: 0, important: 1, minor: 2 };
    scored.sort((a, b) => b.score - a.score
      || (importanceRank[a.item.importance ?? ""] ?? 2) - (importanceRank[b.item.importance ?? ""] ?? 2)
      || (a.item.type ?? "").localeCompare(b.item.type ?? "", "zh")
      || (a.item.name ?? "").localeCompare(b.item.name ?? "", "zh")
      || a.item.id.localeCompare(b.item.id));
    matches = scored.map((entry) => entry.item);
  }

  const page = matches.slice(offset, offset + limit);
  const missingIds = (query.ids ?? []).filter((id) => !enabledItems.some((item) => item.id === id));
  const missingNames = (query.names ?? []).filter((name) => !enabledItems.some((item) => (item.name ?? "").trim().toLowerCase() === name.trim().toLowerCase()));
  return {
    total: matches.length,
    offset,
    returned: page.length,
    next_offset: offset + page.length < matches.length ? offset + page.length : null,
    missing_ids: missingIds,
    missing_names: missingNames,
    groups: selectedGroups,
    items: page.map((item) => query.detail === "full" ? item : loreIndexItem(item)),
  };
}

function legacyLoreMaterial(item: LoreItem): { entry: { asset_id: string; name?: string; description?: string }; asset: LoreAsset } | null {
  if (!item.image) return null;
  const image = typeof item.image === "string" ? { path: item.image } : item.image as Record<string, unknown>;
  const imagePath = typeof image.path === "string" ? image.path : typeof image.image_path === "string" ? image.image_path : undefined;
  const imageUrl = typeof image.url === "string" ? image.url : typeof image.image_url === "string" ? image.image_url : undefined;
  if (!imagePath && !imageUrl) return null;
  const id = `legacy:${item.id}:${imagePath ?? imageUrl}`;
  const originalName = typeof image.original_name === "string"
    ? image.original_name
    : path.posix.basename(imagePath ?? imageUrl!);
  const mimeType = typeof image.mime_type === "string"
    ? image.mime_type
    : /\.png$/i.test(imagePath ?? imageUrl!) ? "image/png"
      : /\.jpe?g$/i.test(imagePath ?? imageUrl!) ? "image/jpeg"
        : /\.webp$/i.test(imagePath ?? imageUrl!) ? "image/webp"
          : /\.gif$/i.test(imagePath ?? imageUrl!) ? "image/gif" : "image/*";
  return {
    entry: {
      asset_id: id,
      name: originalName,
      description: typeof image.description === "string" ? image.description : typeof image.alt_text === "string" ? image.alt_text : undefined,
    },
    asset: {
      id,
      ...(imagePath ? { path: imagePath } : { url: imageUrl }),
      original_name: originalName,
      mime_type: mimeType,
      size_bytes: typeof image.size_bytes === "number" ? image.size_bytes : undefined,
      source: {
        ...(image.source && typeof image.source === "object" ? image.source as Record<string, unknown> : { kind: "legacy" }),
        ...(typeof image.meta_path === "string" ? { meta_path: image.meta_path } : {}),
      },
    },
  };
}

export function listLoreMaterials(projectDir: string, itemId: string, offset = 0, limit = 10): unknown {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 0 || limit > 50) {
    throw new Error("list_lore_materials 的 offset 必须 >= 0，limit 必须在 0..50 之间。");
  }
  const file = loreFile(projectDir);
  const doc = fs.existsSync(file) ? normalizeLoreDocument(readJson<unknown>(file)) : defaultLoreDocument();
  const item = doc.items.find((entry) => entry.id === itemId && entry.enabled !== false);
  if (!item) throw new Error(`找不到已启用的资料库条目：${itemId}`);
  const entries = [...(item.materials?.entries ?? [])];
  const legacy = item.materials === undefined ? legacyLoreMaterial(item) : null;
  if (legacy) entries.push(legacy.entry);
  const coverAssetId = item.materials?.cover_asset_id
    || legacy?.entry.asset_id
    || "";
  const assetById = new Map((doc.assets ?? []).map((asset) => [asset.id, asset]));
  if (legacy) assetById.set(legacy.asset.id, legacy.asset);
  const page: Array<Record<string, unknown>> = [];
  let bytes = 0;
  let index = offset;
  const budget = 64 * 1024 - 1024;
  const pageLimit = limit === 0 ? 10 : limit;
  while (index < entries.length && page.length < pageLimit) {
    const entry = entries[index];
    const asset = assetById.get(entry.asset_id);
    const material = {
      ...(asset ?? {}),
      id: entry.asset_id,
      name: entry.name ?? asset?.original_name,
      description: entry.description,
    };
    const materialBytes = Buffer.byteLength(JSON.stringify(material), "utf-8");
    if (materialBytes > budget) throw new Error(`lore 素材元数据超过 64 KiB 预算：${entry.asset_id}`);
    if (bytes + materialBytes > budget) break;
    page.push(material);
    bytes += materialBytes;
    index++;
  }
  return {
    item_id: item.id,
    cover_asset_id: coverAssetId,
    materials: page,
    next_offset: index < entries.length ? index : -1,
  };
}

export function upsertLoreItems(projectDir: string, items: LoreItem[]): { added: string[]; updated: string[] } {
  const sourceFile = loreFile(projectDir);
  const file = loreCandidates(projectDir)[0];
  const doc = fs.existsSync(sourceFile)
    ? normalizeLoreDocument(readJson<unknown>(sourceFile))
    : defaultLoreDocument();
  const now = new Date().toISOString();
  const added: string[] = [];
  const updated: string[] = [];
  const byId = new Map(doc.items.map((it) => [it.id, it]));
  const groups = doc.index_guide?.groups;
  const groupIds = new Set(
    Array.isArray(groups)
      ? groups.map((group) => group && typeof group === "object" && "id" in group ? String(group.id) : "").filter(Boolean)
      : []
  );
  const assetIds = new Set((doc.assets ?? []).map((asset) => asset.id));

  for (const incoming of items) {
    if (!incoming || typeof incoming.id !== "string" || incoming.id === "") {
      throw new Error("每条资料库条目必须包含非空 id 字段。");
    }
    const existing = byId.get(incoming.id);
    const memberships = incoming.index_memberships ?? existing?.index_memberships ?? [];
    for (const membership of memberships) {
      if (!membership || typeof membership.group_id !== "string" || !membership.group_id || typeof membership.detail !== "string") {
        throw new Error(`条目 ${incoming.id} 的 index_memberships 必须包含 group_id 与 detail 字符串。`);
      }
      if (!groupIds.has(membership.group_id)) {
        throw new Error(`条目 ${incoming.id} 引用了不存在的索引分组：${membership.group_id}`);
      }
    }
    const materials = incoming.materials ?? existing?.materials;
    if (materials !== undefined) {
      if (!materials || !Array.isArray(materials.entries)) {
        throw new Error(`条目 ${incoming.id} 的 materials.entries 必须是数组。`);
      }
      for (const entry of materials.entries) {
        if (!entry || typeof entry.asset_id !== "string" || !assetIds.has(entry.asset_id)) {
          throw new Error(`条目 ${incoming.id} 引用了不存在的素材：${entry?.asset_id ?? "（空）"}`);
        }
      }
      if (materials.cover_asset_id && !assetIds.has(materials.cover_asset_id)) {
        throw new Error(`条目 ${incoming.id} 的封面素材不存在：${materials.cover_asset_id}`);
      }
    }

    if (existing) {
      byId.set(incoming.id, {
        ...existing,
        ...incoming,
        type: incoming.type ?? existing.type ?? "world",
        index_memberships: memberships,
        materials,
        updated_at: now,
      });
      updated.push(incoming.id);
    } else {
      byId.set(incoming.id, {
        enabled: true,
        type_source: "manual",
        importance: "minor",
        tags: [],
        load_mode: "manual",
        ...incoming,
        type: incoming.type ?? "world",
        index_memberships: memberships,
        materials: materials ?? { entries: [] },
        created_at: now,
        updated_at: now,
      });
      added.push(incoming.id);
    }
  }
  const finalDoc = normalizeLoreDocument({ ...doc, items: Array.from(byId.values()) });
  validateLoreDocument(finalDoc);
  writeJson(resolveProjectFilePath(projectDir, path.relative(projectDir, file)), finalDoc);
  return { added, updated };
}

/* ----------------------------- config / TOML ---------------------------- */

export function readConfigRedacted(
  projectDir: string | null,
  homeDir = resolveHomeDir(),
  projectName?: string
): { text: string; scope: string } {
  const targets: { full: string; scope: string }[] = [];
  if (projectDir) {
    const store = projectName ? storeDirFor(homeDir, projectName) : null;
    if (store) targets.push({ full: path.join(homeDir, "stores", store, "config.toml"), scope: "workspace" });
    targets.push({ full: path.join(projectDir, ".denova", "config.toml"), scope: "workspace" });
  }
  targets.push({ full: path.join(homeDir, "config.toml"), scope: "user" });

  const found = targets.find((t) => fs.existsSync(t.full));
  if (!found) return { text: "", scope: "none" };
  const raw = fs.readFileSync(found.full, "utf-8");
  return { text: redactTomlText(raw), scope: found.scope };
}

/* ------------------------------- versions -------------------------------- */

function versionGitArgs(homeDir: string, projectName: string, projectDir: string): { args: string[]; denova: boolean } {
  const store = storeDirFor(homeDir, projectName);
  if (store) {
    const repo = path.join(homeDir, "stores", store, "versions", "repository");
    if (fs.existsSync(repo)) {
      return { args: ["--git-dir", repo, "--work-tree", projectDir], denova: true };
    }
  }
  return { args: ["-C", projectDir], denova: false };
}

export async function listVersions(homeDir: string, projectName: string, projectDir: string): Promise<string> {
  const repo = versionGitArgs(homeDir, projectName, projectDir);
  const refs = repo.denova ? ["refs/denova/history"] : [];
  try {
    const { stdout } = await execFileAsync("git", [...repo.args, "log", "--oneline", "-n", "30", ...refs]);
    return stdout.trim() || "暂无版本记录。";
  } catch (e) {
    if (repo.denova) {
      const historyExists = await execFileAsync("git", [...repo.args, "show-ref", "--verify", "--quiet", "refs/denova/history"])
        .then(() => true)
        .catch((refError: NodeJS.ErrnoException) => {
          if (Number(refError.code) === 1) return false;
          throw refError;
        });
      if (historyExists) {
        return `无法读取版本历史：${(e as Error).message.split("\n")[0]}`;
      }
      try {
        await execFileAsync("git", [...repo.args, "rev-parse", "--verify", "HEAD"]);
        const { stdout } = await execFileAsync("git", [...repo.args, "log", "--oneline", "-n", "30", "HEAD"]);
        return stdout.trim() || "暂无版本记录。";
      } catch (headError) {
        try {
          await execFileAsync("git", [...repo.args, "rev-parse", "--verify", "HEAD"]);
          return `无法读取版本历史：${(headError as Error).message.split("\n")[0]}`;
        } catch {
          try {
            await execFileAsync("git", [...repo.args, "rev-parse", "--git-dir"]);
            return "暂无版本记录。";
          } catch {
            // Fall through to the combined error below.
          }
        }
      }
    }
    return `无法读取版本历史（可能不是 git 仓库）：${(e as Error).message.split("\n")[0]}`;
  }
}

function projectIdFor(homeDir: string, projectName: string, projectDir: string): string | null {
  const projectsPath = path.join(homeDir, "projects.json");
  if (!fs.existsSync(projectsPath)) return null;
  const doc = readJson<{ projects?: Array<{ id?: string; name?: string; store_dir?: string; location?: { path?: string } }> }>(projectsPath);
  const resolvedDir = path.resolve(projectDir);
  const hit = (doc.projects ?? []).find((p) => {
    const registeredPath = p.location?.path ? resolveRegisteredProjectPath(homeDir, p.location) : null;
    return p.id === projectName
      || p.name === projectName
      || p.store_dir === projectName
      || registeredPath === resolvedDir;
  });
  return hit?.id ?? null;
}

async function createLegacyVersion(projectDir: string, message: string): Promise<string> {
  try {
    await execFileAsync("git", ["-C", projectDir, "add", "-A"]);
    const { stdout } = await execFileAsync("git", ["-C", projectDir, "commit", "-m", message]);
    return stdout.trim() || `已创建版本：${message}`;
  } catch (e) {
    const msg = (e as Error).message.split("\n")[0];
    if (/nothing to commit|no changes/.test(msg)) return "没有需要提交的改动。";
    return `版本创建失败：${msg}`;
  }
}

export async function createVersion(
  homeDir: string,
  projectName: string,
  projectDir: string,
  message: string
): Promise<string> {
  const projectId = projectIdFor(homeDir, projectName, projectDir);
  if (projectId) {
    const baseUrl = (process.env.DENOVA_API_URL?.trim() || "http://127.0.0.1:7789").replace(/\/+$/, "");
    try {
      const response = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/snapshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
        signal: AbortSignal.timeout(10_000),
      });
      const responseText = await response.text();
      if (!response.ok) {
        return `版本创建失败（Denova API HTTP ${response.status}）：${responseText || response.statusText}`;
      }
      try {
        const result = JSON.parse(responseText) as { message?: string; version?: unknown; status?: string };
        if (result.message) return result.message;
        if (result.version !== undefined) return `已创建版本：${JSON.stringify(result.version)}`;
        return result.status ? `版本快照状态：${result.status}` : "已创建版本快照。";
      } catch {
        return responseText || "已创建版本快照。";
      }
    } catch (e) {
      return `无法连接 Denova API（${baseUrl}），因此不能安全创建 v0.9 版本快照：${(e as Error).message}。请启动 Denova 后重试；MCP 不会直接改写 bare 版本仓库。`;
    }
  }
  return createLegacyVersion(projectDir, message);
}

/* ------------------------------ automations ------------------------------ */

export type AutomationScope = "project" | "user";

export interface AutomationDocument {
  tasks: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

/** Resolve a book's store directory name (Denova >= 0.4 stores/ layout). */
export function storeDirFor(homeDir: string, projectName: string): string | null {
  const projectsPath = path.join(homeDir, "projects.json");
  if (fs.existsSync(projectsPath)) {
    const doc = readJson<{ projects?: Array<{ id?: string; name?: string; store_dir?: string }> }>(projectsPath);
    const p = (doc.projects ?? []).find((x) => x.name === projectName || x.id === projectName || x.store_dir === projectName);
    if (p?.store_dir) return p.store_dir;
  }
  return null;
}

function normalizeAutomationDocument(raw: unknown): AutomationDocument {
  if (Array.isArray(raw)) return { tasks: raw as Array<Record<string, unknown>> };
  if (!raw || typeof raw !== "object") return { tasks: [] };
  const doc = raw as Partial<AutomationDocument>;
  return { ...doc, tasks: Array.isArray(doc.tasks) ? doc.tasks : [] };
}

/** Tasks file locations in priority order: 0.4+ store, legacy project path. */
function automationsCandidates(
  homeDir: string,
  projectName: string,
  projectDir: string,
  scope: AutomationScope = "project"
): string[] {
  if (scope === "user") return [path.join(homeDir, "automations", "tasks.json")];
  const store = storeDirFor(homeDir, projectName);
  const out: string[] = [];
  if (store) out.push(path.join(homeDir, "stores", store, "automations", "tasks.json"));
  out.push(path.join(projectDir, ".denova", "automations", "tasks.json"));
  return out;
}

export function listAutomations(
  homeDir: string,
  projectName: string,
  projectDir: string,
  scope: AutomationScope = "project",
  includeArchived = false
): AutomationDocument {
  for (const file of automationsCandidates(homeDir, projectName, projectDir, scope)) {
    if (fs.existsSync(file)) {
      const doc = normalizeAutomationDocument(readJson<unknown>(file));
      const tasks = doc.tasks
        .filter((task) => includeArchived || !task.archived_at)
        .sort((a, b) => {
          const aTime = Date.parse(String(a.updated_at ?? "")) || 0;
          const bTime = Date.parse(String(b.updated_at ?? "")) || 0;
          return bTime - aTime;
        });
      return { ...doc, tasks };
    }
  }
  return { tasks: [] };
}

export function writeAutomations(
  homeDir: string,
  projectName: string,
  projectDir: string,
  tasks: Array<Record<string, unknown>>,
  scope: AutomationScope = "project"
): void {
  const [file] = automationsCandidates(homeDir, projectName, projectDir, scope);
  const existing = fs.existsSync(file) ? readJson<unknown>(file) : undefined;
  const isStoreFile = path.resolve(file).startsWith(path.resolve(homeDir, "stores") + path.sep);
  const useEnvelope = scope === "user" || isStoreFile || (existing && !Array.isArray(existing) && typeof existing === "object");
  const payload = useEnvelope
    ? { ...normalizeAutomationDocument(existing), tasks }
    : tasks;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJson(file, payload);
}

/* ------------------------------ skills ------------------------------------ */

export interface SkillMeta {
  dir: string;
  name: string;
  description: string;
  category?: string;
  capabilities?: string[];
  context?: string;
  agent?: string;
  model?: string;
  scope: "project" | "user" | "shared";
}

interface SkillLibrarySettings {
  shared_enabled?: boolean;
  disabled?: Record<string, boolean>;
}

function readSkillLibrarySettings(root: string): SkillLibrarySettings {
  const file = path.join(root, ".denova-library.json");
  if (!fs.existsSync(file)) return {};
  try {
    return readJson<SkillLibrarySettings>(file);
  } catch {
    return {};
  }
}

function skillRoots(homeDir: string, projectDir?: string): Array<{ root: string; scope: SkillMeta["scope"] }> {
  const roots: Array<{ root: string; scope: SkillMeta["scope"] }> = [];
  if (projectDir) roots.push({ root: path.join(projectDir, "skills"), scope: "project" });
  roots.push({ root: path.join(homeDir, "skills"), scope: "user" });
  roots.push({ root: path.join(os.homedir(), ".agents", "skills"), scope: "shared" });
  return roots;
}

function safeSkillName(name: string): string {
  const cleaned = name.trim();
  if (!cleaned || cleaned === "." || cleaned === ".." || /[\\/]/.test(cleaned)) {
    throw new Error(`无效的 Skill 名称：${name}`);
  }
  return cleaned;
}

function isSkillEnabled(
  scope: SkillMeta["scope"],
  name: string,
  userSettings: SkillLibrarySettings,
  projectSettings: SkillLibrarySettings
): boolean {
  if (scope === "project") return !projectSettings.disabled?.[`workspace:${name}`];
  if (scope === "user") return !userSettings.disabled?.[`user:${name}`];
  return userSettings.shared_enabled === true && !userSettings.disabled?.[`shared:${name}`];
}

export function listSkills(homeDir: string, projectDir?: string): SkillMeta[] {
  const out: SkillMeta[] = [];
  const seen = new Set<string>();
  const roots = skillRoots(homeDir, projectDir);
  const projectSettings = projectDir ? readSkillLibrarySettings(path.join(projectDir, "skills")) : {};
  const userSettings = readSkillLibrarySettings(path.join(homeDir, "skills"));
  for (const { root, scope } of roots) {
    if (!fs.existsSync(root)) continue;
    let names: string[];
    try {
      names = fs.readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      continue;
    }
    for (const name of names.sort((a, b) => a.localeCompare(b, "zh"))) {
      let skillFile = path.join(root, name, "SKILL.md");
      if (scope === "project" && projectDir) {
        try {
          skillFile = resolveProjectFilePath(projectDir, path.relative(projectDir, skillFile));
        } catch {
          continue;
        }
      }
      if (!fs.existsSync(skillFile) || seen.has(name) || !isSkillEnabled(scope, name, userSettings, projectSettings)) continue;
      seen.add(name);
      let description = "";
      let category: string | undefined;
      let capabilities: string[] | undefined;
      let context: string | undefined;
      let agent: string | undefined;
      let model: string | undefined;
      if (fs.existsSync(skillFile)) {
        const raw = fs.readFileSync(skillFile, "utf-8");
        const frontmatter = raw.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/)?.[1] ?? raw;
        const field = (key: string) => frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1].trim();
        description = (field("description") ?? "").replace(/^["']|["']$/g, "");
        category = field("category")?.replace(/^["']|["']$/g, "");
        context = field("context")?.replace(/^["']|["']$/g, "");
        agent = field("agent")?.replace(/^["']|["']$/g, "");
        model = field("model")?.replace(/^["']|["']$/g, "");
        const caps = field("capabilities");
        if (caps) {
          capabilities = caps.replace(/^\[|\]$/g, "").split(",")
            .map((v) => v.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean);
        }
      }
      out.push({ dir: name, name, description, category, capabilities, context, agent, model, scope });
    }
  }
  return out;
}

export function readSkill(homeDir: string, name: string, projectDir?: string): string | null {
  const safeName = safeSkillName(name);
  const projectSettings = projectDir ? readSkillLibrarySettings(path.join(projectDir, "skills")) : {};
  const userSettings = readSkillLibrarySettings(path.join(homeDir, "skills"));
  for (const { root, scope } of skillRoots(homeDir, projectDir)) {
    if (!isSkillEnabled(scope, safeName, userSettings, projectSettings)) continue;
    let full = path.join(root, safeName, "SKILL.md");
    if (scope === "project" && projectDir) {
      full = resolveProjectFilePath(projectDir, path.relative(projectDir, full));
    }
    if (fs.existsSync(full)) return fs.readFileSync(full, "utf-8");
  }
  return null;
}

/* ------------------------- agent configs (Denova >= 0.4) ------------------- */

export interface AgentConfigEntry {
  relPath: string; // e.g. main/writing.toml
  kind: "main" | "custom" | "subagents";
  file: string;
  content: string;
}

/** List user-editable Agent profile files under <denova_dir>/agents/. */
export function listAgentConfigs(homeDir: string): AgentConfigEntry[] {
  const agentsRoot = path.join(homeDir, "agents");
  if (!fs.existsSync(agentsRoot)) return [];
  const out: AgentConfigEntry[] = [];
  const walk = (dir: string, rel: string) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    names.sort((a, b) => a.localeCompare(b, "zh"));
    for (const n of names) {
      const full = path.join(dir, n);
      const relPath = rel ? `${rel}/${n}` : n;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      const isDir = stat.isDirectory();
      if (isDir) {
        walk(full, relPath);
      } else if (n.endsWith(".toml")) {
        const seg = relPath.split("/")[0];
        if (seg === "main" || seg === "custom" || seg === "subagents") {
          out.push({ relPath, kind: seg, file: full, content: redactTomlText(fs.readFileSync(full, "utf-8")) });
        }
      }
    }
  };
  walk(agentsRoot, "");
  out.sort((a, b) => a.relPath.localeCompare(b.relPath, "zh"));
  return out;
}

export function readAgentConfig(homeDir: string, kind: string, name: string): AgentConfigEntry | null {
  const safeKind: AgentConfigEntry["kind"] = ["main", "custom", "subagents"].includes(kind) ? (kind as AgentConfigEntry["kind"]) : "main";
  const safeName = name.replace(/[\\\/:*?"<>|\n\r]/g, "");
  const full = path.join(homeDir, "agents", safeKind, `${safeName}.toml`);
  if (!fs.existsSync(full)) return null;
  return { relPath: `${safeKind}/${safeName}.toml`, kind: safeKind, file: full, content: redactTomlText(fs.readFileSync(full, "utf-8")) };
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf-8") <= maxBytes) return value;
  let out = "";
  for (const rune of value) {
    if (Buffer.byteLength(out + rune, "utf-8") > maxBytes) break;
    out += rune;
  }
  return out.replace(/-+$/, "");
}

function validStoreDirComponent(value: string): boolean {
  return Boolean(value)
    && value !== "."
    && value !== ".."
    && value === value.normalize("NFC")
    && Buffer.byteLength(value, "utf-8") <= 128
    && !/[<>:"\\|?*]/.test(value)
    && !/[\u0000-\u001f]/.test(value)
    && !/[ .]$/.test(value)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}

function storeDirNameBase(name: string): string {
  let out = "";
  let separator = false;
  for (const rune of name.trim().normalize("NFC")) {
    if (/[\p{L}\p{N}]/u.test(rune)) {
      if (separator && out) out += "-";
      separator = false;
      out += rune;
    } else if (out) {
      separator = true;
    }
  }
  out = truncateUtf8(out.replace(/-+$/, ""), 128);
  if (!out) out = "Project";
  if (!validStoreDirComponent(out)) out = `Project-${out}`;
  return out;
}

function storeDirNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase().replace(/ß/g, "ss");
}

function availableStoreDirName(homeDir: string, name: string): string {
  const used = new Set<string>(["Agents"]);
  const projectsPath = path.join(homeDir, "projects.json");
  if (fs.existsSync(projectsPath)) {
    const doc = readJson<{ projects?: Array<{ store_dir?: string }> }>(projectsPath);
    for (const project of doc.projects ?? []) if (project.store_dir) used.add(storeDirNameKey(project.store_dir));
  }
  const storesRoot = path.join(homeDir, "stores");
  if (fs.existsSync(storesRoot)) {
    for (const entry of fs.readdirSync(storesRoot)) used.add(storeDirNameKey(entry));
  }
  const base = storeDirNameBase(name);
  if (!used.has(storeDirNameKey(base))) return base;
  for (let suffix = 2; ; suffix++) {
    const tail = `-${suffix}`;
    const candidate = `${truncateUtf8(base, 128 - Buffer.byteLength(tail, "utf-8")).replace(/-+$/, "")}${tail}`;
    if (!used.has(storeDirNameKey(candidate))) return candidate;
  }
}

export function createProject(homeDir: string, name: string): string {
  if (!name || !name.trim()) throw new Error("项目名不能为空。");
  const cleaner = name.replace(/[\\\/:*?"<>|\n\r]/g, "").trim();
  if (!cleaner) throw new Error("项目名清理后不能为空。");
  const projectsPath = path.join(homeDir, "projects.json");
  const modernLayout = fs.existsSync(projectsPath);
  if (modernLayout) {
    const registryVersion = readJson<{ version?: number }>(projectsPath).version;
    if (registryVersion !== 5) throw new Error(`不支持的 projects.json 版本：${String(registryVersion)}；MCP 不会在未迁移的情况下改写注册表。`);
  }
  const booksPath = path.join(homeDir, "books.json");
  const legacyDoc: { books?: Book[]; current?: string } = !modernLayout && fs.existsSync(booksPath)
    ? readJson(booksPath)
    : {};
  if (!modernLayout && (legacyDoc.books ?? []).some((book) => book.name === cleaner)) {
    throw new Error(`旧版作品注册表中已存在同名项目：${cleaner}`);
  }
  const storeDir = availableStoreDirName(homeDir, cleaner);
  const dir = path.join(homeDir, "projects", storeDir);
  if (fs.existsSync(dir)) throw new Error(`项目目录已存在：${dir}`);
  fs.mkdirSync(path.join(dir, "chapters"), { recursive: true });
  fs.mkdirSync(path.join(dir, "setting"), { recursive: true });
  fs.mkdirSync(path.join(dir, modernLayout ? "setting" : ".denova", "lore"), { recursive: true });
  if (!fs.existsSync(path.join(dir, "CREATOR.md"))) {
    fs.writeFileSync(path.join(dir, "CREATOR.md"), `# ${cleaner}\n\n（在此编写全书创作说明 / 世界观 / 写作约定。）\n`, "utf-8");
  }
  if (!fs.existsSync(path.join(dir, "ideas.md"))) {
    fs.writeFileSync(path.join(dir, "ideas.md"), "# 点子\n\n", "utf-8");
  }
  if (!fs.existsSync(path.join(dir, "setting", "progress.md"))) {
    fs.writeFileSync(path.join(dir, "setting", "progress.md"), "# 写作进度\n\n## 当前进度\n\n- 暂无\n\n", "utf-8");
  }
  const lorePath = path.join(dir, modernLayout ? "setting" : ".denova", "lore", "items.json");
  if (!fs.existsSync(lorePath)) {
    writeJson(lorePath, modernLayout ? defaultLoreDocument() : { version: 2, items: [] });
  }

  const now = new Date().toISOString();
  // Denova >= 0.4 uses projects.json; keep books.json for legacy versions.
  if (modernLayout) {
    const doc = readJson<{ version?: number; current_book_id?: string; projects?: Array<Record<string, unknown>> }>(projectsPath);
    const projects = Array.isArray(doc.projects) ? doc.projects : [];
    const id = `project-${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
    projects.push({
      id,
      type: "book",
      name: cleaner,
      store_dir: storeDir,
      location: { kind: "managed", path: `projects/${storeDir}` },
      created_at: now,
      updated_at: now,
      last_opened_at: now,
    });
    fs.mkdirSync(path.join(homeDir, "stores", storeDir), { recursive: true });
    writeJson(projectsPath, { ...doc, version: 5, current_book_id: id, projects });
  }

  if (!modernLayout) {
    const doc: { books?: Book[]; current?: string } = fs.existsSync(booksPath)
      ? readJson(booksPath)
      : legacyDoc;
    const books = Array.isArray(doc.books) ? doc.books : [];
    if (!books.some((b) => b.name === cleaner)) {
      books.push({ name: cleaner, path: dir, last_opened_at: now });
    }
    writeJson(booksPath, { ...doc, books, current: cleaner, sort_mode: "recent" });
  }
  return dir;
}

/* ------------------------------ file paths -------------------------------- */

export { outlineCandidates };
