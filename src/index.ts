import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  resolveHomeDir,
  listBooks,
  currentBook,
  resolveProject,
  resolveProjectDir,
  resolveProjectFilePath,
  listProjectFiles,
  readFileWithList,
  listChapters,
  listManuscript,
  readChapter,
  buildChapterRelPath,
  writeChapter,
  listLoreItems,
  readLoreItems,
  queryLoreItems,
  listLoreMaterials,
  upsertLoreItems,
  readConfigRedacted,
  listVersions,
  createVersion,
  listAutomations,
  writeAutomations,
  type AutomationScope,
  listSkills,
  readSkill,
  listAgentConfigs,
  readAgentConfig,
  createProject,
  outlineCandidates,
  humanizeBytes,
  type Book,
  type LoreItem,
} from "./denova.js";

const server = new McpServer({
  name: "denova-mcp",
  version: "0.2.0",
});

function text(content: string) {
  return { content: [{ type: "text" as const, text: content }] };
}

function json(content: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(content, null, 2) }] };
}

function projectKey(project: Book): string {
  return project.id ?? project.storeDir ?? project.name;
}

/** A readable file path for a project document, with Denova default fallback. */
function resolveDocDefault(projectDir: string, kind: "outline" | "progress" | "character" | "ideas" | "creator"): string {
  if (kind === "outline") {
    for (const c of outlineCandidates(projectDir)) {
      if (fs.existsSync(path.join(projectDir, c))) return c;
    }
    return "setting/outline.md";
  }
  const map = {
    progress: "setting/progress.md",
    character: "setting/character-states.md",
    ideas: "ideas.md",
    creator: "CREATOR.md",
  } as const;
  return map[kind];
}

function readDoc(projectDir: string, kind: "outline" | "progress" | "character" | "ideas" | "creator", rel?: string) {
  const relPath = rel || resolveDocDefault(projectDir, kind);
  return readFileWithList(projectDir, relPath);
}

// ---------------------------------------------------------------- discovery

server.registerTool(
  "denova_health",
  { title: "检查 Denova MCP 配置", description: "返回 MCP 解析到的 Denova 数据目录、当前作品与作品数量，用于排查 DENOVA_DIR 配置问题。" },
  () => {
    try {
      const home = resolveHomeDir();
      const books = listBooks(home);
      return text(`DENOVA_DIR = ${home}\n作品数 = ${books.length}\n当前作品 = ${currentBook(home) ?? "无"}\n作品: ${books.map((b) => b.name).join("、") || "（无）"}`);
    } catch (e) {
      return text(`配置异常：${(e as Error).message}`);
    }
  }
);

server.registerTool(
  "denova_list_projects",
  {
    title: "列出作品/项目",
    description: "读取 Denova projects.json（兼容旧版 books.json），列出全部作品(book/项目)及其磁盘路径、store、作者、最近打开时间与当前作品。",
  },
  () => {
    const home = resolveHomeDir();
    const books = listBooks(home);
    const cur = currentBook(home);
    return json({ current: cur, books });
  }
);

