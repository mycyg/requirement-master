import { useCallback, useEffect, useRef, useState } from "react";
import { File as FileIcon, FolderOpen, Loader2, Plus, RefreshCw, Watch } from "lucide-react";
import { Badge, Button, Progress, Switch, toast } from "@yqgl/shared";
import { invoke } from "@/lib/tauri";
import { listen } from "@/lib/tauri";

// Status values where the submitter can still legitimately add files via
// the spec/ folder watcher. Outside this set (e.g. cancelled, accepted,
// or any worker-claimed state) we auto-stop the watcher to avoid 403/
// 400 storms when notify fires for the user's own local edits.
const WATCHABLE_STATUSES = new Set(["draft", "clarifying", "summary_ready"]);

type Attachment = {
  id: string;
  filename: string;
  size_bytes: number;
  mime: string | null;
  has_parsed_text?: boolean;
  uploaded_at?: string | null;
};

type UploadProgress = {
  req_id: string;
  op_id?: string | null;
  phase: "init" | "chunk" | "finalize" | "done" | "error";
  sent: number;
  total: number;
};

const SPEC_WATCHER_UPLOAD_KEY = "__spec-watcher__";
const MANUAL_BATCH_UPLOAD_PREFIX = "attach-batch-";
const activeManualUploads = new Map<string, Map<string, number>>();
const activeManualUploadListeners = new Set<() => void>();
let uploadProgressBridgeStarted = false;

function notifyActiveManualUploadListeners() {
  activeManualUploadListeners.forEach((listener) => listener());
}

function setActiveAttachmentUpload(reqId: string | null | undefined, opId: string, active: boolean) {
  if (!reqId) return;
  const current = activeManualUploads.get(reqId);
  let changed = false;
  if (active) {
    const next = current ?? new Map<string, number>();
    if (!next.has(opId)) {
      next.set(opId, 1);
      activeManualUploads.set(reqId, next);
      changed = true;
    }
  } else if (current?.delete(opId)) {
    changed = true;
    if (current.size === 0) activeManualUploads.delete(reqId);
  }
  if (changed) notifyActiveManualUploadListeners();
}

function incrementActiveAttachmentUpload(reqId: string | null | undefined, opId: string) {
  if (!reqId) return;
  const current = activeManualUploads.get(reqId) ?? new Map<string, number>();
  current.set(opId, (current.get(opId) ?? 0) + 1);
  activeManualUploads.set(reqId, current);
  notifyActiveManualUploadListeners();
}

function decrementActiveAttachmentUpload(reqId: string | null | undefined, opId: string) {
  if (!reqId) return;
  const current = activeManualUploads.get(reqId);
  if (!current?.has(opId)) return;
  const nextCount = (current.get(opId) ?? 1) - 1;
  if (nextCount > 0) current.set(opId, nextCount);
  else current.delete(opId);
  if (current.size === 0) activeManualUploads.delete(reqId);
  notifyActiveManualUploadListeners();
}

function setActiveManualUpload(reqId: string, opId: string) {
  setActiveAttachmentUpload(reqId, `${MANUAL_BATCH_UPLOAD_PREFIX}${opId}`, true);
}

function clearActiveManualUpload(reqId: string, opId: string) {
  setActiveAttachmentUpload(reqId, `${MANUAL_BATCH_UPLOAD_PREFIX}${opId}`, false);
}

function uploadProgressKey(progress: UploadProgress): string {
  return progress.op_id || SPEC_WATCHER_UPLOAD_KEY;
}

function syncActiveUploadProgress(progress: UploadProgress) {
  const key = uploadProgressKey(progress);
  if (progress.op_id) {
    if (progress.phase === "init") {
      if (!activeManualUploads.get(progress.req_id)?.has(key)) {
        incrementActiveAttachmentUpload(progress.req_id, key);
      }
    } else if (progress.phase === "done" || progress.phase === "error") {
      decrementActiveAttachmentUpload(progress.req_id, key);
    } else if (!activeManualUploads.get(progress.req_id)?.has(key)) {
      setActiveAttachmentUpload(progress.req_id, key, true);
    }
    return;
  }
  if (progress.phase === "init") {
    incrementActiveAttachmentUpload(progress.req_id, key);
  } else if (progress.phase === "done" || progress.phase === "error") {
    decrementActiveAttachmentUpload(progress.req_id, key);
  } else if (!hasActiveManualAttachmentUpload(progress.req_id)) {
    setActiveAttachmentUpload(progress.req_id, key, true);
  }
}

