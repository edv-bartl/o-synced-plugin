// osynced Obsidian plugin. Thin client: the server merges, the plugin uploads
// "my version, based on rev N", writes back what the server returns and applies remote changes.

import { NAME, t } from "./i18n";
import {
  App, Editor, Modal, Notice, Platform, Plugin, PluginSettingTab, SettingDefinitionItem, TAbstractFile, TFile, TFolder, normalizePath, requestUrl,
} from "obsidian";

interface Settings { server: string; token: string; vault: string; deviceName: string }
interface FileState { rev: number; hash: string | null }
interface Data { settings: Settings; binding: string; lastSeq: number; files: Record<string, FileState> }
interface Change { seq: number; path: string; rev: number; hash: string | null; size: number }
interface ChangesResponse { changes: Change[]; latest: number; more: boolean }
interface PutResponse { rev: number; seq: number; hash: string; merged: boolean; conflicts: number; stale?: boolean }
interface DeleteResponse { deleted: boolean; rev: number; hash: string | null }

const DEBOUNCE_MS = 2000;
const POLL_MS = 30000;
const MARK = "> [!conflict]";
const MARK_END = "> [!conflict] end";

class Throttled extends Error {}

const isIgnored = (p: string) => p.split("/").some((c) => c === "" || c.startsWith("."));
const isText = (p: string) => /\.(md|txt)$/i.test(p);