server.registerTool(
  "denova_get_project_context",
  {
    title: "获取作品全景上下文",
    description:
      "汇总指定作品的核心创作上下文：CREATOR.md、世界观/大纲、写作进度、角色当前状态、资料库索引(仅 id/名称/类型/重要性)与章节列表。外部 agent 开始创作前应先用本工具获取上下文，避免遗漏设定。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品") },
  },
  ({ project }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const creator = readDoc(dir, "creator");
    const outline = readDoc(dir, "outline");
    const progress = readDoc(dir, "progress");
    const chars = readDoc(dir, "character");
    const chapters = listChapters(dir);
    const manuscript = listManuscript(dir);
    const lore = listLoreItems(dir);
    const sections: string[] = [];
    sections.push(`# 作品: ${path.basename(dir)}`);
    sections.push(`作品目录: ${dir}`);
    sections.push(`章节结构: ${manuscript.structure}  正文文件数: ${manuscript.prose_file_count}  章节数: ${manuscript.chapter_count}  资料库条目数: ${lore.filter((l) => l.enabled !== false).length}`);

    const push = (label: string, doc: ReturnType<typeof readDoc>) => {
      sections.push(`\n## ${label}`);
      if (!doc.exists) sections.push(`（缺少 ${doc.fullPath}）`);
      else sections.push(`\`\`\`\n${doc.content}\n\`\`\``);
    };
    push("CREATOR.md（全书创作说明/世界观）", creator);
    push("大纲/世界观（outline）", outline);
    push("写作进度（progress）", progress);
    push("角色当前状态（character-states）", chars);

    sections.push("\n## 资料库索引（lore）");
    if (lore.length === 0) sections.push("（无资料库条目）");
    for (const it of lore) {
      sections.push(`- \`${it.id}\` [${it.name ?? it.id}] type=${it.type ?? "other"} importance=${it.importance ?? "?"} enabled=${it.enabled !== false}`);
    }

    sections.push("\n## 章节列表");
    if (chapters.length === 0) sections.push("（暂无章节）");
    for (const c of chapters) {
      const hierarchy = c.ancestors?.length ? ` [${c.ancestors.map((a) => a.title).join(" / ")}]` : "";
      sections.push(`- ${c.kind ?? "chapter"} ${String(c.order).padStart(5, "0")} ${c.title}${hierarchy} (${c.relPath}, ${humanizeBytes(c.bytes)})`);
    }
    return text(sections.join("\n"));
  }
);

server.registerTool(
  "denova_list_files",
  {
    title: "列出作品目录结构",
    description: "递归列出作品内全部文件与目录（相对路径）。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品"), max_depth: z.number().optional().describe("最大深度") },
  },
  ({ project, max_depth }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    return json(listProjectFiles(dir, max_depth ?? 6));
  }
);

// ---------------------------------------------------------------- generic files

server.registerTool(
  "denova_read_file",
  {
    title: "读取作品内文件",
    description: "读取作品内任意文件的原始文本（相对路径，例如 chapters/ch00001-xxx.md、CREATOR.md、setting/outline.md）。",
    inputSchema: {
      project: z.string().optional().describe("作品名；缺省用当前作品"),
      path: z.string().describe("相对作品根目录的文件路径"),
    },
  },
  ({ project, path: rel }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const doc = readFileWithList(dir, rel);
    if (!doc.exists) throw new Error(`文件不存在：${rel}`);
    return text(doc.content!);
  }
);

server.registerTool(
  "denova_write_file",
  {
    title: "写入/覆盖作品内文件",
    description: "写入作品内任意文件（相对路径），自动创建父目录并覆盖。用于维护 CREATOR.md、想法、参考资料等文本文件。",
    inputSchema: {
      project: z.string().optional().describe("作品名；缺省用当前作品"),
      path: z.string().describe("相对作品根目录的文件路径"),
      content: z.string().describe("写入的完整文本内容"),
    },
  },
  ({ project, path: rel, content }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const resolved = resolveProjectFilePath(dir, rel);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, content, "utf-8");
    return text(`已写入 ${rel}（${humanizeBytes(Buffer.byteLength(content))}）`);
  }
);

// ---------------------------------------------------------------- chapters

server.registerTool(
  "denova_list_chapters",
  {
    title: "列出章节/节正文文件",
    description: "按 Denova manuscript 顺序列出最深层正文文件（编号、标题、相对路径、大小、kind/level 与祖先节点）。sections 结构中返回 section 文件，并用 chapterPath 标明所属章目录。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品") },
  },
  ({ project }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    return json(listChapters(dir));
  }
);