function ensureUploadProgressBridge() {
  if (uploadProgressBridgeStarted || typeof window === "undefined") return;
  uploadProgressBridgeStarted = true;
  listen<UploadProgress>("upload-progress", syncActiveUploadProgress).catch(() => {
    uploadProgressBridgeStarted = false;
  });
}

function subscribeActiveManualUploads(listener: () => void) {
  activeManualUploadListeners.add(listener);
  return () => { activeManualUploadListeners.delete(listener); };
}

export function hasActiveManualAttachmentUpload(reqId: string | null | undefined): boolean {
  return !!reqId && (activeManualUploads.get(reqId)?.size ?? 0) > 0;
}

export function useManualAttachmentUploadBusy(reqId: string | null | undefined): boolean {
  const [active, setActive] = useState(() => hasActiveManualAttachmentUpload(reqId));

  useEffect(() => {
    ensureUploadProgressBridge();
    const apply = () => setActive(hasActiveManualAttachmentUpload(reqId));
    apply();
    return subscribeActiveManualUploads(apply);
  }, [reqId]);

  return active;
}

async function openManualFiles(): Promise<string[]> {
  const mockOpen = (window as any).__YQGL_MOCK_OPEN_FILES__;
  if (typeof mockOpen === "function") {
    const picked = await mockOpen();
    return Array.isArray(picked) ? picked : picked ? [picked] : [];
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({ multiple: true, directory: false });
  return Array.isArray(picked) ? picked : picked ? [picked] : [];
}

/**
 * 提交人侧的附件面板。两种入口：
 *   1) 手动按钮 — 系统原生文件选择器 → invoke("upload_attachment", ...) → 5MB 分片
 *   2) 文件夹监听（M6） — 把 {sync_root}/{project_slug}/{code}/spec/ 当 dropbox，
 *      新增/修改的文件自动上传（只增不删）。
 */
export function FileAttachRail({ reqId, reqStatus }: { reqId: string; reqStatus?: string | null }) {
  const [items, setItems] = useState<Attachment[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [watching, setWatching] = useState(false);
  const [watcherBusy, setWatcherBusy] = useState(false);
  const uploadBusyRef = useRef(false);
  const activeManualUploadOpRef = useRef<string | null>(null);
  const watcherBusyRef = useRef(false);
  const watcherActionTokenRef = useRef(0);
  const reqIdRef = useRef(reqId);
  const refreshSeqRef = useRef(0);
  const aliveRef = useRef(true);

  const applyActiveManualUpload = useCallback(() => {
    const activeUploads = activeManualUploads.get(reqId);
    const activeOp = Array.from(activeUploads?.keys() ?? []).reduce<string | null>((found, opId) => {
      if (found) return found;
      if (opId.startsWith("attach-upload-")) return opId;
      if (opId.startsWith(`${MANUAL_BATCH_UPLOAD_PREFIX}attach-upload-`)) {
        return opId.slice(MANUAL_BATCH_UPLOAD_PREFIX.length);
      }
      return null;
    }, null);
    const active = (activeUploads?.size ?? 0) > 0;
    activeManualUploadOpRef.current = activeOp;
    uploadBusyRef.current = active;
    setBusy(active);
    if (!active) setProgress(null);
  }, [reqId]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      refreshSeqRef.current++;
      watcherActionTokenRef.current++;
      watcherBusyRef.current = false;
    };
  }, []);

  useEffect(() => {
    reqIdRef.current = reqId;
    watcherActionTokenRef.current++;
    watcherBusyRef.current = false;
    setWatcherBusy(false);
  }, [reqId]);

  // Auto-stop the spec watcher when the requirement leaves a state in
  // which submitter attachments are accepted. Otherwise the watcher keeps
  // firing on the user's local file edits and every upload 400s with
  // "cannot add attachment in status X" — wastes network + spams logs.
  useEffect(() => {
    if (!watching) return;
    if (reqStatus && !WATCHABLE_STATUSES.has(reqStatus)) {
      let alive = true;
      invoke("stop_spec_watcher", { reqId })
        .then(() => { if (alive) setWatching(false); })
        .catch(() => { /* best-effort */ });
      return () => { alive = false; };
    }
  }, [reqStatus, watching, reqId]);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    setErr(null);
    try {
      const list = await invoke<Attachment[]>("list_attachments", { reqId });
      if (!aliveRef.current || seq !== refreshSeqRef.current) return;
      setItems(list);
    } catch (e: any) {
      if (!aliveRef.current || seq !== refreshSeqRef.current) return;
      setErr(String(e));
      setItems([]);
    }
  }, [reqId]);

  useEffect(() => { refresh(); }, [refresh]);

  useEffect(() => {
    ensureUploadProgressBridge();
    applyActiveManualUpload();
    return subscribeActiveManualUploads(applyActiveManualUpload);
  }, [applyActiveManualUpload]);

  useEffect(() => {
    let alive = true;
    invoke<boolean>("spec_watcher_status", { reqId })
      .then((active) => { if (alive) setWatching(active === true); })
      .catch(() => { if (alive) setWatching(false); });
    return () => { alive = false; };
  }, [reqId]);

  const reconcileWatcher = useCallback(async (
    targetReqId = reqId,
    token = watcherActionTokenRef.current,
  ) => {
    try {
      const active = await invoke<boolean>("spec_watcher_status", { reqId: targetReqId });
      if (aliveRef.current && reqIdRef.current === targetReqId && watcherActionTokenRef.current === token) {
        setWatching(active === true);
      }
    } catch {
      if (aliveRef.current && reqIdRef.current === targetReqId && watcherActionTokenRef.current === token) {
        setWatching(false);
      }
    }
  }, [reqId]);

  // Subscribe to chunk-upload progress events. The `alive` flag protects
  // against the case where the component unmounts BEFORE `listen` resolves —
  // without it the listener would register after cleanup ran and never be
  // disposed (subscription leak across navigations).
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    listen<UploadProgress>("upload-progress", (p) => {
      // Inner alive guard: an event can land between unmount and `off()`
      // (e.g. the "done" event fires as the user navigates away mid-upload).
      // Without this we'd setState on an unmounted component and fire a
      // wasted list_attachments whose result is discarded.
      if (!alive || p.req_id !== reqId) return;
      const activeManualOp = activeManualUploadOpRef.current;
      if (p.op_id && activeManualOp && p.op_id !== activeManualOp) {
        return;
      }
      setProgress(p);
      if (p.phase === "done") {
        setProgress(null);
        refresh();
      }
    }).then((d) => {
      if (!alive) d(); else off = d;
    });
    return () => { alive = false; if (off) off(); };
  }, [reqId, refresh]);

  const pickAndUpload = async () => {
    if (uploadBusyRef.current || activeManualUploads.has(reqId)) return;
    const opId = newOperationId("attach-upload");
    uploadBusyRef.current = true;
    activeManualUploadOpRef.current = opId;
    setActiveManualUpload(reqId, opId);
    setErr(null);
    setBusy(true);
    try {
      // Native file picker via tauri-plugin-dialog. Multi-select OK.
      const paths = await openManualFiles();
      if (paths.length === 0) return;

      // Upload sequentially. The whole manual batch shares one op id so a
      // remounted detail page can keep the button disabled until the batch ends.
      const results: Array<{ ok: true } | { ok: false; reason: unknown }> = [];
      for (const p of paths) {
        try {
          await invoke("upload_attachment", { reqId, filePath: p, opId });
          results.push({ ok: true });
        } catch (reason) {
          results.push({ ok: false, reason });
        }
      }
      const ok = results.filter((r) => r.ok).length;
      const fail = paths.length - ok;
      if (aliveRef.current && activeManualUploadOpRef.current === opId) {
        if (fail === 0) {
          toast({ title: `已上传 ${ok} 个文件`, tone: "success" });
        } else {
          const firstErr = results.find((r): r is { ok: false; reason: unknown } => !r.ok);
          toast({
            title: `上传完成 ${ok}/${paths.length}`,
            description: `${fail} 个失败${firstErr ? `：${String(firstErr.reason).slice(0, 100)}` : ""}`,
            tone: "warn",
          });
        }
      }
      await refresh();
    } catch (e: any) {
      if (aliveRef.current && activeManualUploadOpRef.current === opId) {
        setErr(String(e));
        toast({ title: "上传失败", description: String(e), tone: "error" });
      }
    } finally {
      if (activeManualUploadOpRef.current === opId) {
        activeManualUploadOpRef.current = null;
        uploadBusyRef.current = false;
        if (aliveRef.current) {
          setBusy(false);
          setProgress(null);
        }
      }
      clearActiveManualUpload(reqId, opId);
    }
  };

  const toggleWatcher = async (next: boolean) => {
    if (watcherBusyRef.current) return;
    const actionReqId = reqIdRef.current;
    const token = ++watcherActionTokenRef.current;
    const isCurrent = () =>
      aliveRef.current && reqIdRef.current === actionReqId && watcherActionTokenRef.current === token;
    watcherBusyRef.current = true;
    setWatcherBusy(true);
    try {
      if (next) {
        await invoke("start_spec_watcher", { reqId: actionReqId });
        if (!isCurrent()) return;
        toast({ title: "已开启文件夹监听", description: "spec/ 文件夹里新增/修改的文件会自动上传。", tone: "info" });
      } else {
        await invoke("stop_spec_watcher", { reqId: actionReqId });
        if (!isCurrent()) return;
      }
      setWatching(next);
    } catch (e: any) {
      if (!isCurrent()) return;
      toast({ title: next ? "开启失败" : "关闭失败", description: String(e), tone: "error" });
      await reconcileWatcher(actionReqId, token);
    } finally {
      if (isCurrent()) {
        watcherBusyRef.current = false;
        setWatcherBusy(false);
      }
    }
  };

  const openSpecFolder = async () => {
    try {
      await invoke("open_spec_folder", { reqId });
    } catch (e: any) {
      toast({ title: "打不开文件夹", description: String(e), tone: "error" });
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <Button variant="accent" size="sm" leftIcon={<Plus className="h-3.5 w-3.5" />} onClick={pickAndUpload} disabled={busy}>
          添加附件
        </Button>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={refresh} leftIcon={<RefreshCw className="h-3.5 w-3.5" />}>
            刷新
          </Button>
        </div>
      </div>

      <div className="glass-sunken p-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <Watch className="h-4 w-4 text-ink-muted shrink-0" />
          <div className="min-w-0">
            <div className="text-body-sm text-ink">把 spec 文件夹当我的草稿箱</div>
            <div className="text-caption text-ink-muted truncate">
              新增 / 修改的文件自动同步过来（不删远端）。
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Button variant="ghost" size="sm" leftIcon={<FolderOpen className="h-3.5 w-3.5" />} onClick={openSpecFolder}>
            打开
          </Button>
          <Switch
            checked={watching}
            disabled={watcherBusy}
            onChange={(e) => toggleWatcher(e.target.checked)}
            aria-label="文件夹监听"
          />
        </div>
      </div>

      {progress && progress.total > 0 && (
        <div className="glass-quiet p-3 space-y-2">
          <div className="flex items-center justify-between text-caption text-ink-muted">
            <span className="flex items-center gap-1.5">
              <Loader2 className="h-3 w-3 animate-spin" />
              {progress.phase === "init" ? "请求授权…" : progress.phase === "finalize" ? "拼装中…" : "上传中"}
            </span>
            <span>{Math.round((progress.sent / progress.total) * 100)}%</span>
          </div>
          <Progress value={(progress.sent / progress.total) * 100} size="sm" tone="accent" />
        </div>
      )}

      {err && <div className="text-caption text-error">{err}</div>}

      {items === null ? (
        <div className="text-caption text-ink-faint text-center py-4">加载附件列表中…</div>
      ) : items.length === 0 ? (
        <div className="text-caption text-ink-faint text-center py-4">
          还没有附件。文档、设计稿、参考截图都可以丢进来。
        </div>
      ) : (
        <ul className="glass-sunken divide-y divide-line/60 overflow-hidden rounded-md">
          {items.map((a) => (
            <li key={a.id} className="flex items-center justify-between px-3 py-2 gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <FileIcon className="h-4 w-4 text-ink-faint shrink-0" />
                <span className="text-body-sm text-ink truncate">{a.filename}</span>
                <span className="text-caption text-ink-faint shrink-0">
                  {(a.size_bytes / 1024).toFixed(1)} KB
                </span>
                {a.has_parsed_text && <Badge tone="success" size="xs">已解析</Badge>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function newOperationId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