async function sha256(data: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

export default class OSync extends Plugin {
  data!: Data;
  private queue = new Set<string>();
  private failed = new Set<string>();
  private timer: number | null = null;
  private running = false;
  private again = false;
  private pullWanted = false;
  private ws: WebSocket | null = null;
  private wsBackoff = 1000;
  private wsTimer: number | null = null;
  private status!: HTMLElement;
  /** Last sync actions, newest first (shown when clicking the status bar). */
  activity: { t: number; icon: string; path: string; note?: string }[] = [];
  private lastSync = 0;
  private runDown: string[] = [];
  private flashTimer: number | null = null;
  statusText = "";
  private saveTimer: number | null = null;

  async onload() {
    const saved = ((await this.loadData()) ?? {}) as Partial<Data>;
    this.data = {
      settings: { server: "", token: "", vault: "main", deviceName: "", ...(saved.settings ?? {}) },
      binding: saved.binding ?? "",
      lastSeq: saved.lastSeq ?? 0,
      files: saved.files ?? {},
    };
    this.status = this.addStatusBarItem();
    this.status.addClass("mod-clickable");
    this.status.addEventListener("click", () => new ActivityModal(this.app, this).open());
    this.setStatus("idle");
    this.addSettingTab(new OSyncSettings(this.app, this));

    this.addCommand({ id: "sync-now", name: t("cmd.sync"), callback: () => this.fullSync() });
    this.addCommand({
      id: "conflict-keep-this",
      name: t("cmd.keepThis"),
      editorCallback: (e) => resolveConflict(e, "this"),
    });
    this.addCommand({
      id: "conflict-keep-all",
      name: t("cmd.keepAll"),
      editorCallback: (e) => resolveConflict(e, "all"),
    });

    this.app.workspace.onLayoutReady(() => {
      const onChange = (f: TAbstractFile) => this.schedule(f.path);
      this.registerEvent(this.app.vault.on("create", onChange));
      this.registerEvent(this.app.vault.on("modify", onChange));
      this.registerEvent(this.app.vault.on("delete", onChange));
      this.registerEvent(this.app.vault.on("rename", (f, old) => { this.schedule(f.path); this.schedule(old); }));
      void this.start();
    });
    this.registerInterval(window.setInterval(() => this.requestPull(), POLL_MS));
    this.registerDomEvent(activeDocument, "visibilitychange", () => {
      if (activeDocument.visibilityState === "visible") { this.connectWs(); this.requestPull(); }
    });
  }

  onunload() {
    this.closeWs();
  }

  // ---- lifecycle -----------------------------------------------------------------------

  configured() {
    const s = this.data.settings;
    return !!(s.server && s.token && s.vault);
  }

  /** Called after settings change. A different server/vault means a fresh start. */
  async start() {
    this.closeWs();
    if (!this.configured()) { this.setStatus("setup"); return; }
    const binding = `${this.server()}|${this.data.settings.vault}`;
    if (this.data.binding !== binding) {
      this.data.binding = binding;
      this.data.lastSeq = 0;
      this.data.files = {};
      await this.saveData(this.data);
    }
    this.connectWs();
    await this.fullSync();
  }

  private server() {
    return this.data.settings.server.replace(/\/+$/, "");
  }

  /** Pair this device: show a link, wait until it is approved in the web interface, store the token. */
  async pair(): Promise<void> {
    const server = this.server();
    if (!/^https:\/\//.test(server) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(server)) {
      new Notice(t("notice.needHttps"));
      return;
    }
    const platform = Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : Platform.isMacOS ? "Mac" : Platform.isWin ? "Windows" : "Linux";
    const name = `Obsidian ${this.app.vault.getName()} (${platform})`;
    // OAuth 2.0 Device Authorization Grant (RFC 8628)
    const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
    const ct = "application/x-www-form-urlencoded";
    const r = await requestUrl({
      url: `${server}/oauth/device_authorization`, method: "POST", contentType: ct,
      body: form({ client_id: "osynced-obsidian", device_name: name }), throw: false,
    });
    if (r.status !== 200) { new Notice(t("notice.serverStatus", { status: r.status })); return; }
    const d = r.json as { device_code: string; user_code: string; verification_uri: string; verification_uri_complete?: string; interval?: number };
    const url = d.verification_uri_complete ?? d.verification_uri;
    let interval = Math.max(1, d.interval ?? 5) * 1000;
    const modal = new PairModal(this.app, url, d.user_code);
    modal.open();
    window.open(url);
    for (;;) {
      await sleep(interval);
      if (modal.closedByUser) return;
      const p = await requestUrl({
        url: `${server}/oauth/token`, method: "POST", contentType: ct, throw: false,
        body: form({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: d.device_code, client_id: "osynced-obsidian" }),
      });
      if (p.status === 200) {
        const tok = p.json as { access_token: string; device_name?: string };
        this.data.settings.token = tok.access_token;
        this.data.settings.deviceName = tok.device_name ?? name;
        await this.saveData(this.data);
        modal.finish(t("pair.connected", { device: this.data.settings.deviceName }));
        void this.start(); // don't block the settings button on the first full sync
        return;
      }
      const err = (p.json as { error?: string })?.error;
      if (err === "authorization_pending") continue;
      if (err === "slow_down") { interval += 5000; continue; }
      modal.finish(err === "access_denied" ? t("pair.denied") : t("pair.expired"));
      return;
    }
  }

  async unpair() {
    this.closeWs();
    this.data.settings.token = "";
    this.data.settings.deviceName = "";
    await this.saveData(this.data);
    this.setStatus("setup");
  }

  private setStatus(s: "idle" | "busy" | "offline" | "setup", detail = "") {
    const time = this.lastSync ? new Date(this.lastSync).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : "";
    const text = {
      idle: `${t("status.idle")}${time ? " " + time : ""}`,
      busy: `${t("status.busy")}${detail ? " " + detail : ""}`,
      offline: t("status.offline"),
      setup: t("status.setup"),
    }[s];
    this.statusText = text;
    this.status.setText(text);
    this.status.setAttr("aria-label", t("status.tooltip"));
  }

  private log(icon: string, path: string, note?: string) {
    this.activity.unshift({ t: Date.now(), icon, path, note });
    if (this.activity.length > 50) this.activity.length = 50;
  }

  /** Briefly show what just came in, then fall back to the idle text. */
  private flash(text: string) {
    if (this.flashTimer) window.clearTimeout(this.flashTimer);
    this.status.setText(text);
    this.flashTimer = window.setTimeout(() => { this.flashTimer = null; if (!this.running) this.setStatus("idle"); }, 8000);
  }

  private persist() {
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.saveData(this.data), 500);
  }

  // ---- scheduling ----------------------------------------------------------------------

  private schedule(path: string) {
    if (isIgnored(path) || !this.configured()) return;
    this.queue.add(path);
    if (this.timer) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.kick(), DEBOUNCE_MS);
  }

  requestPull() {
    if (!this.configured()) return;
    this.pullWanted = true;
    void this.kick();
  }

  async fullSync() {
    if (!this.configured()) return;
    for (const f of this.app.vault.getFiles()) if (!isIgnored(f.path)) this.queue.add(f.path);
    for (const [p, s] of Object.entries(this.data.files)) if (s.hash) this.queue.add(p);
    this.pullWanted = true;
    await this.kick();
  }

  /** Single worker: everything runs one after another, never in parallel. */
  private async kick() {
    if (this.running) { this.again = true; return; }
    this.running = true;
    this.runDown = [];
    this.setStatus("busy");
    let ok = true;
    try {
      do {
        this.again = false;
        const doPull = this.pullWanted;
        this.pullWanted = false;
        // Pull first so remote changes land before we upload; dirty files come back for pushing.
        const paths = new Set(this.queue);
        this.queue.clear();
        if (doPull) {
          for (const p of this.failed) paths.add(p);
          this.failed.clear();
          try { for (const p of await this.pull()) paths.add(p); } catch (e) { ok = false; console.warn("osynced pull", e); }
        }
        let i = 0;
        for (const p of paths) {
          i++;
          if (paths.size > 5) this.setStatus("busy", t("status.checking", { i, n: paths.size }));
          if (i % 100 === 0) this.persist();
          try {
            if (!(await this.pushRetrying(p))) this.failed.add(p);
          } catch (e) {
            ok = false;
            this.failed.add(p);
            console.warn("osynced push", p, e);
            this.log("⚠", p, t("log.error", { msg: String((e as Error).message ?? e) }));
          }
        }
      } while (this.again || this.pullWanted);
    } finally {
      this.running = false;
      this.persist();
      if (ok) this.lastSync = Date.now();
      this.setStatus(ok ? "idle" : "offline");
      if (ok && this.runDown.length === 1) this.flash(t("status.downFile", { file: this.runDown[0].split("/").pop() ?? "" }));
      else if (ok && this.runDown.length > 1) this.flash(t("status.downMany", { n: this.runDown.length }));
    }
  }

  // ---- server --------------------------------------------------------------------------

  private async api(method: string, path: string, query: Record<string, string | number>, body?: ArrayBuffer) {
    const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
    const r = await requestUrl({
      url: `${this.server()}${path}${qs ? "?" + qs : ""}`,
      method,
      headers: { Authorization: `Bearer ${this.data.settings.token}` },
      body,
      contentType: body ? "application/octet-stream" : undefined,
      throw: false,
    });
    if (r.status === 429) throw new Throttled(path);
    if (r.status >= 400) throw new Error(`${r.status} ${r.text}`);
    return r;
  }

  private async blob(hash: string): Promise<ArrayBuffer> {
    const data = (await this.api("GET", `/v1/blob/${hash}`, {})).arrayBuffer;
    if ((await sha256(data)) !== hash) throw new Error(`blob ${hash} corrupted`);
    return data;
  }

  // ---- local files ---------------------------------------------------------------------

  private async readLocal(path: string): Promise<ArrayBuffer | null> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) return this.app.vault.readBinary(f);
    return null;
  }

  /** Write only if the file still has hash `expected` (null = missing). Returns false otherwise. */
  private async writeLocal(path: string, data: ArrayBuffer, expected: string | null): Promise<boolean> {
    const cur = await this.readLocal(path);
    const curHash = cur ? await sha256(cur) : null;
    if (curHash !== expected && curHash !== (await sha256(data))) return false;
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) {
      if (isText(path)) await this.app.vault.modify(f, new TextDecoder().decode(data));
      else await this.app.vault.modifyBinary(f, data);
    } else {
      const dir = path.split("/").slice(0, -1).join("/");
      if (dir) await this.ensureFolder(dir);
      await this.app.vault.createBinary(path, data);
    }
    return true;
  }

  private async ensureFolder(dir: string) {
    let cur = "";
    for (const part of dir.split("/")) {
      cur = cur ? `${cur}/${part}` : part;
      const f = this.app.vault.getAbstractFileByPath(cur);
      if (!(f instanceof TFolder)) await this.app.vault.createFolder(cur);
    }
  }

  // ---- sync ----------------------------------------------------------------------------

  private async pushRetrying(path: string): Promise<boolean> {
    for (let i = 0; i < 5; i++) {
      const r = await this.push(path);
      if (r === "ok") return true;
      if (r === "throttled") return false;
      await sleep(300);
    }
    return false;
  }

  private async push(path: string): Promise<"ok" | "retry" | "throttled"> {
    const vault = this.data.settings.vault;
    const st = this.data.files[path];
    try {
      const bytes = await this.readLocal(path);
      if (bytes) {
        const hash = await sha256(bytes);
        if (st?.hash === hash) return "ok"; // unchanged; also stops echo loops
        const r = (await this.api("PUT", `/v1/${vault}/file`, { path, base_rev: st?.rev ?? 0 }, bytes)).json as PutResponse;
        if (r.hash !== hash) {
          const data = await this.blob(r.hash);
          if (!(await this.writeLocal(path, data, hash))) return "retry";
          if (r.stale) {
            new Notice(t("notice.stale", { path }));
            this.log("⤓", path, t("log.stale"));
          } else if (r.conflicts > 0) {
            new Notice(t("notice.conflict", { path }));
            this.log("⚠", path, t("log.conflict"));
          } else {
            this.log("↕", path, t("log.merged"));
          }
        } else {
          this.log("↑", path);
        }
        this.data.files[path] = { rev: r.rev, hash: r.hash };
      } else if (st?.hash) {
        const r = (await this.api("DELETE", `/v1/${vault}/file`, { path, base_rev: st.rev })).json as DeleteResponse;
        if (r.deleted) {
          this.data.files[path] = { rev: r.rev, hash: null };
          this.log("✕", path, t("log.deleted"));
        } else if (r.hash) {
          // Edited elsewhere meanwhile: the edit wins, restore.
          if (!(await this.writeLocal(path, await this.blob(r.hash), null))) return "retry";
          this.data.files[path] = { rev: r.rev, hash: r.hash };
          new Notice(t("notice.restored", { path }));
          this.log("↺", path, t("log.restored"));
        }
      }
      return "ok";
    } catch (e) {
      if (e instanceof Throttled) return "throttled";
      throw e;
    }
  }

  /** Apply remote changes. Returns paths with unsynced local edits (to be pushed; the server merges). */
  private async pull(): Promise<string[]> {
    const dirty: string[] = [];
    const startSeq = this.data.lastSeq;
    for (;;) {
      const r = (await this.api("GET", `/v1/${this.data.settings.vault}/changes`, { since: this.data.lastSeq }))
        .json as ChangesResponse;
      const total = r.latest - startSeq;
      for (const c of r.changes) {
        // Show progress on bigger catch-ups (first sync, long offline).
        if (total > 20) this.setStatus("busy", `↓ ${Math.min(c.seq - startSeq, total)}/${total}`);
        if ((c.seq - startSeq) % 100 === 0) this.persist();
        try {
          await this.apply(c, dirty);
        } catch (e) {
          console.warn("osynced apply", c.path, e);
          dirty.push(c.path);
        }
        this.data.lastSeq = c.seq;
      }
      if (!r.more) break;
    }
    return dirty;
  }

  private async apply(c: Change, dirty: string[]) {
    if (isIgnored(c.path) || c.path !== normalizePath(c.path) || c.path.split("/").includes("..")) return;
    const st = this.data.files[c.path];
    if (st && st.rev >= c.rev) return;
    const cur = await this.readLocal(c.path);
    const local = cur ? await sha256(cur) : null;
    if (local && local === c.hash) { this.data.files[c.path] = { rev: c.rev, hash: c.hash }; return; }
    const clean = local === null || (st !== undefined && st.hash === local);
    if (!clean) { dirty.push(c.path); return; }
    if (c.hash === null) {
      const f = this.app.vault.getAbstractFileByPath(c.path);
      if (f instanceof TFile) await this.app.fileManager.trashFile(f);
      this.data.files[c.path] = { rev: c.rev, hash: null };
      this.log("✕", c.path, t("log.remoteDeleted"));
      this.runDown.push(c.path);
    } else if (await this.writeLocal(c.path, await this.blob(c.hash), local)) {
      this.data.files[c.path] = { rev: c.rev, hash: c.hash };
      this.log("↓", c.path);
      this.runDown.push(c.path);
    } else {
      dirty.push(c.path);
    }
  }

  // ---- live notifications --------------------------------------------------------------

  private connectWs() {
    if (!this.configured() || (this.ws && this.ws.readyState <= WebSocket.OPEN)) return;
    const url = `${this.server().replace(/^http/, "ws")}/v1/${encodeURIComponent(this.data.settings.vault)}/ws`;
    // Token as subprotocol: browsers can't set headers on WebSockets, and URLs end up in logs.
    const ws = new WebSocket(url, ["osynced", this.data.settings.token]);
    this.ws = ws;
    ws.onopen = () => { this.wsBackoff = 1000; };
    ws.onmessage = () => this.requestPull();
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.wsTimer = window.setTimeout(() => this.connectWs(), this.wsBackoff);
      this.wsBackoff = Math.min(this.wsBackoff * 2, 60000);
    };
  }

  private closeWs() {
    if (this.wsTimer) window.clearTimeout(this.wsTimer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }
}