server.registerTool(
  "denova_list_manuscript",
  {
    title: "列出作品 manuscript 树",
    description: "返回 Denova v0.9 的章节结构(chapters/volumes/sections)、层级 manuscript 树、正文文件数与真实章节数。sections 结构会保留卷目录、章目录与 section 文件的边界。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品") },
  },
  ({ project }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    return json(listManuscript(dir));
  }
);

server.registerTool(
  "denova_read_chapter",
  {
    title: "读取章节正文",
    description: "按正文文件序号、路径或标题读取正文。sections 结构中可读取单个 section 文件，也可传入章目录路径显式聚合该章所有 section；聚合结果会保留每个 section 的路径边界。",
    inputSchema: {
      project: z.string().optional().describe("作品名；缺省用当前作品"),
      chapter: z.union([z.number(), z.string()]).describe("章节编号或相对路径/标题"),
    },
  },
  ({ project, chapter }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const doc = readChapter(dir, chapter);
    if (!doc) throw new Error(`找不到该章节：${chapter}`);
    if (doc.aggregated && doc.sections) {
      return text(`# ${doc.relPath}\n\n以下内容由 ${doc.sections.length} 个 section 聚合而成，各部分边界以标题和路径标示。\n\n${doc.sections.map((s) => `## ${s.title}\n\n路径: ${s.relPath}\n\n${s.content}`).join("\n\n---\n\n")}`);
    }
    return text(`# ${doc.relPath}\n\n${doc.content}`);
  }
);

server.registerTool(
  "denova_write_chapter",
  {
    title: "写入/新增章节",
    description:
      "创建或覆盖章节正文。chapters 结构自动命名 ch00001-标题.md；volumes 结构自动放入卷目录。sections 结构必须用 path 显式指定最深层 section 文件，避免把整章误写成单节。续写流程建议：先读 outline/progress/character-states 与前文，再写入正文，随后更新 progress 与 character-states。",
    inputSchema: {
      project: z.string().optional().describe("作品名；缺省用当前作品"),
      title: z.string().describe("章节标题（用于自动命名；显式 path 时仍为必填）"),
      body: z.string().describe("章节或 section 正文"),
      order: z.number().int().positive().optional().describe("章节编号（缺省自动取下一编号）"),
      volume_dir: z.string().optional().describe("可选卷目录名（仅 volumes 结构），例如 v00001-第1卷"),
      path: z.string().optional().describe("显式相对路径；sections 结构必须指定到 ch.../s....md"),
    },
  },
  ({ project, title, body, order, volume_dir, path: rel }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    let target = rel;
    if (!target) target = buildChapterRelPath(dir, { title, body, order, volumeDir: volume_dir });
    writeChapter(dir, target, body);
    return text(`已写入章节 ${target}（${humanizeBytes(Buffer.byteLength(body))}）`);
  }
);

// ---------------------------------------------------------------- outline / planning

server.registerTool(
  "denova_read_outline",
  {
    title: "读取大纲/世界观",
    description: "读取作品长期大纲(默认 setting/outline.md，兼容根目录 大纲.md)。续写时作为长期结构参考，通常不修改。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品"), path: z.string().optional().describe("可选，显式指定大纲文件相对路径") },
  },
  ({ project, path: p }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const doc = readDoc(dir, "outline", p);
    return doc.exists ? text(doc.content!) : text(`（作品没有大纲文件 ${doc.fullPath}）`);
  }
);

server.registerTool(
  "denova_write_outline",
  {
    title: "写入大纲/世界观",
    description: "覆盖写入作品大纲文件（默认 setting/outline.md；可用 path 指定其他文件，如根目录 大纲.md）。仅在大纲确有变化时使用。",
    inputSchema: {
      project: z.string().optional().describe("作品名；缺省用当前作品"),
      content: z.string().describe("大纲完整文本"),
      path: z.string().optional().describe("可选目标文件相对路径"),
    },
  },
  ({ project, content, path: p }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const rel = p || resolveDocDefault(dir, "outline");
    const full = resolveProjectFilePath(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf-8");
    return text(`已写入大纲 ${rel}`);
  }
);

server.registerTool(
  "denova_read_progress",
  {
    title: "读取写作进度",
    description: "读取写作进度(setting/progress.md)：当前进度、已完成章节摘要、短期衔接提示。续写前必须参考。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品") },
  },
  ({ project }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const doc = readDoc(dir, "progress");
    return doc.exists ? text(doc.content!) : text(`（缺少 ${doc.fullPath}）`);
  }
);

