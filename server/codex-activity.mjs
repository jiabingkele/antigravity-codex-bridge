import { execFile } from "node:child_process";
import { lstat, opendir } from "node:fs/promises";
import path from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";

const execFileAsync = promisify(execFile);
const ignoredDirectories = new Set([".git", ".hg", ".svn", "node_modules", ".venv", "__pycache__"]);
const isWindows = process.platform === "win32";
const pathKey = (file) => isWindows ? file.toLowerCase() : file;

export function createWorkspaceMonitor(cwd, { dataDir, startedAt, onActivity }) {
  const logs = pathKey(path.join(dataDir, "logs"));
  const state = pathKey(path.join(dataDir, "state.json"));
  let previous = new Map();
  let previousStartedAt = startedAt;
  let stopped = false;
  let pending;

  async function* scan() {
    const scanStartedAt = Date.now();
    const current = new Map();
    const dirs = [cwd];
    let changed = false;
    const batch = [];
    let entries = 0;

    async function checkFiles() {
      await Promise.all(batch.map(async (file) => {
        let info;
        try {
          info = await lstat(file);
        } catch {
          return; // The file may have been replaced or removed while reading the directory.
        }
        if (stopped || !info.isFile()) return;
        const fingerprint = `${info.mtimeMs}:${info.ctimeMs}:${info.size}:${info.ino}`;
        const before = previous.get(file);
        current.set(file, fingerprint);
        if (before === undefined ? Math.max(info.ctimeMs, info.mtimeMs) > previousStartedAt : before !== fingerprint) {
          changed = true;
        }
      }));
      batch.length = 0;
    }

    for (let i = 0; i < dirs.length && !stopped; i++) {
      let dir;
      try {
        dir = await opendir(dirs[i]);
        while (!stopped) {
          // Share the slice budget across directories so large trees with many small folders still advance.
          if (entries >= 64) {
            if (batch.length) await checkFiles();
            yield changed;
            changed = false;
            entries = 0;
          }
          const entry = await dir.read();
          entries++;
          if (!entry) break;
          if (ignoredDirectories.has(entry.name.toLowerCase())) continue;
          const file = path.join(dirs[i], entry.name);
          const key = pathKey(file);
          if (entry.isDirectory() && key !== logs) {
            dirs.push(file);
          } else if (entry.isFile() && key !== state && !key.startsWith(`${state}.`)) {
            batch.push(file);
            if (batch.length === 16) await checkFiles();
          }
        }
      } catch {
        // A directory may disappear or be inaccessible during a scan.
      } finally {
        if (dir) await dir.close();
      }
    }
    if (!stopped && batch.length) await checkFiles();
    if (!stopped) {
      previous = current;
      previousStartedAt = scanStartedAt;
      yield changed;
    }
  }

  let sweep = scan();
  return {
    poll() {
      if (stopped) return;
      if (pending) return pending;
      pending = (async () => {
        let changed = false;
        for (let i = 0; i < 24 && !stopped; i++) {
          const step = await sweep.next();
          changed ||= step.value === true;
          if (step.done) {
            sweep = scan();
            break;
          }
        }
        if (changed && !stopped) onActivity();
      })().finally(() => { pending = null; });
      return pending;
    },
    stop() {
      stopped = true;
      // Returning from a paused sweep closes any open directory handle.
      return sweep.return();
    },
  };
}

