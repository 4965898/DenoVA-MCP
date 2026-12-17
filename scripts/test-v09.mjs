// Regression tests for Denova v0.9 on-disk layouts and snapshot API integration.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createServer } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildChapterRelPath,
  createProject,
  createVersion,
  currentBook,
  listAgentConfigs,
  listAutomations,
  listBooks,
  listChapters,
  listLoreItems,
  listLoreMaterials,
  listManuscript,
  listSkills,
  listVersions,
  readAgentConfig,
  readChapter,
  readConfigRedacted,
  readFileWithList,
  readSkill,
  queryLoreItems,
  resolveProject,
  resolveProjectFilePath,
  storeDirFor,
  upsertLoreItems,
  writeAutomations,
  writeChapter,
} from "../dist/denova.js";

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

async function testModernLayout() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "denova-mcp-v09-"));
  const name = "v09测试";
  let apiServer;
  try {
    writeJson(path.join(home, "projects.json"), {
      version: 5,
      current_book_id: null,
      projects: [],
    });

    const projectDir = createProject(home, name);
    assert.equal(currentBook(home), name);
    const registry = readJson(path.join(home, "projects.json"));
    assert.equal(registry.version, 5);
    assert.equal(registry.projects.length, 1);
    assert.equal(registry.projects[0].store_dir, name);
    assert.equal(registry.current_book_id, registry.projects[0].id);
    assert.ok(fs.existsSync(path.join(home, "stores", name)));
    writeJson(path.join(home, "books.json"), { current: "stale-legacy", books: [] });
    assert.equal(currentBook(home), name);
    assert.equal(resolveProject(home).name, name);
    assert.equal(resolveProject(home, projectDir).name, name);
    registry.current_book_id = null;
    writeJson(path.join(home, "projects.json"), registry);
    assert.equal(resolveProject(home).name, name);
    assert.equal(resolveProject(home, projectDir).storeDir, name);

    // Lore v3: preserve categories/assets/index_guide while upserting items.
    const loreFile = path.join(projectDir, "setting", "lore", "items.json");
    const lore = readJson(loreFile);
    assert.equal(lore.version, 3);
    assert.deepEqual(lore.categories.map((c) => c.id), ["character", "location", "faction", "item", "world"]);
    lore.assets.push({ id: "asset_1", path: "assets/lore/asset_1.png", original_name: "cover.png", mime_type: "image/png", size_bytes: 12, source: { kind: "import" } });
    lore.index_guide.intro_markdown = "保留这段索引说明";
    lore.index_guide.groups.push({ id: "主要角色", name: "主要角色", purpose: "", body_markdown: "", default_detail: "brief" });
    writeJson(loreFile, lore);
    upsertLoreItems(projectDir, [{
      id: "char_1",
      name: "角色",
      content: "正文",
      type: "character",
      keywords: ["主角"],
      index_memberships: [{ group_id: "主要角色", detail: "inherit" }],
      materials: { entries: [{ asset_id: "asset_1", name: "封面" }], cover_asset_id: "asset_1" },
    }]);
    upsertLoreItems(projectDir, [{ id: "rule_1", name: "规则", content: "自定义规则", type: "rule" }]);
    upsertLoreItems(projectDir, [{ id: "char_2", name: "角色二", content: "正文二", type: "character" }]);
    upsertLoreItems(projectDir, [{ id: "char_disabled", name: "停用角色", content: "不应返回", type: "character", enabled: false }]);
    const loreAfter = readJson(loreFile);
    assert.equal(loreAfter.version, 3);
    assert.equal(loreAfter.assets[0].id, "asset_1");
    assert.equal(loreAfter.index_guide.intro_markdown, "保留这段索引说明");
    assert.equal(listLoreItems(projectDir)[0].id, "char_1");
    assert.ok(loreAfter.categories.some((category) => category.id === "rule"));
    const loreQuery = queryLoreItems(projectDir, { keywords: ["主角"], detail: "full" });
    assert.equal(loreQuery.total, 1);
    assert.equal(loreQuery.items[0].content, "正文");
    assert.equal(queryLoreItems(projectDir, { types: ["character"], keywords: ["不存在"] }).total, 0);
    assert.equal(queryLoreItems(projectDir, { keywords: ["正文"] }).total, 2);
    assert.equal(queryLoreItems(projectDir, { keywords: ["missing", "主角"], match: "any" }).total, 1);
    assert.equal(queryLoreItems(projectDir, { keywords: ["主角", "missing"], match: "any" }).total, 1);
    assert.equal(queryLoreItems(projectDir, { keywords: ["", "missing"], match: "any" }).total, 0);
    const characterPage = queryLoreItems(projectDir, { types: ["character"], limit: 1 });
    assert.equal(characterPage.total, 2);
    assert.equal(characterPage.next_offset, 1);
    const exactWithMissing = queryLoreItems(projectDir, { ids: ["char_1", "missing"] });
    assert.deepEqual(exactWithMissing.missing_ids, ["missing"]);
    assert.equal(exactWithMissing.items.some((item) => item.id === "char_disabled"), false);
    assert.deepEqual(queryLoreItems(projectDir, { ids: ["char_2", "char_1"] }).items.map((item) => item.id), ["char_2", "char_1"]);
    assert.equal(queryLoreItems(projectDir, { names: ["角色二"] }).items[0].id, "char_2");
    assert.deepEqual(queryLoreItems(projectDir, { ids: ["char_disabled"] }).missing_ids, ["char_disabled"]);
    assert.equal(queryLoreItems(projectDir, { group_names: ["Character · Manual"] }).items[0].id, "char_2");
    assert.equal(queryLoreItems(projectDir, { types: ["character"], limit: 0 }).items.length, 2);
    assert.throws(() => queryLoreItems(projectDir, { types: ["missing-category"] }), /未知的 lore 分类/);
    assert.throws(() => queryLoreItems(projectDir, { load_modes: ["invalid"] }), /load_mode/);
    assert.equal(listLoreMaterials(projectDir, "char_1").materials[0].id, "asset_1");
    assert.equal(listLoreMaterials(projectDir, "char_1").materials[0].path, "assets/lore/asset_1.png");
    assert.throws(() => queryLoreItems(projectDir, { ids: ["char_1"], types: ["character"] }), /不能/);
    assert.throws(() => queryLoreItems(projectDir, { ids: ["char_1"], names: ["角色"] }), /不能同时/);
    assert.throws(() => upsertLoreItems(projectDir, [{ id: "bad_asset", name: "坏素材", content: "x", materials: { entries: [{ asset_id: "missing" }] } }]), /素材/);
    assert.throws(() => upsertLoreItems(projectDir, [{ id: "bad_name", name: "   ", content: "x", type: "character" }]), /name/);
    assert.throws(() => upsertLoreItems(projectDir, [{ id: "bad_duplicate_name", name: "角色", content: "x", type: "character" }]), /name 重复/);
    assert.throws(() => upsertLoreItems(projectDir, [{ id: "char_1!", name: "另一个", content: "x", type: "character" }]), /id 重复/);
    assert.throws(() => upsertLoreItems(projectDir, [{ id: "bad_type", name: "空类型", content: "x", type: "" }]), /分类/);

    // Project and user automations use the v0.9 envelope.
    writeAutomations(home, name, projectDir, [{ id: "task_1", enabled: true }]);
    const projectAutomations = readJson(path.join(home, "stores", name, "automations", "tasks.json"));
    assert.deepEqual(projectAutomations.tasks, [{ id: "task_1", enabled: true }]);
    assert.deepEqual(listAutomations(home, name, projectDir).tasks, projectAutomations.tasks);
    projectAutomations.tasks.push({ id: "task_archived", archived_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" });
    writeJson(path.join(home, "stores", name, "automations", "tasks.json"), projectAutomations);
    assert.deepEqual(listAutomations(home, name, projectDir).tasks.map((task) => task.id), ["task_1"]);
    assert.equal(listAutomations(home, name, projectDir, "project", true).tasks.length, 2);
    writeAutomations(home, "", "", [{ id: "user_task" }], "user");
    assert.deepEqual(readJson(path.join(home, "automations", "tasks.json")).tasks, [{ id: "user_task" }]);

    // Skills are discovered at the project root, not the legacy .denova path.
    const skillDir = path.join(projectDir, "skills", "continue");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: continue\ndescription: 继续写作\ncategory: writing\ncapabilities: [write, read]\nagent: main\n---\n\n先读进度。\n");
    const skills = listSkills(home, projectDir);
    assert.equal(skills.find((s) => s.name === "continue")?.scope, "project");
    assert.match(readSkill(home, "continue", projectDir), /先读进度/);
    const userSkillDir = path.join(home, "skills", "user-only");
    fs.mkdirSync(userSkillDir, { recursive: true });
    fs.writeFileSync(path.join(userSkillDir, "SKILL.md"), "---\nname: user-only\ndescription: user skill\n---\n");
    writeJson(path.join(projectDir, "skills", ".denova-library.json"), { disabled: { "user:user-only": true } });
    assert.equal(listSkills(home, projectDir).some((skill) => skill.name === "user-only"), true);
    writeJson(path.join(home, "skills", ".denova-library.json"), { disabled: { "user:user-only": true } });
    assert.equal(listSkills(home, projectDir).some((skill) => skill.name === "user-only"), false);
    assert.equal(readSkill(home, "user-only", projectDir), null);

    // Agent and workspace config reads must redact secrets.
    const agentFile = path.join(home, "agents", "main", "writing.toml");
    fs.mkdirSync(path.dirname(agentFile), { recursive: true });
    fs.writeFileSync(agentFile, 'schema_version = 2\napi_key = "sk-test-secret"\n');
    assert.doesNotMatch(listAgentConfigs(home)[0].content, /sk-test-secret/);
    assert.doesNotMatch(readAgentConfig(home, "main", "writing").content, /sk-test-secret/);
    const storeConfig = path.join(home, "stores", name, "config.toml");
    fs.writeFileSync(storeConfig, 'token = "store-secret"\n');
    const redactedConfig = readConfigRedacted(projectDir, home, name);
    assert.equal(redactedConfig.scope, "workspace");
    assert.doesNotMatch(redactedConfig.text, /store-secret/);

    // Volumes and sections are represented explicitly.
    fs.writeFileSync(path.join(projectDir, "chapters", ".structure.json"), JSON.stringify({ structure: "volumes" }));
    const volumePath = buildChapterRelPath(projectDir, { title: "第一章", body: "正文", volumeDir: "v00001-第一卷" });
    assert.equal(volumePath, "chapters/v00001-第一卷/ch00001-第一章.md");
    writeChapter(projectDir, volumePath, "正文");
    assert.equal(listManuscript(projectDir).structure, "volumes");
    const customVolumePath = "chapters/v00001-第一卷/自定义章.txt";
    writeChapter(projectDir, customVolumePath, "自定义正文");
    assert.ok(listChapters(projectDir).some((chapter) => chapter.relPath === customVolumePath));
    writeChapter(projectDir, customVolumePath, "更新后的自定义正文");
    assert.equal(readChapter(projectDir, customVolumePath).content, "更新后的自定义正文");
    const restartedVolumePath = "chapters/v00002-第二卷/ch00001-重新开始.md";
    writeChapter(projectDir, restartedVolumePath, "第二卷第一章");
    assert.equal(buildChapterRelPath(projectDir, { title: "续章", body: "x" }), "chapters/v00002-第二卷/ch00002-续章.md");
    fs.rmSync(path.join(projectDir, restartedVolumePath));
    fs.rmdirSync(path.join(projectDir, "chapters", "v00002-第二卷"));
    assert.throws(() => buildChapterRelPath(projectDir, { title: "越界", body: "x", volumeDir: ".." }), /无效的卷目录/);
    assert.throws(() => buildChapterRelPath(projectDir, { title: "点目录", body: "x", volumeDir: "." }), /无效的卷目录/);
    for (const order of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => buildChapterRelPath(projectDir, { title: "无效编号", body: "x", order }), /正整数/);
    }

    fs.rmSync(path.join(projectDir, volumePath));
    fs.rmSync(path.join(projectDir, customVolumePath));
    fs.writeFileSync(path.join(projectDir, "chapters", ".structure.json"), JSON.stringify({ structure: "sections" }));
    const sectionA = "chapters/v00001-第一卷/ch00001-第一章/s00001-开端.md";
    const sectionB = "chapters/v00001-第一卷/ch00001-第一章/s00002-转折.md";
    writeChapter(projectDir, sectionA, "开端正文。");
    writeChapter(projectDir, sectionB, "转折正文。");
    const sections = listChapters(projectDir).filter((c) => c.kind === "section");
    assert.equal(sections.length, 2);
    assert.equal(sections[0].chapterPath, "chapters/v00001-第一卷/ch00001-第一章");
    assert.equal(sections[0].ancestors.length, 2);
    const manuscript = listManuscript(projectDir);
    assert.equal(manuscript.prose_file_count, 2);
    assert.equal(manuscript.chapter_count, 1);
    assert.equal(readChapter(projectDir, sectionA).content, "开端正文。");
    const aggregated = readChapter(projectDir, "chapters/v00001-第一卷/ch00001-第一章");
    assert.equal(aggregated.aggregated, true);
    assert.equal(aggregated.sections.length, 2);
    assert.throws(() => buildChapterRelPath(projectDir, { title: "不允许自动命名", body: "x" }), /sections/);
    assert.throws(() => writeChapter(projectDir, "chapters/v00001-第一卷/ch00001-第一章.md", "x"), /sections/);
    assert.throws(() => writeChapter(projectDir, "notes/v00001-第一卷/ch00001-第一章/s00001-节.md", "x"), /章节路径/);
    assert.throws(() => writeChapter(projectDir, "chapters/v00001-第一卷/ch00001-第一章/s00001-节.md/extra.md", "x"), /sections/);

    // Version history reads the bare store repository and Denova refs.
    const repo = path.join(home, "stores", name, "versions", "repository");
    fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "--bare", repo]);
  assert.equal(await listVersions(home, name, projectDir), "暂无版本记录。");
  const tree = execFileSync("git", ["--git-dir", repo, "mktree"], { input: "" }).toString().trim();
    const commit = execFileSync("git", ["--git-dir", repo, "commit-tree", tree, "-m", "v0.9 fixture"], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Denova Test",
        GIT_AUTHOR_EMAIL: "denova@test.local",
        GIT_COMMITTER_NAME: "Denova Test",
        GIT_COMMITTER_EMAIL: "denova@test.local",
      },
    }).toString().trim();
    execFileSync("git", ["--git-dir", repo, "update-ref", "refs/denova/history", commit]);
    const currentOnly = execFileSync("git", ["--git-dir", repo, "commit-tree", tree, "-m", "restored baseline"], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Denova Test",
        GIT_AUTHOR_EMAIL: "denova@test.local",
        GIT_COMMITTER_NAME: "Denova Test",
        GIT_COMMITTER_EMAIL: "denova@test.local",
      },
    }).toString().trim();
    execFileSync("git", ["--git-dir", repo, "update-ref", "refs/denova/current", currentOnly]);
    const history = await listVersions(home, name, projectDir);
    assert.match(history, /v0\.9 fixture/);
    assert.doesNotMatch(history, /restored baseline/);

    // Snapshot creation uses Denova's API instead of mutating the bare repo.
    let requestPath;
    let requestBody;
    apiServer = createServer((req, res) => {
      requestPath = req.url;
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        requestBody = JSON.parse(body || "{}");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "snapshot via api" }));
      });
    });
    await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
    const address = apiServer.address();
    process.env.DENOVA_API_URL = `http://127.0.0.1:${address.port}`;
    assert.equal(await createVersion(home, name, projectDir, "MCP snapshot"), "snapshot via api");
    assert.equal(requestPath, `/api/projects/${registry.projects[0].id}/snapshots`);
    assert.deepEqual(requestBody, { message: "MCP snapshot" });
    await new Promise((resolve) => apiServer.close(resolve));
    apiServer = undefined;
    fs.mkdirSync(path.join(projectDir, ".git"), { recursive: true });
    assert.match(await createVersion(home, name, projectDir, "offline"), /不会直接改写 bare 版本仓库/);

    // Generic file access cannot escape the project root, including via junctions.
    assert.throws(() => readFileWithList(projectDir, "../outside.md"), /拒绝访问/);
    assert.throws(() => writeChapter(projectDir, "../outside.md", "x"), /章节路径|拒绝访问/);
    const outsideDir = path.join(home, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "outside");
    const junction = path.join(projectDir, "outside-link");
    fs.symlinkSync(outsideDir, junction, "junction");
    assert.throws(() => readFileWithList(projectDir, "outside-link/secret.txt"), /符号链接/);
    assert.throws(() => resolveProjectFilePath(projectDir, "outside-link/new.txt"), /符号链接/);

    console.log("Denova v0.9 layout regression tests passed.");
  } finally {
    if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function testLegacyLoreFallback() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "denova-mcp-legacy-"));
  try {
    const projectDir = path.join(home, "projects", "旧版");
    writeJson(path.join(projectDir, ".denova", "lore", "items.json"), {
      version: 2,
      items: [{ id: "char_old", name: "旧角色", content: "旧内容", type: "character", image: { image_path: "assets/lore/old.png", alt_text: "Cover" } }],
    });
    assert.equal(listLoreItems(projectDir)[0].id, "char_old");
    const legacyMaterials = listLoreMaterials(projectDir, "char_old");
    assert.equal(legacyMaterials.materials[0].id, "legacy:char_old:assets/lore/old.png");
    assert.equal(legacyMaterials.materials[0].path, "assets/lore/old.png");
    assert.equal(legacyMaterials.cover_asset_id, "legacy:char_old:assets/lore/old.png");
    upsertLoreItems(projectDir, [{ id: "char_old", name: "旧角色更新", content: "新内容", type: "character" }]);
    assert.equal(listLoreMaterials(projectDir, "char_old").materials[0].id, "legacy:char_old:assets/lore/old.png");
    upsertLoreItems(projectDir, [{ id: "char_new", name: "新角色", content: "新内容", type: "character" }]);
    upsertLoreItems(projectDir, [{ id: "char_empty", name: "空素材", content: "x", type: "character", image: { image_path: "assets/lore/stale.png" }, materials: { entries: [] } }]);
    assert.equal(listLoreMaterials(projectDir, "char_empty").materials.length, 0);
    assert.ok(fs.existsSync(path.join(projectDir, "setting", "lore", "items.json")));
    assert.ok(fs.existsSync(path.join(projectDir, ".denova", "lore", "items.json")));
    assert.equal(readJson(path.join(projectDir, "setting", "lore", "items.json")).version, 3);
    console.log("Legacy lore fallback regression test passed.");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function testProjectCreationNames() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "denova-mcp-names-"));
  let apiServer;
  try {
    writeJson(path.join(home, "projects.json"), { version: 5, current_book_id: null, projects: [] });
    fs.writeFileSync(path.join(home, "books.json"), "{ malformed legacy registry");
    fs.mkdirSync(path.join(home, "stores", "My-Book"), { recursive: true });
    const first = createProject(home, "My Book");
    const second = createProject(home, "my book");
    const third = createProject(home, "MY BOOK");
    const fourth = createProject(home, "My Book");
    const registry = readJson(path.join(home, "projects.json"));
    assert.deepEqual(registry.projects.map((project) => project.store_dir), ["My-Book-2", "my-book-3", "MY-BOOK-4", "My-Book-5"]);
    assert.equal(path.basename(first), "My-Book-2");
    assert.equal(path.basename(second), "my-book-3");
    assert.equal(path.basename(third), "MY-BOOK-4");
    assert.equal(path.basename(fourth), "My-Book-5");
    assert.ok(registry.projects.every((project) => Buffer.byteLength(project.store_dir, "utf-8") <= 128));
    const selected = resolveProject(home, fourth);
    assert.equal(selected.id, registry.projects[3].id);
    assert.equal(storeDirFor(home, selected.id), "My-Book-5");
    registry.projects.push({ id: "external-1", type: "book", name: "外部", store_dir: "External", location: { kind: "external", path: "/home/alice/book" } });
    writeJson(path.join(home, "projects.json"), registry);
    assert.equal(listBooks(home).find((project) => project.id === "external-1").path, "/home/alice/book");
    let requestPath;
    apiServer = createServer((req, res) => {
      requestPath = req.url;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "wrong-project-check" }));
    });
    await new Promise((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
    process.env.DENOVA_API_URL = `http://127.0.0.1:${apiServer.address().port}`;
    assert.equal(await createVersion(home, selected.id, selected.path, "duplicate name"), "wrong-project-check");
    assert.equal(requestPath, `/api/projects/${registry.projects[3].id}/snapshots`);
    console.log("Project/store naming regression tests passed.");
  } finally {
    if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function testLegacyDuplicateProject() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "denova-mcp-legacy-duplicate-"));
  try {
    writeJson(path.join(home, "books.json"), { current: "旧项目", books: [{ name: "旧项目", path: path.join(home, "projects", "旧项目") }] });
    assert.throws(() => createProject(home, "旧项目"), /已存在同名项目/);
    console.log("Legacy duplicate-project regression test passed.");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function testManuscriptEdgeCases() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "denova-mcp-manuscript-"));
  try {
    const projectDir = path.join(home, "projects", "Edge");
    fs.mkdirSync(path.join(projectDir, "chapters", "自定义卷", "空章"), { recursive: true });
    fs.writeFileSync(path.join(projectDir, "chapters", "自定义卷", "空章", ".keep"), "");
    fs.writeFileSync(path.join(projectDir, "chapters", ".hidden.md"), "hidden");
    fs.writeFileSync(path.join(projectDir, "chapters", ".structure.json"), JSON.stringify({ structure: "sections" }));
    const customSection = "chapters/自定义卷/自定义章/自定义节.md";
    writeChapter(projectDir, customSection, "自定义 section 正文");
    const manuscript = listManuscript(projectDir);
    assert.equal(manuscript.prose_file_count, 1);
    assert.equal(manuscript.chapter_count, 2);
    const chapters = listChapters(projectDir);
    assert.equal(chapters.length, 1);
    assert.equal(chapters[0].chapterPath, "chapters/自定义卷/自定义章");
    assert.equal(readChapter(projectDir, "chapters/自定义卷/自定义章").aggregated, true);
    fs.rmSync(path.join(projectDir, "chapters", ".structure.json"));
    assert.equal(listManuscript(projectDir).structure, "sections");
    fs.writeFileSync(path.join(projectDir, "chapters", ".structure.json"), JSON.stringify({ structure: "invalid" }));
    assert.throws(() => listManuscript(projectDir), /无效的 Denova 章节结构/);
    console.log("Manuscript edge-case regression tests passed.");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function testArchivedProjectResolution() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "denova-mcp-archived-"));
  try {
    writeJson(path.join(home, "projects.json"), {
      version: 5,
      current_book_id: "archived",
      projects: [
        { id: "archived", type: "book", name: "归档", store_dir: "Archived", location: { kind: "managed", path: "projects/Archived" }, archived_at: "2026-01-01T00:00:00Z" },
        { id: "active", type: "book", name: "活跃", store_dir: "Active", location: { kind: "managed", path: "projects/Active" } },
      ],
    });
    assert.equal(resolveProject(home).id, "active");
    assert.equal(resolveProject(home, "archived").id, "archived");
    const registry = readJson(path.join(home, "projects.json"));
    registry.projects[1].archived_at = "2026-01-02T00:00:00Z";
    writeJson(path.join(home, "projects.json"), registry);
    assert.throws(() => resolveProject(home), /均已归档/);
    console.log("Archived-project resolution regression test passed.");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function testSymlinkWriteGuards() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "denova-mcp-symlink-"));
  try {
    const projectDir = path.join(home, "projects", "Linked");
    const outsideDir = path.join(home, "outside");
    fs.mkdirSync(path.join(projectDir, "chapters"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(projectDir, "setting"), "junction");
    assert.throws(() => resolveProjectFilePath(projectDir, "setting/progress.md"), /符号链接/);
    assert.throws(() => resolveProjectFilePath(projectDir, "setting/character-states.md"), /符号链接/);
    assert.throws(() => upsertLoreItems(projectDir, [{ id: "char_1", name: "角色", content: "x", type: "character" }]), /符号链接/);
    const outsideSkills = path.join(home, "outside-skills");
    fs.mkdirSync(path.join(outsideSkills, "evil"), { recursive: true });
    fs.writeFileSync(path.join(outsideSkills, "evil", "SKILL.md"), "outside skill");
    fs.symlinkSync(outsideSkills, path.join(projectDir, "skills"), "junction");
    assert.equal(listSkills(home, projectDir).some((skill) => skill.name === "evil"), false);
    assert.throws(() => readSkill(home, "evil", projectDir), /符号链接/);
    console.log("Symlink write-guard regression tests passed.");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function testProjectCreationGuards() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "denova-mcp-create-guards-"));
  try {
    writeJson(path.join(home, "projects.json"), { version: 5, current_book_id: null, projects: [] });
    assert.throws(() => createProject(home, "///"), /清理后不能为空/);
    writeJson(path.join(home, "projects.json"), { version: 6, current_book_id: null, projects: [] });
    assert.throws(() => createProject(home, "Future"), /不支持的 projects.json 版本/);
    assert.equal(readJson(path.join(home, "projects.json")).version, 6);
    console.log("Project creation guard regression tests passed.");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

await testModernLayout();
testLegacyLoreFallback();
await testProjectCreationNames();
testLegacyDuplicateProject();
testManuscriptEdgeCases();
testArchivedProjectResolution();
testSymlinkWriteGuards();
testProjectCreationGuards();