server.registerTool(
  "denova_write_progress",
  {
    title: "更新写作进度",
    description: "覆盖写入写作进度(setting/progress.md)。完成一(几)章后应更新当前进度与本章摘要；纯润色无需更新。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品"), content: z.string().describe("进度文件完整文本") },
  },
  ({ project, content }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const full = resolveProjectFilePath(dir, "setting/progress.md");
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf-8");
    return text("已更新写作进度 setting/progress.md");
  }
);

server.registerTool(
  "denova_read_character_states",
  {
    title: "读取角色当前状态",
    description: "读取角色当前状态(setting/character-states.md)：每个角色的位置、身体/心理状态、目标、持有物、能力、关系、最近出场、待回收伏笔。续写前必须参考。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品") },
  },
  ({ project }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const doc = readDoc(dir, "character");
    return doc.exists ? text(doc.content!) : text(`（缺少 ${doc.fullPath}）`);
  }
);

server.registerTool(
  "denova_write_character_states",
  {
    title: "更新角色当前状态",
    description: "覆盖写入角色当前状态(setting/character-states.md)。完成章节后需同步角色当前状态。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品"), content: z.string().describe("角色状态文件完整文本") },
  },
  ({ project, content }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const full = resolveProjectFilePath(dir, "setting/character-states.md");
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf-8");
    return text("已更新角色当前状态 setting/character-states.md");
  }
);

server.registerTool(
  "denova_write_ideas",
  {
    title: "追加创作点子",
    description: "向 ideas.md 追加创作点子/想法（不会覆盖已有内容；在文件末尾追加）。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品"), note: z.string().describe("要追加的点子文本") },
  },
  ({ project, note }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const file = resolveProjectFilePath(dir, "ideas.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
    fs.writeFileSync(file, existing.endsWith("\n") || existing === "" ? existing + `- ${note}\n` : `${existing}\n- ${note}\n`, "utf-8");
    return text("已追加点子到 ideas.md");
  }
);

// ---------------------------------------------------------------- lore / 资料库

server.registerTool(
  "denova_list_lore_items",
  {
    title: "列出资料库条目（旧版兼容）",
    description: "[已兼容保留] 列出资料库全部条目索引。v0.9 推荐使用 denova_query_lore_items 或 denova_list_lore_materials。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品") },
  },
  ({ project }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const items = listLoreItems(dir).map((it) => ({
      id: it.id,
      name: it.name,
      type: it.type,
      importance: it.importance,
      enabled: it.enabled !== false,
      tags: it.tags ?? [],
      brief_description: it.brief_description,
    }));
    return json(items);
  }
);

server.registerTool(
  "denova_read_lore_items",
  {
    title: "读取资料库条目详情（旧版兼容）",
    description: "[已兼容保留] 按 id 读取资料库条目完整内容。v0.9 推荐使用 denova_query_lore_items；不传 ids 时返回全部启用条目。",
    inputSchema: {
      project: z.string().optional().describe("作品名；缺省用当前作品"),
      ids: z.array(z.string()).optional().describe("条目 id 列表；缺省读取全部启用条目"),
    },
  },
  ({ project, ids }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    return json(readLoreItems(dir, ids));
  }
);