function sleep(ms: number) {
  return new Promise((r) => window.setTimeout(r, ms));
}

interface Region { start: number; end: number; headers: number[] }

/** All conflict callouts: header lines up to the end marker. */
export function findRegions(lines: string[]): Region[] {
  const out: Region[] = [];
  let cur: Region | null = null;
  lines.forEach((l, i) => {
    if (l.startsWith(MARK_END)) {
      if (cur) { cur.end = i; out.push(cur); cur = null; }
    } else if (l.startsWith(MARK)) {
      if (!cur) cur = { start: i, end: -1, headers: [] };
      cur.headers.push(i);
    }
  });
  return out;
}

/** Resolve the conflict callout around the cursor: keep the block under the cursor, or all blocks. */
export function resolveLines(lines: string[], cursor: number, mode: "this" | "all"): string[] | string {
  const r = findRegions(lines).find((r) => cursor >= r.start && cursor <= r.end);
  if (!r) return t("conflict.noRegion");
  const blocks = r.headers.map((h, k) => ({ head: h, from: h + 1, to: r.headers[k + 1] ?? r.end }));
  let kept: string[];
  if (mode === "all") {
    kept = blocks.flatMap((b) => lines.slice(b.from, b.to));
  } else {
    const b = blocks.find((b) => cursor >= b.head && cursor < b.to);
    if (!b) return t("conflict.noBlock");
    kept = lines.slice(b.from, b.to);
  }
  return [...lines.slice(0, r.start), ...kept, ...lines.slice(r.end + 1)];
}

