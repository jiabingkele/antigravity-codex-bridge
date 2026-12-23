import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { setTimeout as delay } from "node:timers/promises";
import { createActivityWatchdog, createWorkspaceMonitor, sampleProcessTree, stderrProgressKey } from "../server/codex-activity.mjs";
import {
  buildCodexEnvironment,
  diagnoseCodexLaunch,
  findStoreCodex,
  localCodexCandidates,
  storeCodexCandidates,
  syncLoopbackProxyEnv,
} from "../server/codex-cli.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_PATH = path.join(REPO_ROOT, "server", "codex-mcp-server.mjs");
const isWindows = process.platform === "win32";

function testDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-bridge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExecutable(file, content = "") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
  return file;
}

test("子进程 PATH 保留原有绝对目录并补齐 Node.js 和全局安装位置", () => {
  const root = path.resolve(os.tmpdir(), "Codex 环境");
  const nodeDir = path.join(root, "Node.js");
  const bin = path.join(root, "旧 PATH");
  const npm = path.join(root, "npm-prefix");
  const roaming = path.join(root, "Roaming");
  const local = path.join(root, "Local");
  const env = {
    [isWindows ? "Path" : "PATH"]: [`"${bin}"`, isWindows ? bin.toUpperCase() : bin, "", "."].join(path.delimiter),
    ProgramFiles: path.join(root, "Program Files"),
    NPM_CONFIG_PREFIX: npm,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    CODEX_HOME: path.join(root, "codex-home"),
  };
  const patched = buildCodexEnvironment(env, path.join(nodeDir, isWindows ? "node.exe" : "node"), root);
  const dirs = patched.PATH.split(path.delimiter);
  assert.deepEqual(dirs.slice(0, 2), [nodeDir, bin]);
  assert.equal(dirs.length, new Set(dirs.map((dir) => isWindows ? dir.toLowerCase() : dir)).size);
  assert.ok(dirs.every((dir) => path.isAbsolute(dir)));
  assert.equal(patched.CODEX_HOME, env.CODEX_HOME);
  if (isWindows) {
    assert.equal("Path" in patched, false);
    assert.ok(dirs.includes(npm));
    assert.ok(dirs.includes(path.join(roaming, "npm")));
    assert.ok(dirs.includes(path.join(local, "Microsoft", "WindowsApps")));
    assert.ok(dirs.includes(path.join(env.ProgramFiles, "nodejs")));
    assert.ok("Path" in env);
  } else {
    assert.ok(dirs.includes(path.join(npm, "bin")));
    assert.ok(dirs.includes(path.join(root, ".local", "bin")));
  }
});

test("优先解析 npm 平台包原生文件并兼容旧版 vendor 目录", (t) => {
  const cpu = { x64: "x86_64", arm64: "aarch64" }[process.arch];
  const abi = { win32: "pc-windows-msvc", darwin: "apple-darwin", linux: "unknown-linux-musl" }[process.platform];
  if (!cpu || !abi) return t.skip("当前平台没有对应的 Codex npm 平台包");
  const root = testDirectory(t);
  const bin = isWindows ? root : path.join(root, "bin");
  const modules = path.join(root, ...(isWindows ? [] : ["lib"]), "node_modules", "@openai");
  const executable = isWindows ? "codex.exe" : "codex";
  const launcher = writeExecutable(path.join(bin, isWindows ? "codex.cmd" : "codex"));
  const platformPackage = `codex-${process.platform}-${process.arch}`;
  const vendorPath = ["vendor", `${cpu}-${abi}`];
  const nested = writeExecutable(path.join(modules, "codex", "node_modules", "@openai", platformPackage, ...vendorPath, "bin", executable));
  const hoisted = writeExecutable(path.join(modules, platformPackage, ...vendorPath, "bin", executable));
  const legacy = writeExecutable(path.join(modules, "codex", ...vendorPath, "codex", executable));
  assert.deepEqual([...localCodexCandidates({ PATH: bin })], [nested, hoisted, legacy, launcher]);
  fs.unlinkSync(nested);
  fs.unlinkSync(hoisted);
  assert.deepEqual([...localCodexCandidates({ PATH: bin })], [legacy, launcher]);
});

function storeFixture(root, version, arch = process.arch) {
  const dir = path.join(root, `OpenAI.Codex_${version}_${arch}__publisher`);
  const binary = writeExecutable(path.join(dir, "app", "resources", "codex.exe"));
  return { dir, binary };
}

test("商店安装路径按数字版本排序并跳过其他架构、资源包和缺失文件", (t) => {
  const root = testDirectory(t);
  const old = storeFixture(root, "26.9.200.0");
  const latest = storeFixture(root, "26.10.2.0");
  const otherArch = storeFixture(root, "27.0.0.0", "unsupported");
  const resource = path.join(root, `OpenAI.Codex_28.0.0.0_${process.arch}_resource_publisher`);
  writeExecutable(path.join(resource, "app", "resources", "codex.exe"));
  const missing = path.join(root, `OpenAI.Codex_29.0.0.0_${process.arch}__publisher`);
  fs.mkdirSync(path.join(missing, "app", "resources", "codex.exe"), { recursive: true });
  assert.deepEqual(
    storeCodexCandidates([old.dir, otherArch.dir, missing, latest.dir, resource, latest.dir]),
    [latest.binary, old.binary],
  );
});

test("Windows AppX 查询失败后仍会跨 Program Files 目录查找最新商店版", { skip: !isWindows }, async (t) => {
  const root = testDirectory(t);
  const programFiles = path.join(root, "Program Files");
  const programFiles64 = path.join(root, "Program Files 64");
  const old = storeFixture(path.join(programFiles, "WindowsApps"), "26.9.0.0");
  const latest = storeFixture(path.join(programFiles64, "WindowsApps"), "26.10.0.0");
  const env = { SystemRoot: path.join(root, "不存在的 Windows"), ProgramFiles: programFiles, ProgramW6432: programFiles64 };
  const discovered = [];
  for await (const binary of findStoreCodex(env, 500)) discovered.push(binary);
  assert.deepEqual(discovered, [latest.binary, old.binary]);
});

test("启动诊断区分 CLI 缺失与工作目录消失", (t) => {
  const missingCli = diagnoseCodexLaunch("codex", { error: { code: "ENOENT" } });
  assert.equal(missingCli.type, "missing_dependency");
  assert.match(missingCli.hint, /npm install -g @openai\/codex/);
  const missingCwd = diagnoseCodexLaunch("codex", {
    error: { code: "ENOENT" }, cwd: path.join(testDirectory(t), "missing"),
  });
  assert.equal(missingCwd.type, "execution_error");
  assert.match(missingCwd.detail, /任务工作目录已不存在/);
});

test("Windows 启动诊断识别英文和非 UTF-8 的 node 未找到提示", { skip: !isWindows }, () => {
  for (const stderr of [
    `'"node"' is not recognized as an internal or external command,\r\noperable program or batch file.`,
    Buffer.from([0x27, 0x22, 0x6e, 0x6f, 0x64, 0x65, 0x22, 0x27, 0x20, 0xb2, 0xbb, 0xca, 0xc7]).toString("utf8"),
  ]) {
    const blocker = diagnoseCodexLaunch("codex.cmd", { stderr });
    assert.equal(blocker.type, "missing_dependency");
    assert.match(blocker.detail, /找不到 Node\.js/);
    assert.match(blocker.hint, /重新派发任务/);
    assert.equal(diagnoseCodexLaunch("codex.exe", { stderr }), null);
  }
});