server.registerTool(
  "denova_query_lore_items",
  {
    title: "查询资料库条目",
    description: "对齐 Denova v0.9 query_lore_items：支持 ids/names 精确查询，或 group_names/keywords/types/load_modes 过滤；detail=index 返回索引，detail=full 返回完整内容。空选择器返回分类与名称目录。",
    inputSchema: {
      project: z.string().optional().describe("作品名；缺省用当前作品"),
      ids: z.array(z.string()).optional(),
      names: z.array(z.string()).optional(),
      group_names: z.array(z.string()).optional(),
      keywords: z.array(z.string()).optional(),
      types: z.array(z.string()).optional().describe("动态分类 ID，不限于旧版固定枚举"),
      load_modes: z.array(z.string()).optional(),
      match: z.enum(["any", "all"]).optional(),
      detail: z.enum(["index", "full"]).optional(),
      limit: z.number().int().nonnegative().optional(),
      offset: z.number().int().nonnegative().optional(),
    },
  },
  ({ project, ...query }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    return json(queryLoreItems(dir, query));
  }
);

server.registerTool(
  "denova_list_lore_materials",
  {
    title: "列出资料库条目的素材",
    description: "对齐 Denova v0.9 list_lore_materials：返回指定条目的 materials 元数据与封面 asset_id，不读取二进制素材内容。",
    inputSchema: {
      project: z.string().optional().describe("作品名；缺省用当前作品"),
      item_id: z.string().describe("资料库条目 id"),
      offset: z.number().int().nonnegative().optional(),
      limit: z.number().int().nonnegative().optional(),
    },
  },
  ({ project, item_id, offset, limit }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    return json(listLoreMaterials(dir, item_id, offset, limit));
  }
);

server.registerTool(
  "denova_write_lore_items",
  {
    title: "写入/新增资料库条目",
    description: "新增或按 id 覆盖资料库条目。仅对角色身份、人设、长期关系、能力体系、世界规则、地点、势力、物品等稳定设定变化使用；不记录每章后的状态抖动。item 至少含 id、name、content；可选 type/importance/tags/brief_description/keywords/enabled。写入时保留 v3 的 categories/assets/index_guide，并将旧版文档升级为 schema v3。",
    inputSchema: {
      project: z.string().optional().describe("作品名；缺省用当前作品"),
      items: z.array(z.object({
        id: z.string().describe("唯一 id，建议用 char_/place_/item_/faction_ 前缀"),
        name: z.string().describe("条目名称"),
        content: z.string().describe("条目详情（markdown）"),
        type: z.string().optional().describe("动态分类 ID（v0.9 categories 中定义，不限于旧版固定枚举）"),
        importance: z.string().optional().describe("major/minor"),
        tags: z.array(z.string()).optional(),
        brief_description: z.string().optional(),
        keywords: z.array(z.string()).optional(),
        enabled: z.boolean().optional(),
        load_mode: z.string().optional(),
        index_memberships: z.array(z.object({
          group_id: z.string(),
          detail: z.string(),
        }).passthrough()).optional(),
        materials: z.object({
          entries: z.array(z.object({
            asset_id: z.string(),
            name: z.string().optional(),
            description: z.string().optional(),
          }).passthrough()),
          cover_asset_id: z.string().optional(),
        }).passthrough().optional(),
      }).passthrough()).describe("要写入的条目列表"),
    },
  },
  ({ project, items }) => {
    const home = resolveHomeDir();
    const dir = resolveProjectDir(home, project);
    const res = upsertLoreItems(dir, items as LoreItem[]);
    return text(`新增 ${res.added.length} 条：${res.added.join(", ") || "无"}；更新 ${res.updated.length} 条${res.updated.length ? "：" + res.updated.join(", ") : ""}`);
  }
);

// ---------------------------------------------------------------- config