function resolveConflict(editor: Editor, mode: "this" | "all") {
  const res = resolveLines(editor.getValue().split("\n"), editor.getCursor().line, mode);
  if (typeof res === "string") { new Notice(`${NAME}: ${res}`); return; }
  const last = editor.lastLine();
  editor.replaceRange(res.join("\n"), { line: 0, ch: 0 }, { line: last, ch: editor.getLine(last).length });
}

// Declarative settings (Obsidian 1.13+): rendered by Obsidian and included in its settings search.
class OSyncSettings extends PluginSettingTab {
  constructor(app: App, private plugin: OSync) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const s = this.plugin.data.settings;
    const connected = () => !!this.plugin.data.settings.token;
    return [
      {
        name: t("settings.server"),
        desc: t("settings.serverDesc"),
        aliases: ["url", "sync", "osynced"],
        control: {
          type: "text",
          key: "server",
          placeholder: "https://sync.example.com",
          validate: (v: string) =>
            !v || /^https:\/\//.test(v) || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(v) ? undefined : t("notice.needHttps"),
        },
      },
      {
        name: t("settings.vault"),
        desc: t("settings.vaultDesc"),
        control: { type: "text", key: "vault", placeholder: "main" },
      },
      {
        name: t("settings.connect"),
        desc: t("settings.connectDesc"),
        visible: () => !connected(),
        action: () => void this.plugin.pair().then(() => this.update()),
      },
      {
        id: "status",
        name: t("settings.connected"),
        desc: t("settings.connectedDesc", { device: s.deviceName || t("settings.thisDevice"), status: this.plugin.statusText }),
        visible: connected,
      },
      {
        name: t("settings.syncNow"),
        visible: connected,
        action: () => {
          void this.plugin.fullSync();
          new Notice(t("notice.syncing"));
        },
      },
      {
        name: t("settings.disconnect"),
        visible: connected,
        action: () => void this.plugin.unpair().then(() => this.update()),
      },
    ];
  }

  getControlValue(key: string): unknown {
    return (this.plugin.data.settings as unknown as Record<string, unknown>)[key];
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    (this.plugin.data.settings as unknown as Record<string, unknown>)[key] = typeof value === "string" ? value.trim() : value;
    await this.plugin.saveData(this.plugin.data);
  }
}