const noise = /could not create PATH aliases|\bcodex_analytics\b|\bcodex_otel\b|\bcodex_models_manager::|\bcodex_mcp_startup\b|\bcodex_api::endpoint::responses_websocket\b|\btelemetry\b.*\b(?:failed|warning|error|disabled)\b|^reconnecting\b|This thread is configured to ask a human for approval|^-\s+To (?:review requests yourself|change the thread's saved reviewer|disable approval prompts)\b/i;

export function stderrProgressKey(line) {
  const text = stripVTControlCharacters(line).trim();
  const content = text.replace(/^\d{4}-\d\d-\d\dT\S+\s+/, "").replace(/^(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR)\b[:\s]*/i, "");
  return /[\p{L}\p{N}]/u.test(content) && !noise.test(content) ? content : null;
}

function parseCpuTime(time) {
  const [days, clock] = time.includes("-") ? time.split("-") : [0, time];
  return Number(days) * 86400 + clock.split(":").reduce((sec, part) => sec * 60 + Number(part), 0);
}

export async function sampleProcessTree(pid, signal) {
  if (!pid) return null;
  const system = process.env.SystemRoot || "C:\\Windows";
  const program = isWindows
    ? path.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "/bin/ps";
  const args = isWindows ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", [
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,KernelModeTime,UserModeTime | ForEach-Object {",
    "if ($_.CreationDate) { '{0} {1} {2} {3}' -f $_.ProcessId,$_.ParentProcessId,$_.CreationDate.Ticks,($_.KernelModeTime + $_.UserModeTime) } }",
  ].join(" ")] : ["-ax", "-o", "pid=", "-o", "ppid=", "-o", "lstart=", "-o", "time="];
  try {
    const { stdout } = await execFileAsync(program, args, {
      signal, timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C" },
    });
    const children = new Map();
    let root;
    for (const line of stdout.trim().split(/\r?\n/)) {
      const [id, parent, ...fields] = line.trim().split(/\s+/);
      const time = fields.pop();
      const cpu = isWindows ? Number(time) / 1e7 : time && parseCpuTime(time);
      if (!fields.length || !Number.isFinite(cpu)) continue;
      const record = { id: Number(id), identity: `${id}:${fields.join(" ")}`, cpu };
      if (record.id === pid) root = record;
      const group = children.get(Number(parent)) || [];
      group.push(record);
      children.set(Number(parent), group);
    }
    const tree = new Map();
    const queue = root ? [root] : children.get(pid) || [];
    for (let i = 0; i < queue.length; i++) {
      const { id, identity, cpu } = queue[i];
      if (tree.has(identity)) continue;
      tree.set(identity, cpu);
      for (const child of children.get(id) || []) queue.push(child);
    }
    return tree.size ? tree : null;
  } catch {
    return null; // CPU evidence is optional if the OS probe is unavailable.
  }
}

function cpuIncreased(previous, current) {
  if (!previous || !current) return false;
  let increase = 0;
  for (const [identity, cpu] of current) {
    // CPU already consumed by a newly seen process belongs to this observation window.
    increase += Math.max(0, cpu - (previous.get(identity) ?? 0));
  }
  return increase >= 0.2;
}

export function createActivityWatchdog({ stallMs, effort, now, stage, sampleCpu, onStall, onActivity }) {
  let lastActivity = now();
  let candidate;
  let stopped = false;
  let checking = false;
  const confirmationMs = Math.min(30_000, Math.max(10_000, stallMs / 6));

  function touch(signal) {
    if (stopped) return;
    lastActivity = now();
    candidate = undefined;
    onActivity(signal);
  }

  async function check(confirmWorkspace) {
    if (stopped || checking) return;
    const phase = stage();
    let grace = 0;
    if (phase === "running:command_execution") grace = Math.min(120_000, stallMs / 2);
    else if (phase === "reasoning" && effort === "xhigh") grace = Math.min(300_000, stallMs);
    else if (phase === "reasoning" && (effort === "high" || effort === "profile-default")) grace = Math.min(180_000, stallMs / 2);
    if (now() - lastActivity < stallMs + grace) return;
    if (candidate && now() - candidate.at < confirmationMs) return;

    checking = true;
    const observedActivity = lastActivity;
    const observing = candidate;
    try {
      const [cpu] = await Promise.all([sampleCpu(), observing && confirmWorkspace?.()]);
      if (stopped || lastActivity !== observedActivity || stage() !== phase || candidate !== observing) return;
      if (!observing) {
        candidate = { at: now(), cpu };
      } else if (cpuIncreased(observing.cpu, cpu)) {
        touch("process_cpu");
      } else {
        stopped = true;
        const seconds = Math.floor((now() - lastActivity) / 1000);
        const cpuDetail = observing.cpu && cpu ? "复核期间未检测到进程树的有效 CPU 增量" : "未能获取完整的进程树 CPU 样本";
        onStall(`Codex 连续 ${seconds} 秒无有效日志且无工作区文件修改，当前阶段为 ${phase}，${cpuDetail}，已触发无进展超时。`);
      }
    } finally {
      checking = false;
    }
  }

  return { touch, check, stop() { stopped = true; } };
}