server.registerTool(
  "denova_read_config",
  {
    title: "读取配置(脱敏)",
    description: "读取 Denova 配置 config.toml（优先 stores/<store_dir>/config.toml，再兼容作品 .denova/config.toml，最后用户级）。所有 openai_api_key 等密钥一律脱敏，绝不返回明文密钥。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品") },
  },
  ({ project }) => {
    const home = resolveHomeDir();
    let selected: ReturnType<typeof resolveProject> | null = null;
    try {
      selected = resolveProject(home, project);
    } catch {
      selected = null;
    }
    const { text: cfg, scope } = readConfigRedacted(selected?.path ?? null, home, selected ? projectKey(selected) : undefined);
    return text(`配置作用域: ${scope}\n\n${cfg || "（未找到 config.toml）"}`);
  }
);

// ---------------------------------------------------------------- skills

server.registerTool(
  "denova_list_skills",
  {
    title: "列出 Skills（写作工作流）",
    description: "列出 Denova 内置与作品级写作 Skills（continue/outline/rewrite/lore/novel-heavy 等）。搜索项目 skills/、DataRoot/skills/ 与 ~/.agents/skills/，项目级优先。每个 Skill 定义了推荐的写作工作流与约定。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品") },
  },
  ({ project }) => {
    const home = resolveHomeDir();
    let dir: string | undefined;
    try {
      dir = resolveProjectDir(home, project);
    } catch {
      dir = undefined;
    }
    return json(listSkills(home, dir));
  }
);

server.registerTool(
  "denova_read_skill",
  {
    title: "读取某个 Skill 的完整指引",
    description: "读取指定写作 Skill 的 SKILL.md 完整内容，外部 agent 可按其中工作流规范操作 Denova 作品。",
    inputSchema: {
      skill: z.string().describe("Skill 目录名，例如 continue / outline / rewrite / lore / novel-heavy"),
      project: z.string().optional().describe("作品名；缺省用当前作品"),
    },
  },
  ({ skill, project }) => {
    const home = resolveHomeDir();
    let dir: string | undefined;
    try {
      dir = resolveProjectDir(home, project);
    } catch {
      dir = undefined;
    }
    const content = readSkill(home, skill, dir);
    if (!content) throw new Error(`找不到 Skill：${skill}`);
    return text(`# Skill: ${skill}\n\n${content}`);
  }
);

// ---------------------------------------------------------------- agent configs

server.registerTool(
  "denova_list_agent_configs",
  {
    title: "列出 Agent 配置文件",
    description: "列出 Denova agents/ 目录下所有用户可编辑的 Agent 配置（main/custom/subagents 三类），返回相对路径与脱敏后的内容。",
    inputSchema: {},
  },
  () => {
    const home = resolveHomeDir();
    return json(listAgentConfigs(home));
  }
);

server.registerTool(
  "denova_read_agent_config",
  {
    title: "读取单个 Agent 配置",
    description: "按分类与名称读取单个 Agent 配置文件的完整内容（已脱敏敏感字段）。",
    inputSchema: {
      kind: z.enum(["main", "custom", "subagents"]).describe("配置分类：main / custom / subagents"),
      name: z.string().describe("配置名称（不含 .toml 后缀），例如 writing"),
    },
  },
  ({ kind, name }) => {
    const home = resolveHomeDir();
    const entry = readAgentConfig(home, kind, name);
    if (!entry) throw new Error(`找不到 Agent 配置：${kind}/${name}.toml`);
    return text(`# ${entry.relPath}\n\n${entry.content}`);
  }
);

// ---------------------------------------------------------------- automations