class PairModal extends Modal {
  closedByUser = false;
  private done = false;
  constructor(app: App, private url: string, private code: string) {
    super(app);
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: t("pair.title") });
    contentEl.createEl("p", { text: t("pair.intro") });
    contentEl.createDiv({ text: this.code, attr: { style: "font-size:2em;letter-spacing:.12em;text-align:center;font-family:var(--font-monospace);margin:.6em 0" } });
    const p = contentEl.createEl("p", { text: t("pair.notOpened") });
    p.createEl("a", { text: t("pair.openLink"), href: this.url });
    contentEl.createEl("p", { text: t("pair.waiting"), cls: "osynced-wait" });
  }
  finish(msg: string) {
    this.done = true;
    const w = this.contentEl.querySelector(".osynced-wait");
    if (w) w.textContent = msg;
    window.setTimeout(() => this.close(), 2500);
  }
  onClose() {
    if (!this.done) this.closedByUser = true;
    this.contentEl.empty();
  }
}

class ActivityModal extends Modal {
  constructor(app: App, private plugin: OSync) {
    super(app);
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: NAME });
    contentEl.createEl("p", { text: this.plugin.statusText, cls: "setting-item-description" });
    if (!this.plugin.activity.length) {
      contentEl.createEl("p", { text: t("activity.empty") });
      return;
    }
    const list = contentEl.createDiv({ attr: { style: "max-height:60vh;overflow:auto;font-size:var(--font-ui-small)" } });
    for (const a of this.plugin.activity) {
      const row = list.createDiv({ attr: { style: "display:flex;gap:8px;padding:3px 0;border-bottom:1px solid var(--background-modifier-border)" } });
      row.createSpan({ text: new Date(a.t).toLocaleTimeString(), attr: { style: "color:var(--text-muted);min-width:5.5em" } });
      row.createSpan({ text: a.icon, attr: { style: "min-width:1.2em" } });
      const name = row.createSpan({ text: a.path, attr: { style: "flex:1;overflow-wrap:anywhere" } });
      if (a.note) name.createDiv({ text: a.note, attr: { style: "color:var(--text-muted)" } });
    }
    contentEl.createEl("p", { text: t("activity.legend"), cls: "setting-item-description" });
  }
  onClose() {
    this.contentEl.empty();
  }
}