function createConsoleHarness() {
  const source = fs.readFileSync(path.join(REPO_ROOT, "ui", "src", "app.js"), "utf8")
    .replace(/^import\s+[\s\S]*?;\r?\n/gm, "");
  const listeners = new Map();
  const inputs = new Map();
  const calls = [];
  const tasks = ["task-1", "task-2"].map((id) => ({ id, title: id, status: "done" }));
  const responses = {
    app_get_dashboard: () => ({ ok: true, tasks, generated_at: "初始时间" }),
    app_get_task_detail: ({ task_id }) => ({ ok: true, task: tasks.find((task) => task.id === task_id) }),
  };
  const newScrollArea = () => ({ scrollTop: 0, scrollLeft: 0 });
  let html = "";
  let renders = 0;
  let scrollAreas = new Map();
  const root = {
    get innerHTML() {
      return html;
    },
    set innerHTML(value) {
      html = value;
      renders++;
      scrollAreas = new Map();
      inputs.clear();
      document.activeElement = null;
      Object.assign(document.documentElement, newScrollArea());
      Object.assign(document.body, newScrollArea());
      for (const [, name] of html.matchAll(/class="(task-list|tabs|detail-body|code-box|modal)"/g)) {
        const selector = `.${name}`;
        if (!scrollAreas.has(selector)) scrollAreas.set(selector, []);
        scrollAreas.get(selector).push(newScrollArea());
      }
      for (const [, id] of html.matchAll(/<(?:input|textarea|select) id="([^"]+)"/g)) {
        inputs.set(id, {
          id,
          value: "",
          matches: (selector) => selector === "input[id], textarea[id], select[id]",
          focus: () => { document.activeElement = inputs.get(id); },
          setSelectionRange(start, end, direction) {
            Object.assign(this, { selectionStart: start, selectionEnd: end, selectionDirection: direction });
          },
        });
      }
    },
    querySelectorAll: (selector) => scrollAreas.get(selector) ?? [],
  };
  const document = {
    documentElement: newScrollArea(),
    body: newScrollArea(),
    getElementById: (id) => id === "app" ? root : inputs.get(id),
    addEventListener: (event, listener) => listeners.set(event, listener),
  };
  const consoleApp = runInNewContext(`${source}\n({ uiState, render, refreshDashboard, refreshSelectedDetail });`, {
    App: class {
      connect() {
        return new Promise(() => {});
      }
      async callServerTool({ name, arguments: args }) {
        calls.push({ name, args });
        return { structuredContent: await responses[name](args) };
      }
    },
    document,
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  Object.assign(consoleApp.uiState, {
    dashboard: responses.app_get_dashboard(),
    selectedTaskId: tasks[0].id,
    taskDetail: responses.app_get_task_detail({ task_id: tasks[0].id }),
    activeTab: "files",
    caps: { serverTools: true },
  });
  consoleApp.render();

  return {
    ...consoleApp, root, document, inputs, calls, responses,
    get renders() { return renders; },
    click(action, { backdrop = false, ...dataset } = {}) {
      return listeners.get("click")({
        target: {
          matches: (selector) => backdrop && selector === '[data-modal-backdrop="true"]',
          closest: (selector) => action && selector === "[data-action]" ? { dataset: { action, ...dataset } } : null,
        },
      });
    },
    press: (key) => listeners.get("keydown")({ key }),
    input: (target) => listeners.get("input")({ target }),
  };
}

test("控制台弹窗支持关闭和提交，静默刷新保留表单", async () => {
  const ui = createConsoleHarness();
  for (const modal of ["settings", "dispatch"]) {
    await ui.click(`open-${modal}`);
    assert.match(ui.root.innerHTML, /class="modal-backdrop" data-modal-backdrop="true">\s*<div class="modal">/);
    assert.equal((ui.root.innerHTML.match(/data-action="close-modal"/g) || []).length, 2);
    await ui.click(null);
    ui.press("Enter");
    assert.equal(ui.uiState.modal, modal);
    await ui.click("close-modal");
    assert.equal(ui.uiState.modal, null);
  }
  await ui.click("open-settings");
  await ui.click(null, { backdrop: true });
  assert.equal(ui.uiState.modal, null);

  await ui.click("open-dispatch");
  const draft = ui.inputs.get("dispTask");
  draft.value = "待提交的任务";
  const beforePoll = ui.renders;
  const dashboard = { ...ui.uiState.dashboard, scheduler: { max_concurrency: 5 } };
  const detail = { ...ui.uiState.taskDetail, task: { ...ui.uiState.taskDetail.task, title: "最新任务详情" } };
  ui.responses.app_get_dashboard = () => dashboard;
  ui.responses.app_get_task_detail = () => detail;
  await ui.refreshDashboard(true);
  assert.equal(ui.renders, beforePoll);
  assert.equal(ui.inputs.get("dispTask"), draft);
  assert.equal(draft.value, "待提交的任务");
  assert.equal(ui.uiState.dashboard, dashboard);
  assert.equal(ui.uiState.taskDetail, detail);
  ui.press("Escape");
  assert.equal(ui.uiState.modal, null);
  assert.equal(ui.renders, beforePoll + 1);
  assert.match(ui.root.innerHTML, /最新任务详情/);
  assert.doesNotMatch(ui.root.innerHTML, /class="modal-backdrop"/);

  await ui.click("open-dispatch");
  ui.inputs.get("dispCwd").value = REPO_ROOT;
  ui.inputs.get("dispTask").value = "验证派发";
  ui.responses.app_dispatch_task = () => ({ ok: true, task_id: detail.task.id, status: "queued" });
  await ui.click("submit-dispatch");
  assert.equal(ui.uiState.modal, null);
  assert.equal(ui.calls.find(({ name }) => name === "app_dispatch_task").args.task, "验证派发");

  await ui.click("open-settings");
  ui.inputs.get("setMaxConc").value = "5";
  ui.inputs.get("setStallSec").value = "120";
  ui.inputs.get("setHardSec").value = "600";
  ui.inputs.get("setAutoRec").checked = true;
  ui.responses.app_update_scheduler = () => ({ ok: true });
  await ui.click("submit-settings");
  assert.equal(ui.uiState.modal, null);
  assert.equal(ui.calls.find(({ name }) => name === "app_update_scheduler").args.max_concurrency, 5);

  await ui.click("open-settings");
  ui.responses.app_clear_finished = () => ({ ok: true, removed: 2 });
  await ui.click("clear-finished");
  assert.equal(ui.uiState.modal, null);
  assert.ok(ui.calls.some(({ name }) => name === "app_clear_finished"));
  assert.match(ui.root.innerHTML, /已清理 2 条/);
});

test("控制台轮询仅渲染变更并保留滚动、焦点和选区", async () => {
  const ui = createConsoleHarness();
  const selectors = [".task-list", ".tabs", ".detail-body", ".code-box", ".modal"];
  const areas = () => [
    ui.document.documentElement,
    ui.document.body,
    ...selectors.flatMap((selector) => ui.root.querySelectorAll(selector)),
  ];
  const positions = (elements) => elements.map(({ scrollTop, scrollLeft }) => [scrollTop, scrollLeft]);
  const scroll = () => areas().forEach((area, index) => {
    area.scrollTop = 30 + index;
    area.scrollLeft = 10 + index;
  });
  scroll();
  const initialPositions = positions(areas());
  assert.equal(ui.root.querySelectorAll(".code-box").length, 2);
  const search = ui.inputs.get("taskSearchInput");
  search.focus();
  search.setSelectionRange(1, 3, "backward");

  const beforePoll = ui.renders;
  const dashboard = { ...ui.uiState.dashboard, generated_at: "刷新时间" };
  ui.responses.app_get_dashboard = () => dashboard;
  await ui.refreshDashboard(true);
  assert.equal(ui.renders, beforePoll);
  assert.equal(ui.inputs.get("taskSearchInput"), search);

  ui.responses.app_get_dashboard = () => ({ ...dashboard, scheduler: { max_concurrency: 4 } });
  await ui.refreshDashboard(true);
  assert.equal(ui.renders, beforePoll + 1);
  assert.deepEqual(positions(areas()), initialPositions);
  const focused = ui.inputs.get("taskSearchInput");
  assert.notEqual(focused, search);
  assert.equal(ui.document.activeElement, focused);
  assert.deepEqual([focused.selectionStart, focused.selectionEnd, focused.selectionDirection], [1, 3, "backward"]);
  focused.value = "task";
  ui.input(focused);
  assert.equal(ui.document.activeElement.selectionStart, 1);
  assert.equal(ui.document.activeElement.selectionEnd, 3);

  const beforeDetail = ui.renders;
  const getDetail = ui.responses.app_get_task_detail;
  ui.responses.app_get_task_detail = (args) => ({ ...getDetail(args), log_tail: "新日志" });
  await ui.refreshDashboard(true);
  assert.equal(ui.renders, beforeDetail + 1);
  assert.deepEqual(positions(areas()), initialPositions);

  let finishPoll;
  ui.responses.app_get_dashboard = () => new Promise((resolve) => { finishPoll = resolve; });
  const pendingPoll = ui.refreshDashboard(true);
  await ui.click("open-settings");
  scroll();
  const modalPositions = positions(areas());
  ui.render();
  assert.deepEqual(positions(areas()), modalPositions);
  await ui.click("close-modal");
  assert.match(ui.root.innerHTML, /data-action="refresh-all"\s*>/);
  const afterClose = ui.renders;
  finishPoll({ ...ui.uiState.dashboard, generated_at: "下一次刷新时间" });
  await pendingPoll;
  assert.equal(ui.renders, afterClose);

  await ui.click("switch-tab", { val: "logs" });
  assert.deepEqual(positions(areas()).slice(0, 4), initialPositions.slice(0, 4));
  assert.deepEqual(positions(ui.root.querySelectorAll(".detail-body")), [[0, 0]]);
  assert.deepEqual(positions(ui.root.querySelectorAll(".code-box")), [[0, 0]]);
  scroll();
  await ui.click("select-task", { id: "task-2" });
  assert.deepEqual(positions(areas()).slice(0, 3), initialPositions.slice(0, 3));
  assert.deepEqual(positions(ui.root.querySelectorAll(".detail-body")), [[0, 0]]);
  assert.deepEqual(positions(ui.root.querySelectorAll(".code-box")), [[0, 0]]);
});

function createMockCodex(tmpDir, { discoverable = false } = {}) {
  const mockJsPath = path.join(tmpDir, "mock-codex.mjs");
  const mockScript = `
import fs from "node:fs";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 0.179.0-mock");
  process.exit(0);
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdinText = Buffer.concat(chunks).toString("utf8");

const outIdx = args.indexOf("-o");
const outPath = outIdx !== -1 ? args[outIdx + 1] : null;
const schemaIdx = args.indexOf("--output-schema");
const schemaPath = schemaIdx !== -1 ? args[schemaIdx + 1] : null;

if (stdinText.includes("HARD_TIMEOUT_PROBE")) {
  const source = "setInterval(() => require('node:fs').appendFileSync('heartbeat.txt', 'x'), 40)";
  spawn(process.execPath, ["-e", source], { stdio: "inherit" });
  setInterval(() => console.error("正在执行步骤 " + Date.now()), 100);
}

if (stdinText.includes("SHORT_WAIT")) {
  await new Promise((r) => setTimeout(r, 1300));
}

if (stdinText.includes("WATCHDOG_NOISE") || stdinText.includes("WATCHDOG_LOGS") || stdinText.includes("WATCHDOG_FILES")) {
  const noise = stdinText.includes("WATCHDOG_NOISE");
  for (let step = 0; step < 20; step++) {
    if (noise) {
      console.error("WARNING: proceeding, even though we could not create PATH aliases: access denied " + step);
      console.error(new Date().toISOString() + " WARN codex_analytics::client: telemetry export failed " + step);
      console.log(JSON.stringify({ type: "analytics.heartbeat", step }));
      console.log("This is not a JSONL protocol event " + step);
    } else if (stdinText.includes("WATCHDOG_LOGS")) {
      if (step < 10) console.log(JSON.stringify({ type: "item.completed", item: { id: "step-" + step, type: "reasoning" } }));
      else console.error("正在执行验证步骤 " + step);
    } else {
      fs.writeFileSync("progress.txt", String(step));
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  process.exit(0);
}

if (stdinText.includes("SLEEP_LONG")) {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-sleep-1" }));
  await new Promise((r) => setTimeout(r, 8000));
  process.exit(0);
}

if (stdinText.includes("RATE_LIMIT_TRIGGER")) {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-429-1" }));
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "HTTP 429 Too Many Requests: rate limit exceeded" } }));
  process.exit(1);
}

const isResume = args[0] === "exec" && args[1] === "resume";
const isReviewSubcommand = args[0] === "exec" && args[1] === "review";
const isReview = isReviewSubcommand || Boolean(schemaPath && schemaPath.endsWith("codex-review.schema.json"));

if (isReviewSubcommand && args.includes("--output-schema")) {
  console.error("Error: --output-schema is not supported with \`codex exec review\`. Use \`codex exec --output-schema\` with a review prompt instead.");
  process.exit(1);
}

if ((isResume || isReviewSubcommand) && (args.includes("-C") || args.includes("-s"))) {
  console.error("Invalid flag passed to resume/review: " + JSON.stringify(args));
  process.exit(2);
}

console.error("WARNING: proceeding, even though we could not create PATH aliases: access denied");
console.error("Noisy progress line that must NOT enter Antigravity context");

const threadId = isReview ? "thread-review-456" : "thread-shared-123";
console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));
console.log(JSON.stringify({ type: "item.started", item: { type: "command_execution" } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", output: "HUGE_NOISY_LOG_LINE" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: isResume ? 850 : 200, output_tokens: 60 } }));

if (outPath) {
  let payload;
  if (isReview) {
    payload = {
      verdict: "changes_requested",
      issues: [
        {
          severity: "high",
          file: "src/app.js",
          line: 12,
          problem: "Null dereference on empty input",
          fix: "Guard input before property access"
        }
      ],
      summary: "1 high-severity null guard missing."
    };
  } else {
    payload = {
      status: "done",
      changed_files: ["src/demo.js"],
      summary: [isResume ? "Fixed edge case on resumed session" : "Implemented requested change"],
      checks: [{ command: "npm test", passed: true, note: "5 passed" }],
      blockers: []
    };
  }
  fs.writeFileSync(outPath, JSON.stringify(payload), "utf8");
}

if (process.env.MOCK_CAPTURE_FILE) {
  fs.writeFileSync(
    process.env.MOCK_CAPTURE_FILE,
    JSON.stringify({ args, stdinText, schemaExists: Boolean(schemaPath && fs.existsSync(schemaPath)) }),
    "utf8"
  );
}
`;
  fs.writeFileSync(mockJsPath, mockScript, "utf8");

  return isWindows
    ? writeExecutable(path.join(tmpDir, discoverable ? "codex.cmd" : "mock-codex.cmd"), '@echo off\r\n"node" "%~dp0mock-codex.mjs" %*\r\n')
    : writeExecutable(path.join(tmpDir, discoverable ? "codex" : "mock-codex.sh"), `#!/bin/sh\nexec node "${mockJsPath}" "$@"\n`);
}

class McpTestClient {
  constructor(env) {
    this.child = spawn(process.execPath, [SERVER_PATH], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    this.nextId = 1;
    this.pending = new Map();
    this.rl = readline.createInterface({ input: this.child.stdout });
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async close() {
    this.rl.close();
    this.child.stdin.end();
    await new Promise((r) => this.child.on("close", r));
  }
}

function isolatedServerEnv(tmpDir, env = {}) {
  return {
    CODEX_BIN: "",
    CODEX_BRIDGE_DATA_DIR: path.join(tmpDir, "data"),
    PATH: "",
    APPDATA: path.join(tmpDir, "Roaming"),
    LOCALAPPDATA: path.join(tmpDir, "Local"),
    NPM_CONFIG_PREFIX: "",
    npm_config_prefix: "",
    ...env,
  };
}

function selfTest(env) {
  const result = spawnSync(process.execPath, [SERVER_PATH, "--self-test"], {
    env: { ...process.env, ...env }, encoding: "utf8", timeout: 10000,
  });
  assert.equal(result.error, undefined);
  return { status: result.status, report: JSON.parse(result.stdout) };
}

function callTool(client, name, args = {}) {
  return client.request("tools/call", { name, arguments: args });
}

async function toolData(client, name, args) {
  return (await callTool(client, name, args)).result.structuredContent;
}

test("有效 JSONL、stderr 和真实文件修改维持活性，只有噪声的任务触发熔断", { timeout: 115_000 }, async (t) => {
  const root = testDirectory(t);
  const client = new McpTestClient({ CODEX_BIN: createMockCodex(root), CODEX_BRIDGE_DATA_DIR: path.join(root, "data") });
  try {
    await toolData(client, "app_update_scheduler", { max_concurrency: 3, default_timeout_seconds: 0 });
    const tasks = await Promise.all(["NOISE", "LOGS", "FILES"].map(async (mode) => {
      const cwd = path.join(root, mode);
      fs.mkdirSync(cwd);
      return await toolData(client, "codex_run", {
        cwd, task: `WATCHDOG_${mode}`, stall_timeout_seconds: 60, include_diff_stat: false, background: true,
      });
    }));
    const [noiseId, logsId, filesId] = tasks.map((task) => task.task_id);
    let sawEffectiveEvent = false;
    let sawEffectiveStderr = false;
    let statuses;
    const deadline = Date.now() + 100_000;
    do {
      await delay(1000);
      statuses = await Promise.all(tasks.map(({ task_id }) => toolData(client, "codex_status", { task_id })));
      const logs = statuses[1];
      sawEffectiveEvent ||= logs.activity_signal === "stdout_event";
      sawEffectiveStderr ||= logs.activity_signal === "stderr_progress";
    } while (Date.now() < deadline && statuses.some(({ status }) => status === "running" || status === "queued"));

    const [noise, logs, files] = statuses;
    assert.ok(sawEffectiveEvent);
    assert.ok(sawEffectiveStderr);
    assert.equal(noise.blocker?.type, "stalled", JSON.stringify(noise));
    assert.match(noise.stall_reason, /连续 [7-9]\d 秒无有效日志且无工作区文件修改，当前阶段为 starting/);
    assert.equal(noise.blocker.detail, noise.stall_reason);
    assert.equal(noise.last_log_activity_at, null);
    assert.equal(noise.last_file_activity_at, null);
    assert.equal(noise.activity_signal, "started");
    assert.equal(logs.status, "done");
    assert.ok(logs.duration_sec > 70);
    assert.equal(logs.last_activity_at, logs.last_log_activity_at);
    assert.equal(files.status, "done");
    assert.ok(files.duration_sec > 70);
    assert.equal(files.last_log_activity_at, null);
    assert.equal(files.activity_signal, "workspace_file");
    assert.ok(files.last_file_activity_at);
    assert.equal(files.last_activity_at, files.last_file_activity_at);

    const dashboard = await toolData(client, "app_get_dashboard");
    const summaries = new Map(dashboard.tasks.map((task) => [task.id, task]));
    assert.equal(summaries.get(logsId).last_log_activity_at, logs.last_log_activity_at);
    assert.equal(summaries.get(filesId).last_file_activity_at, files.last_file_activity_at);
    assert.equal(summaries.get(noiseId).stall_reason, noise.stall_reason);
    const detail = await toolData(client, "app_get_task_detail", { task_id: noiseId });
    assert.equal(detail.task.stall_reason, noise.stall_reason);
    assert.ok(Date.parse(detail.task.finished_at) > Date.parse(detail.task.last_activity_at));
    assert.match(detail.log_tail, /codex_analytics/);
  } finally {
    await client.close();
  }
});

test("总时长默认关闭，显式正数可强制结束活跃任务和子进程，任务可覆盖为零", async (t) => {
  const root = testDirectory(t);
  const env = isolatedServerEnv(root, {
    CODEX_BIN: createMockCodex(root), CODEX_BRIDGE_TIMEOUT_SEC: "", CODEX_BRIDGE_STALL_TIMEOUT_SEC: "",
  });
  const client = new McpTestClient(env);
  try {
    const dashboard = await toolData(client, "app_get_dashboard");
    assert.equal(dashboard.scheduler.default_timeout_seconds, 0);
    assert.equal(dashboard.scheduler.stall_timeout_seconds, 600);
    const { result } = await client.request("tools/list", {});
    const schemas = new Map(result.tools.map((tool) => [tool.name, tool.inputSchema.properties]));
    for (const name of ["codex_run", "codex_resume", "codex_review", "app_dispatch_task", "app_resume_task"]) {
      assert.equal(schemas.get(name).timeout_seconds.minimum, 0);
      assert.equal(schemas.get(name).stall_timeout_seconds.minimum, 60);
      assert.equal(schemas.get(name).stall_timeout_seconds.maximum, 3600);
    }
    assert.equal(schemas.get("app_update_scheduler").default_timeout_seconds.minimum, 0);
    const invalid = await toolData(client, "app_update_scheduler", { default_timeout_seconds: -1, stall_timeout_seconds: 3600 });
    assert.equal(invalid.ok, false);
    assert.equal((await toolData(client, "codex_status")).scheduler.stall_timeout_seconds, 600);

    const run = { cwd: root, include_diff_stat: false };
    assert.equal((await toolData(client, "codex_run", { ...run, task: "SHORT_WAIT" })).status, "done");
    const settings = await toolData(client, "app_update_scheduler", { default_timeout_seconds: 1, stall_timeout_seconds: 3600 });
    assert.equal(settings.settings.default_timeout_seconds, 1);
    assert.equal(settings.settings.stall_timeout_seconds, 3600);
    const timedOut = await toolData(client, "codex_run", { ...run, task: "HARD_TIMEOUT_PROBE" });
    assert.equal(timedOut.blocker?.type, "timeout", JSON.stringify(timedOut));
    assert.equal(timedOut.activity_signal, "stderr_progress");
    assert.equal(timedOut.stall_reason, null);
    const heartbeat = path.join(root, "heartbeat.txt");
    const count = fs.statSync(heartbeat).size;
    assert.ok(count > 0);
    await delay(180);
    assert.equal(fs.statSync(heartbeat).size, count);
    assert.equal((await toolData(client, "codex_run", { ...run, task: "SHORT_WAIT", timeout_seconds: 0 })).status, "done");
    const review = await toolData(client, "codex_review", { cwd: root, instructions: "SHORT_WAIT" });
    assert.equal(review.blocker?.type, "timeout");
    const resumed = await toolData(client, "codex_resume", {
      cwd: root, session_id: "thread-shared-123", instruction: "SHORT_WAIT", timeout_seconds: 0, include_diff_stat: false,
    });
    assert.equal(resumed.status, "done");
    assert.equal((await toolData(client, "app_update_scheduler", { default_timeout_seconds: 0 })).settings.default_timeout_seconds, 0);
  } finally {
    await client.close();
  }
});

test("迁移旧默认值并持久化版本，保留历史自定义值和新版显式设置", async (t) => {
  const root = testDirectory(t);
  const env = isolatedServerEnv(root, {
    CODEX_BIN: createMockCodex(root), CODEX_BRIDGE_TIMEOUT_SEC: "", CODEX_BRIDGE_STALL_TIMEOUT_SEC: "",
  });
  fs.mkdirSync(env.CODEX_BRIDGE_DATA_DIR);
  const stateFile = path.join(env.CODEX_BRIDGE_DATA_DIR, "state.json");
  async function inspectState(callback) {
    const client = new McpTestClient(env);
    try {
      const { scheduler } = await toolData(client, "codex_status");
      await callback(scheduler, client);
    } finally {
      await client.close();
    }
  }
  function saveLegacy(default_timeout_seconds, stall_timeout_seconds) {
    fs.writeFileSync(stateFile, JSON.stringify({ settings: { default_timeout_seconds, stall_timeout_seconds }, tasks: [] }));
  }
  saveLegacy(950, 45);
  await inspectState((scheduler) => {
    assert.equal(scheduler.default_timeout_seconds, 950);
    assert.equal(scheduler.stall_timeout_seconds, 45);
  });
  saveLegacy(600, 180);
  await inspectState(async (scheduler, client) => {
    assert.equal(scheduler.default_timeout_seconds, 0);
    assert.equal(scheduler.stall_timeout_seconds, 600);
    const migrated = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.ok(migrated.settings_version >= 2);
    assert.equal(migrated.settings.default_timeout_seconds, 0);
    assert.equal(migrated.settings.stall_timeout_seconds, 600);
    const changed = await toolData(client, "app_update_scheduler", { default_timeout_seconds: 600, stall_timeout_seconds: 180 });
    assert.equal(changed.ok, true);
  });
  await inspectState((scheduler) => {
    assert.equal(scheduler.default_timeout_seconds, 600);
    assert.equal(scheduler.stall_timeout_seconds, 180);
  });
});

test("无进展判定先宽限再复核，CPU 增量或复核期间的新进展可撤销熔断", async () => {
  function harness(phase, effort, samples) {
    let time = 0;
    const reasons = [];
    const signals = [];
    let probes = 0;
    const watchdog = createActivityWatchdog({
      stallMs: 60_000, effort, stage: () => phase, now: () => time,
      sampleCpu: async () => samples[probes++],
      onActivity: (signal) => signals.push(signal), onStall: (reason) => reasons.push(reason),
    });
    return { watchdog, reasons, signals, probes: () => probes, async tick(at, confirm) { time = at; await watchdog.check(confirm); } };
  }

  for (const [phase, effort, probeAt] of [["reasoning", "high", 90_000], ["reasoning", "xhigh", 120_000], ["running:command_execution", "low", 90_000]]) {
    const idle = new Map([["process", 4]]);
    const clock = harness(phase, effort, [idle, idle]);
    await clock.tick(probeAt - 1);
    assert.equal(clock.probes(), 0);
    await clock.tick(probeAt);
    await clock.tick(probeAt + 9_999);
    assert.equal(clock.probes(), 1);
    assert.deepEqual(clock.reasons, []);
    await clock.tick(probeAt + 10_000);
    assert.equal(clock.reasons.length, 1);
    assert.ok(clock.reasons[0].includes(phase));
    assert.match(clock.reasons[0], /未检测到进程树的有效 CPU 增量/);
  }

  const command = harness("running:command_execution", "high", [new Map([["child", 3]]), new Map([["child", 9]]), null, null]);
  await command.tick(90_000);
  await command.tick(100_000);
  assert.deepEqual(command.signals, ["process_cpu"]);
  assert.deepEqual(command.reasons, []);
  await command.tick(190_000);
  await command.tick(200_000, () => command.watchdog.touch("workspace_file"));
  assert.deepEqual(command.signals, ["process_cpu", "workspace_file"]);
  assert.deepEqual(command.reasons, []);
  command.watchdog.stop();
  await command.tick(600_000);
  assert.equal(command.probes(), 4);
});

test("工作区监测排除依赖、Git 元数据和桥接日志，可识别同长度改写和新增", async (t) => {
  const cwd = testDirectory(t);
  const dataDir = path.join(cwd, "bridge-data");
  const source = path.join(cwd, "src");
  const ignoredDirs = [path.join(cwd, ".git"), path.join(source, "node_modules"), path.join(dataDir, "logs")];
  for (const dir of [source, ...ignoredDirs]) fs.mkdirSync(dir, { recursive: true });
  const file = path.join(source, "file.txt");
  fs.writeFileSync(file, "原文");
  await delay(35);
  let signals = 0;
  const monitor = createWorkspaceMonitor(cwd, { dataDir, startedAt: Date.now(), onActivity: () => signals++ });
  try {
    await monitor.poll();
    await delay(35);
    for (const dir of ignoredDirs) fs.writeFileSync(path.join(dir, "change"), "变化");
    fs.writeFileSync(path.join(dataDir, "state.json"), "{}");
    fs.writeFileSync(path.join(dataDir, "state.json.123.tmp"), "{}");
    await monitor.poll();
    assert.equal(signals, 0);

    fs.writeFileSync(file, "改写");
    await monitor.poll();
    assert.equal(signals, 1);
    await monitor.poll();
    assert.equal(signals, 1);
    fs.writeFileSync(path.join(source, "new.txt"), "新增");
    await monitor.poll();
    assert.equal(signals, 2);
  } finally {
    await monitor.stop();
  }
  assert.equal(monitor.poll(), undefined);
});

test("操作系统 CPU 采样包含实际子进程的累计执行时间", { timeout: 20_000 }, async () => {
  const worker = spawn(process.execPath, ["-e", `
    setInterval(() => {
      const until = Date.now() + 30;
      while (Date.now() < until) Math.sqrt(Math.random());
    }, 40);
  `], { stdio: "ignore", windowsHide: true });
  const closed = new Promise((resolve) => worker.once("close", resolve));
  const readWorkerCpu = async () => {
    const tree = await sampleProcessTree(process.pid);
    return [...(tree || [])].find(([identity]) => identity.startsWith(`${worker.pid}:`))?.[1];
  };
  try {
    const before = await readWorkerCpu();
    assert.equal(typeof before, "number");
    await delay(2200);
    const after = await readWorkerCpu();
    assert.ok(after > before, `子进程 CPU 样本应增长，实际为 ${before} 和 ${after}`);
  } finally {
    worker.kill();
    await closed;
  }
});

test("跳过无效候选并在旧 PATH 下自动探测和执行 npm 启动器", async (t) => {
  const root = testDirectory(t);
  const globalBin = isWindows ? path.join(root, "Roaming", "npm") : path.join(root, "npm-prefix", "bin");
  const earlier = path.join(root, "失效的 CLI");
  writeExecutable(path.join(earlier, isWindows ? "codex.exe" : "codex"), "#!/bin/sh\necho invalid-launcher\n");
  fs.mkdirSync(globalBin, { recursive: true });
  const launcher = createMockCodex(globalBin, { discoverable: true });
  const capture = path.join(root, "capture.json");
  const env = isolatedServerEnv(root, {
    PATH: earlier, NPM_CONFIG_PREFIX: isWindows ? "" : path.dirname(globalBin), MOCK_CAPTURE_FILE: capture,
  });
  const { status, report } = selfTest(env);
  assert.equal(status, 0, JSON.stringify(report));
  assert.equal(report.codex_binary, launcher);
  assert.equal(report.codex_version, "codex-cli 0.179.0-mock");

  const client = new McpTestClient(env);
  try {
    const profile = '测试 & %PATH% ! "模型" \\';
    const run = await callTool(client, "codex_run", { cwd: root, task: "测试旧 PATH", profile });
    const result = JSON.parse(run.result.content[0].text);
    assert.equal(result.status, "done", JSON.stringify(result));
    const { args } = JSON.parse(fs.readFileSync(capture, "utf8"));
    assert.equal(args[args.indexOf("-p") + 1], profile);
  } finally {
    await client.close();
  }
});

test("显式 CLI 路径缺失时自检和任务给出中文诊断，安装后控制台自动恢复", async (t) => {
  const root = testDirectory(t);
  const launcher = path.join(root, isWindows ? "mock-codex.cmd" : "mock-codex.sh");
  const env = isolatedServerEnv(root, { CODEX_BIN: launcher });
  const { status, report } = selfTest(env);
  assert.equal(status, 1);
  assert.equal(report.codex_binary, launcher);
  assert.match(report.codex_error, /可执行文件或启动程序不存在/);
  assert.match(report.codex_recovery_hint, /CODEX_BIN/);

  const client = new McpTestClient(env);
  try {
    const version = async () => (await callTool(client, "app_get_dashboard")).result.structuredContent.environment.codex_version;
    assert.equal(await version(), "Codex CLI 不可用");
    const run = await callTool(client, "codex_run", { cwd: root, task: "测试启动失败" });
    const failed = JSON.parse(run.result.content[0].text);
    assert.equal(failed.blocker.type, "missing_dependency");
    assert.match(failed.blocker.detail, /可执行文件或启动程序不存在/);
    assert.match(failed.blocker.auto_recovery_hint, /重新派发任务/);
    assert.equal(createMockCodex(root), launcher);
    await new Promise((resolve) => setTimeout(resolve, 2600));
    assert.equal(await version(), "codex-cli 0.179.0-mock");
    fs.unlinkSync(launcher);
    assert.equal(await version(), "Codex CLI 不可用");
    createMockCodex(root);
    const retried = await callTool(client, "codex_run", { cwd: root, task: "安装后立刻重试" });
    assert.equal(JSON.parse(retried.result.content[0].text).status, "done");
  } finally {
    await client.close();
  }
});

test("CLI 启动返回 ENOENT 时自检提示检查 CLI 安装路径", (t) => {
  const root = testDirectory(t);
  const { status, report } = selfTest(isolatedServerEnv(root, { CODEX_BIN: `missing-codex-${process.pid}` }));
  assert.equal(status, 1);
  assert.match(report.codex_error, /可执行文件或启动程序不存在/);
  assert.match(report.codex_recovery_hint, /npm install -g @openai\/codex/);
});

test("Windows 批处理运行时找不到 node 时，任务显示可执行的中文建议", { skip: !isWindows }, async (t) => {
  const root = testDirectory(t);
  const launcher = writeExecutable(path.join(root, "测试 Codex.cmd"),
    '@echo off\r\nif "%~1"=="--version" (\r\n  echo codex-cli 0.0.0\r\n  exit /b 0\r\n)\r\nset "PATH="\r\n"node" --version\r\n');
  const client = new McpTestClient(isolatedServerEnv(root, { CODEX_BIN: launcher }));
  try {
    const run = await callTool(client, "codex_run", { cwd: root, task: "测试缺失 Node.js" });
    const failed = JSON.parse(run.result.content[0].text);
    assert.equal(failed.blocker.type, "missing_dependency", JSON.stringify(failed));
    assert.match(failed.blocker.detail, /启动脚本找不到 Node\.js/);
    assert.match(failed.blocker.auto_recovery_hint, /npm install -g @openai\/codex/);
  } finally {
    await client.close();
  }
  writeExecutable(launcher, '@echo off\r\nset "PATH="\r\n"node" --version\r\n');
  const { status, report } = selfTest(isolatedServerEnv(root, { CODEX_BIN: launcher }));
  assert.equal(status, 1);
  assert.match(report.codex_error, /启动脚本找不到 Node\.js/);
});

function assertExecutionContract(stdinText, instruction) {
  assert.ok(stdinText.startsWith(`${instruction}\n\n【执行契约】\n`));
  assert.match(stdinText, /构建、lint 和单元测试仅使用本机既有环境/);
  assert.match(stdinText, /目标运行环境位于远端服务器，或本机缺少所需的特定依赖版本，严禁自行联网下载或安装大体积依赖包、临时 wheel 包/);
  assert.match(stdinText, /超时、SSL 或代理错误时，同一目标最多重试 1 次/);
  assert.match(stdinText, /不同的命令、工具和下载方式共用该重试额度/);
  assert.match(stdinText, /重试失败后立即停止，在 checks 或 blockers 中如实记录失败及受影响的验收项，并交回验收/);
}

test("codex_run 和 codex_resume 将网络约束注入 CLI 标准输入，运行默认使用 workspace-write", async (t) => {
  const cwd = testDirectory(t);
  const captureFile = path.join(cwd, "capture.json");
  const client = new McpTestClient(isolatedServerEnv(cwd, {
    CODEX_BIN: createMockCodex(cwd),
    CODEX_BRIDGE_SANDBOX: "",
    MOCK_CAPTURE_FILE: captureFile,
  }));

  try {
    const task = "在 src/demo.js 中实现功能";
    const run = await toolData(client, "codex_run", { cwd, task, include_diff_stat: false });
    assert.equal(run.status, "done");
    const runCapture = JSON.parse(fs.readFileSync(captureFile, "utf8"));
    assertExecutionContract(runCapture.stdinText, task);
    const modelIndex = runCapture.args.indexOf("-m");
    assert.notEqual(modelIndex, -1);
    assert.equal(runCapture.args[modelIndex + 1], "gpt-6.3-astra");
    const sandboxIndex = runCapture.args.indexOf("-s");
    assert.notEqual(sandboxIndex, -1);
    assert.equal(runCapture.args[sandboxIndex + 1], "workspace-write");
    if (isWindows) {
      assert.ok(runCapture.args.includes('windows.sandbox="unelevated"'));
    }

    const instruction = "修复 src/demo.js 中的边界情况";
    const resume = await toolData(client, "codex_resume", {
      cwd, session_id: run.session_id, instruction, include_diff_stat: false,
    });
    assert.equal(resume.status, "done");
    const resumeCapture = JSON.parse(fs.readFileSync(captureFile, "utf8"));
    assert.deepEqual(resumeCapture.args.slice(0, 2), ["exec", "resume"]);
    if (isWindows) {
      assert.ok(resumeCapture.args.includes('windows.sandbox="unelevated"'));
    }
    assertExecutionContract(resumeCapture.stdinText, instruction);
  } finally {
    await client.close();
  }
});

test("Windows 沙盒后端默认使用 unelevated 避免 UAC 弹窗，并支持 inherit / elevated / danger-full-access", { skip: !isWindows }, async (t) => {
  const cwd = testDirectory(t);
  const captureFile = path.join(cwd, "win-sandbox-capture.json");
  const mockBin = createMockCodex(cwd);

  const defaultClient = new McpTestClient(isolatedServerEnv(cwd, {
    CODEX_BIN: mockBin,
    CODEX_BRIDGE_WINDOWS_SANDBOX: "",
    MOCK_CAPTURE_FILE: captureFile,
  }));
  try {
    const fullAccess = await toolData(defaultClient, "codex_run", {
      cwd, task: "全开放沙盒不注入 windows.sandbox", sandbox: "danger-full-access", include_diff_stat: false,
    });
    assert.equal(fullAccess.status, "done");
    const fullCap = JSON.parse(fs.readFileSync(captureFile, "utf8"));
    assert.ok(!fullCap.args.some((arg) => arg.startsWith("windows.sandbox=")));

    const review = await toolData(defaultClient, "codex_review", { cwd });
    assert.equal(review.status, "done");
    const reviewCap = JSON.parse(fs.readFileSync(captureFile, "utf8"));
    assert.ok(reviewCap.args.includes('windows.sandbox="unelevated"'));
  } finally {
    await defaultClient.close();
  }

  for (const [envValue, expectedArg, expectedReport] of [
    ["inherit", null, "inherit"],
    ["elevated", 'windows.sandbox="elevated"', "elevated"],
  ]) {
    const serverEnv = isolatedServerEnv(cwd, {
      CODEX_BIN: mockBin,
      CODEX_BRIDGE_WINDOWS_SANDBOX: envValue,
      MOCK_CAPTURE_FILE: captureFile,
    });
    const { status, report } = selfTest(serverEnv);
    assert.equal(status, 0);
    assert.equal(report.windows_sandbox, expectedReport);

    const client = new McpTestClient(serverEnv);
    try {
      const run = await toolData(client, "codex_run", {
        cwd, task: `测试 windows.sandbox=${envValue}`, include_diff_stat: false,
      });
      assert.equal(run.status, "done");
      const cap = JSON.parse(fs.readFileSync(captureFile, "utf8"));
      if (expectedArg) assert.ok(cap.args.includes(expectedArg));
      else assert.ok(!cap.args.some((arg) => arg.startsWith("windows.sandbox=")));
    } finally {
      await client.close();
    }
  }
});

test("codex_review 对齐 codex-cli 0.179.0 使用 read-only exec 与审查 schema，并支持 base/commit/instructions", async (t) => {
  const cwd = testDirectory(t);
  const captureFile = path.join(cwd, "review-capture.json");
  const client = new McpTestClient(isolatedServerEnv(cwd, {
    CODEX_BIN: createMockCodex(cwd),
    CODEX_BRIDGE_MODEL: "",
    MOCK_CAPTURE_FILE: captureFile,
  }));

  try {
    const cases = [
      { params: { cwd }, expectText: /未提交改动/ },
      { params: { cwd, base: "main", instructions: "重点排查空指针" }, expectText: /基准分支 main[\s\S]*重点排查空指针/ },
      { params: { cwd, commit: "abc1234" }, expectText: /提交 abc1234/ },
    ];
    for (const item of cases) {
      const resp = await toolData(client, "codex_review", item.params);
      assert.equal(resp.status, "done", JSON.stringify(resp));
      assert.equal(resp.review?.verdict, "changes_requested");
      const cap = JSON.parse(fs.readFileSync(captureFile, "utf8"));
      assert.equal(cap.args[0], "exec");
      assert.notEqual(cap.args[1], "review");
      assert.equal(cap.args[cap.args.indexOf("-m") + 1], "gpt-6.3-astra");
      assert.equal(cap.args[cap.args.indexOf("-s") + 1], "read-only");
      assert.equal(cap.args[cap.args.indexOf("-C") + 1], cwd);
      assert.ok(cap.args.includes("--ephemeral"));
      assert.ok(cap.args.includes("--output-schema"));
      assert.equal(cap.schemaExists, true);
      assert.match(cap.stdinText, item.expectText);
    }
  } finally {
    await client.close();
  }
});

test("stderrProgressKey 过滤 codex-cli 0.179.0 审批提示与模型/WebSocket 噪声", () => {
  for (const line of [
    "2026-12-21T08:59:25.222819Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out",
    "2026-12-21T08:59:32.744692Z  WARN codex_mcp_startup: MCP server unavailable server_name=\"codex_apps\"",
    "2026-12-21T08:59:34.748299Z ERROR codex_api::endpoint::responses_websocket: failed to connect to Responses WebSocket stage=Unknown",
    "WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.",
    "- To review requests yourself, run this turn from the TUI.",
    "- To change the thread's saved reviewer, pass `--config 'approvals_reviewer=\"auto_review\"'` to `codex exec resume`.",
    "- To disable approval prompts for this and future turns, pass `--config 'approval_policy=\"never\"'` to `codex exec resume`.",
  ]) {
    assert.equal(stderrProgressKey(line), null, `应过滤噪声行: ${line}`);
  }
  assert.equal(stderrProgressKey("正在运行 18 项单元测试..."), "正在运行 18 项单元测试...");
});

test("syncLoopbackProxyEnv 自动对齐陈旧回环代理端口并保留远端代理", () => {
  const synced = syncLoopbackProxyEnv(
    { HTTP_PROXY: "http://127.0.0.1:7892", HTTPS_PROXY: "http://127.0.0.1:7892", https_proxy: "http://localhost:7892" },
    () => "http://127.0.0.1:7890",
  );
  assert.equal(synced.HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(synced.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(synced.https_proxy, "http://127.0.0.1:7890");

  const corporate = { HTTPS_PROXY: "http://proxy.corp.internal:8080" };
  assert.equal(syncLoopbackProxyEnv(corporate, () => "http://127.0.0.1:7890"), corporate);

  const unchanged = { HTTPS_PROXY: "http://127.0.0.1:7890" };
  assert.equal(syncLoopbackProxyEnv(unchanged, () => null), unchanged);
});

test("MCP 服务、可视化控制台、调度与堵塞恢复全流程", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-bridge-v2-test-"));
  const dataDir = path.join(tmpDir, "data");
  const workDir = path.join(tmpDir, "work");
  fs.mkdirSync(workDir, { recursive: true });

  const mockBin = createMockCodex(tmpDir);
  const client = new McpTestClient({
    CODEX_BIN: mockBin,
    CODEX_BRIDGE_DATA_DIR: dataDir,
    CODEX_BRIDGE_MODEL: "gpt-6.3-astra",
    CODEX_BRIDGE_REASONING_EFFORT: "high",
  });

  try {
    // 1. Initialize & capabilities (tools + resources)
    const init = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.ok(init.result.capabilities.tools);
    assert.ok(init.result.capabilities.resources);
    client.notify("notifications/initialized", {});

    const ping = await client.request("ping", {});
    assert.deepEqual(ping.result, {});

    // 2. MCP App resources/list & resources/read
    const resList = await client.request("resources/list", {});
    assert.equal(resList.result.resources.length, 1);
    assert.equal(resList.result.resources[0].uri, "ui://codex-bridge/console.html");
    assert.equal(resList.result.resources[0].mimeType, "text/html;profile=mcp-app");

    const resRead = await client.request("resources/read", {
      uri: "ui://codex-bridge/console.html",
    });
    const htmlDoc = resRead.result.contents[0];
    assert.equal(htmlDoc.mimeType, "text/html;profile=mcp-app");
    assert.ok(htmlDoc.text.includes("<!doctype html>"));
    assert.ok(htmlDoc.text.includes("Codex Console"));
    assert.ok(htmlDoc.text.includes('class="modal-backdrop" data-modal-backdrop="true"'));
    assert.ok(!htmlDoc.text.includes('onclick="event.stopPropagation()"'));
    assert.ok(Buffer.byteLength(htmlDoc.text, "utf8") < 10 * 1024 * 1024);

    // 3. tools/list metadata verification (entrypoints & app-only visibility)
    const list = await client.request("tools/list", {});
    const byName = new Map(list.result.tools.map((t) => [t.name, t]));
    const consoleTool = byName.get("codex_console");
    assert.equal(consoleTool._meta.ui.resourceUri, "ui://codex-bridge/console.html");
    assert.deepEqual(
      consoleTool._meta["com.google.antigravity/ui"].entrypoints.map((e) => e.type),
      ["aux_pane", "global"]
    );
    assert.deepEqual(byName.get("app_get_dashboard")._meta.ui.visibility, ["app"]);
    assert.deepEqual(byName.get("app_get_task_detail")._meta.ui.visibility, ["app"]);

    // 4. codex_console works with empty {} arguments (entrypoint requirement)
    const consoleResp = await client.request("tools/call", {
      name: "codex_console",
      arguments: {},
    });
    assert.equal(consoleResp.result.isError, false);
    assert.equal(consoleResp.result.structuredContent.ok, true);
    assert.ok(Array.isArray(consoleResp.result.structuredContent.tasks));

    // 5. codex_run & codex_resume (verifies noise isolation, JSON receipt, session chain, cache hit)
    const runResp = await client.request("tools/call", {
      name: "codex_run",
      arguments: { cwd: workDir, task: "Implement feature X in src/demo.js" },
    });
    assert.equal(runResp.result.isError, false);
    const runData = JSON.parse(runResp.result.content[0].text);
    assert.equal(runData.ok, true);
    assert.equal(runData.status, "done");
    assert.equal(runData.session_id, "thread-shared-123");
    assert.ok(!runResp.result.content[0].text.includes("HUGE_NOISY_LOG_LINE"));

    const resumeResp = await client.request("tools/call", {
      name: "codex_resume",
      arguments: {
        cwd: workDir,
        session_id: runData.session_id,
        instruction: "Fix edge case in src/demo.js",
      },
    });
    assert.equal(resumeResp.result.isError, false);
    const resumeData = JSON.parse(resumeResp.result.content[0].text);
    assert.equal(resumeData.usage.cached_input_tokens, 850);

    // 6. codex_review
    const reviewResp = await client.request("tools/call", {
      name: "codex_review",
      arguments: { cwd: workDir },
    });
    const reviewData = JSON.parse(reviewResp.result.content[0].text);
    assert.equal(reviewData.review.verdict, "changes_requested");

    // 7. Blocker classification (rate_limit) + Antigravity auto-recovery via codex_mark_resolved
    const blockedResp = await client.request("tools/call", {
      name: "codex_run",
      arguments: { cwd: workDir, task: "RATE_LIMIT_TRIGGER" },
    });
    assert.equal(blockedResp.result.isError, true);
    const blockedData = JSON.parse(blockedResp.result.content[0].text);
    assert.equal(blockedData.status, "blocked");
    assert.equal(blockedData.blocker.type, "rate_limit");
    assert.ok(blockedData.blocker.detail.includes("限流"));
    assert.ok(blockedData.blocker.auto_recovery_hint.includes("并发"));

    const resolveResp = await client.request("tools/call", {
      name: "codex_mark_resolved",
      arguments: {
        task_id: blockedData.task_id,
        action: "antigravity_takeover",
        summary: "Applied fix directly in Antigravity after 429 congestion.",
        changed_files: ["src/demo.js"],
      },
    });
    assert.equal(resolveResp.result.isError, false);
    const resolveData = JSON.parse(resolveResp.result.content[0].text);
    assert.equal(resolveData.status, "resolved");

    // 8. Background dispatch + queue + cancel + scheduler settings
    const updResp = await client.request("tools/call", {
      name: "app_update_scheduler",
      arguments: { max_concurrency: 1, stall_timeout_seconds: 120 },
    });
    assert.equal(updResp.result.structuredContent.settings.max_concurrency, 1);

    const bg1 = await client.request("tools/call", {
      name: "codex_run",
      arguments: { cwd: workDir, task: "SLEEP_LONG job 1", background: true },
    });
    const bg2 = await client.request("tools/call", {
      name: "codex_run",
      arguments: { cwd: workDir, task: "SLEEP_LONG job 2", background: true },
    });
    const bg1Data = JSON.parse(bg1.result.content[0].text);
    const bg2Data = JSON.parse(bg2.result.content[0].text);
    assert.equal(bg1Data.status, "running");
    assert.equal(bg2Data.status, "queued");

    const statusResp = await client.request("tools/call", {
      name: "codex_status",
      arguments: {},
    });
    const statusData = JSON.parse(statusResp.result.content[0].text);
    assert.equal(statusData.scheduler.running_count, 1);
    assert.equal(statusData.scheduler.queued_count, 1);

    await client.request("tools/call", {
      name: "codex_cancel",
      arguments: { task_id: bg2Data.task_id, reason: "Test queue cancel" },
    });
    await client.request("tools/call", {
      name: "codex_cancel",
      arguments: { task_id: bg1Data.task_id, reason: "Test running cancel" },
    });

    // 9. Dashboard & Task Detail verification (cache %, recovery_history, session_chain, logs)
    // 3 completed runs: (200 + 850 + 200) / 3000 = 41.7% cache hit rate
    const dashResp = await client.request("tools/call", {
      name: "app_get_dashboard",
      arguments: {},
    });
    const dash = dashResp.result.structuredContent;
    assert.equal(dash.metrics.cache_hit_rate_pct, 41.7);
    assert.equal(dash.counts.resolved, 1);

    const detailResp = await client.request("tools/call", {
      name: "app_get_task_detail",
      arguments: { task_id: resumeData.task_id, log_filter: "events", tail_lines: 50 },
    });
    const detail = detailResp.result.structuredContent;
    assert.equal(detail.session_chain.length, 2);
    assert.ok(detail.log_tail.includes("HUGE_NOISY_LOG_LINE"));

    // 10. Path traversal check on codex_read_log
    const traversalResp = await client.request("tools/call", {
      name: "codex_read_log",
      arguments: { log_path: SERVER_PATH },
    });
    assert.equal(traversalResp.result.isError, true);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
  }
});