server.registerTool(
  "denova_list_automations",
  {
    title: "列出自动化任务",
    description: "读取 Denova 自动化任务。项目作用域优先读取 stores/<store_dir>/automations/tasks.json，用户作用域读取 DataRoot/automations/tasks.json；兼容旧版作品 .denova/automations/tasks.json。",
    inputSchema: {
      project: z.string().optional().describe("作品名；项目作用域缺省用当前作品"),
      scope: z.enum(["project", "user"]).optional().describe("作用域；缺省 project"),
      include_archived: z.boolean().optional().describe("是否包含已归档任务；缺省 false"),
    },
  },
  ({ project, scope, include_archived }) => {
    const home = resolveHomeDir();
    const actualScope: AutomationScope = scope ?? "project";
    if (actualScope === "user") return json(listAutomations(home, "", "", "user", include_archived));
    const selected = resolveProject(home, project);
    return json(listAutomations(home, projectKey(selected), selected.path, actualScope, include_archived));
  }
);

server.registerTool(
  "denova_write_automations",
  {
    title: "写入自动化任务",
    description: "整体覆盖写入自动化任务列表。项目作用域写入 stores/<store_dir>/automations/tasks.json（v0.9 使用 { tasks: [...] } 信封），用户作用域写入 DataRoot/automations/tasks.json；兼容旧版作品路径。",
    inputSchema: {
      project: z.string().optional().describe("作品名；项目作用域缺省用当前作品"),
      scope: z.enum(["project", "user"]).optional().describe("作用域；缺省 project"),
      tasks: z.array(z.record(z.any())).describe("完整自动任务对象列表"),
    },
  },
  ({ project, scope, tasks }) => {
    const home = resolveHomeDir();
    const actualScope: AutomationScope = scope ?? "project";
    if (actualScope === "user") {
      writeAutomations(home, "", "", tasks, actualScope);
    } else {
      const selected = resolveProject(home, project);
      writeAutomations(home, projectKey(selected), selected.path, tasks, actualScope);
    }
    return text(`已写入${actualScope === "user" ? "用户级" : "项目级"}自动化任务`);
  }
);

// ---------------------------------------------------------------- project create

server.registerTool(
  "denova_create_project",
  {
    title: "新建作品/项目",
    description: "在 Denova 数据目录新建一个作品(book)。存在 projects.json 时登记 v5 注册表、创建 stores/<store_dir>/ 与 setting/lore/items.json(schema v3)；旧版 books.json 布局则创建 .denova/lore/items.json(schema v2)。自动创建章节、大纲目录与 CREATOR.md/ideas.md/progress.md，并设为当前作品。",
    inputSchema: { name: z.string().describe("新作品名称") },
  },
  ({ name }) => {
    const home = resolveHomeDir();
    const dir = createProject(home, name);
    return text(`已创建作品「${name}」\n目录: ${dir}`);
  }
);

// ---------------------------------------------------------------- versions

server.registerTool(
  "denova_list_versions",
  {
    title: "列出版本记录",
    description: "查看作品版本历史（最近 30 条）。v0.9 从 stores/<store_dir>/versions/repository 的 refs/denova/history 读取；旧版作品仍读取项目内 Git 仓库。",
    inputSchema: { project: z.string().optional().describe("作品名；缺省用当前作品") },
  },
  async ({ project }) => {
    const home = resolveHomeDir();
    const selected = resolveProject(home, project);
    return text(await listVersions(home, projectKey(selected), selected.path));
  }
);

server.registerTool(
  "denova_create_version",
  {
    title: "创建版本快照",
    description: "为作品创建版本快照。v0.9 通过本地 Denova API（默认 http://127.0.0.1:7789，可用 DENOVA_API_URL 覆盖）调用官方 snapshots 接口，确保 bare 版本仓库与 refs 语义正确；只有旧版 books.json 项目才回退到项目内 git add/commit。",
    inputSchema: {
      project: z.string().optional().describe("作品名；缺省用当前作品"),
      message: z.string().describe("版本说明/提交信息"),
    },
  },
  async ({ project, message }) => {
    const home = resolveHomeDir();
    const selected = resolveProject(home, project);
    return text(await createVersion(home, projectKey(selected), selected.path, message));
  }
);

// ------------------------------------------------------------------ startup

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  console.error("[denova-mcp] 启动失败:", e);
  process.exit(1);
});
