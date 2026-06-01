import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  ArrowLeft,
  CloudDownload,
  CloudUpload,
  Download,
  File as FileIcon,
  FolderKanban,
  Folder as FolderIcon,
  Loader2,
  Mic2,
  PackageCheck,
  Plus,
  RefreshCw,
} from "lucide-react";
import { Button, Card, EmptyState, Progress, Skeleton, StatusBadge, toast } from "@yqgl/shared";
import { invoke, listen, clientJson } from "@/lib/tauri";

type Project = { id: string; name: string; slug: string };

type DriveItem = {
  id: string;
  name: string;
  kind: "folder" | "file";
  size_bytes?: number | null;
  mime?: string | null;
  updated_at?: string | null;
};

type DriveList = {
  items: DriveItem[];
  current?: { id: string | null; name: string } | null;
};

type UploadProgress = {
  req_id: string;
  op_id?: string | null;
  phase: string;
  sent: number;
  total: number;
};

type DriveSyncProgress = {
  project_id: string;
  op_id?: string | null;
  phase: string;
  percent: number;
};

type ProjectDelivery = {
  delivery_id: string;
  requirement_id: string;
  requirement_code: string;
  requirement_title: string | null;
  requirement_status: string;
  round: number;
  package_size: number;
  file_count: number;
  submitted_by_nickname: string;
  review_passed: boolean;
  created_at: string;
};

const activeDeliveryDownloads = new Map<string, string>();
const activeDeliveryDownloadListeners = new Set<() => void>();
const activeDriveUploads = new Map<string, string>();
const activeDriveUploadListeners = new Set<() => void>();
const activeDriveSyncs = new Map<string, string>();
const activeDriveSyncListeners = new Set<() => void>();

function setActiveDeliveryDownload(requirementId: string, deliveryId: string | null) {
  if (deliveryId) activeDeliveryDownloads.set(requirementId, deliveryId);
  else activeDeliveryDownloads.delete(requirementId);
  activeDeliveryDownloadListeners.forEach((listener) => listener());
}

function subscribeActiveDeliveryDownloads(listener: () => void) {
  activeDeliveryDownloadListeners.add(listener);
  return () => { activeDeliveryDownloadListeners.delete(listener); };
}

function setActiveDriveUpload(projectId: string, opId: string | null) {
  if (opId) activeDriveUploads.set(projectId, opId);
  else activeDriveUploads.delete(projectId);
  activeDriveUploadListeners.forEach((listener) => listener());
}

function subscribeActiveDriveUploads(listener: () => void) {
  activeDriveUploadListeners.add(listener);
  return () => { activeDriveUploadListeners.delete(listener); };
}

function setActiveDriveSync(projectId: string, opId: string | null) {
  if (opId) activeDriveSyncs.set(projectId, opId);
  else activeDriveSyncs.delete(projectId);
  activeDriveSyncListeners.forEach((listener) => listener());
}

function subscribeActiveDriveSyncs(listener: () => void) {
  activeDriveSyncListeners.add(listener);
  return () => { activeDriveSyncListeners.delete(listener); };
}

function hasActiveProjectDriveAction(projectId: string | null | undefined): boolean {
  return !!projectId && (activeDriveUploads.has(projectId) || activeDriveSyncs.has(projectId));
}

async function openDriveFiles(): Promise<string[]> {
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
 * 派活 Space 的「项目网盘」路由。两种入口形态：
 *  - /p              → 项目列表，点一个进入它的网盘
 *  - /p/:projectId   → 该项目的根目录列表 + 上传按钮
 *
 * 这是最小可用版本 —— 只展示根目录、只支持上传到根、不做层级浏览。
 * Web 端有完整的网盘交互；这里主要是为了让客户端用户也能丢规格文档。
 */
export function ProjectDrive() {
  const nav = useNavigate();
  const { projectId } = useParams<{ projectId?: string }>();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [items, setItems] = useState<DriveItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [syncProgress, setSyncProgress] = useState<DriveSyncProgress | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [deliveries, setDeliveries] = useState<ProjectDelivery[] | null>(null);
  const [dlBusy, setDlBusy] = useState<string | null>(null);
  const uploadBusyRef = useRef(false);
  const uploadTokenRef = useRef(0);
  const uploadProgressSeqRef = useRef(0);
  const activeUploadRef = useRef<{ projectId: string; opId: string } | null>(null);
  const syncBusyRef = useRef(false);
  const syncTokenRef = useRef(0);
  const syncProgressSeqRef = useRef(0);
  const activeSyncRef = useRef<{ projectId: string; opId: string } | null>(null);
  const projectIdRef = useRef<string | undefined>(projectId);
  const dlBusyRef = useRef<string | null>(null);
  const aliveRef = useRef(true);
  const stillOnProject = (activeProjectId: string | undefined) =>
    aliveRef.current && projectIdRef.current === activeProjectId;

  const applyActiveDriveSync = () => {
    if (!aliveRef.current) return;
    const currentProjectId = projectIdRef.current;
    const activeOpId = currentProjectId ? activeDriveSyncs.get(currentProjectId) : null;
    setSyncBusy(!!activeOpId);
    syncBusyRef.current = !!activeOpId;
    if (currentProjectId && activeOpId) {
      activeSyncRef.current = { projectId: currentProjectId, opId: activeOpId };
    } else {
      activeSyncRef.current = null;
      setSyncProgress(null);
    }
  };

  const applyActiveDriveUpload = () => {
    if (!aliveRef.current) return;
    const currentProjectId = projectIdRef.current;
    const activeOpId = currentProjectId ? activeDriveUploads.get(currentProjectId) : null;
    uploadBusyRef.current = !!activeOpId;
    setBusy(!!activeOpId);
    if (currentProjectId && activeOpId) {
      activeUploadRef.current = { projectId: currentProjectId, opId: activeOpId };
    } else {
      activeUploadRef.current = null;
      setProgress(null);
    }
  };

  const applyActiveDeliveryDownload = () => {
    if (!aliveRef.current) return;
    const active = deliveries?.find((d) => activeDeliveryDownloads.get(d.requirement_id) === d.delivery_id) ?? null;
    dlBusyRef.current = active?.delivery_id ?? null;
    setDlBusy(active?.delivery_id ?? null);
  };

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      uploadTokenRef.current++;
      syncTokenRef.current++;
      uploadProgressSeqRef.current++;
      syncProgressSeqRef.current++;
      activeUploadRef.current = null;
      activeSyncRef.current = null;
      uploadBusyRef.current = false;
      syncBusyRef.current = false;
      dlBusyRef.current = null;
    };
  }, []);
  useEffect(() => { projectIdRef.current = projectId; }, [projectId]);
  useEffect(() => {
    uploadTokenRef.current++;
    syncTokenRef.current++;
    uploadProgressSeqRef.current++;
    syncProgressSeqRef.current++;
    const activeUploadOpId = projectId ? activeDriveUploads.get(projectId) : null;
    setProgress(null);
    setBusy(!!activeUploadOpId);
    uploadBusyRef.current = !!activeUploadOpId;
    activeUploadRef.current = projectId && activeUploadOpId ? { projectId, opId: activeUploadOpId } : null;
    const activeOpId = projectId ? activeDriveSyncs.get(projectId) : null;
    setSyncProgress(null);
    setSyncBusy(!!activeOpId);
    syncBusyRef.current = !!activeOpId;
    activeSyncRef.current = projectId && activeOpId ? { projectId, opId: activeOpId } : null;
    dlBusyRef.current = null;
    setDlBusy(null);
  }, [projectId]);

  useEffect(() => {
    applyActiveDriveUpload();
    return subscribeActiveDriveUploads(applyActiveDriveUpload);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    applyActiveDeliveryDownload();
    return subscribeActiveDeliveryDownloads(applyActiveDeliveryDownload);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deliveries, projectId]);

  useEffect(() => {
    applyActiveDriveSync();
    return subscribeActiveDriveSyncs(applyActiveDriveSync);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    invoke<Project[]>("list_my_projects")
      .then(setProjects)
      .catch((e) => setErr(`项目列表加载失败：${e}`));
  }, []);

  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    listen<DriveSyncProgress>("drive-sync-progress", (p) => {
      if (!alive || p.project_id !== projectIdRef.current) return;
      const active = activeSyncRef.current;
      if (!active || active.projectId !== p.project_id || active.opId !== p.op_id) return;
      const seq = ++syncProgressSeqRef.current;
      setSyncProgress(p);
      if (p.phase === "done") {
        if (activeDriveSyncs.get(p.project_id) === p.op_id) {
          setActiveDriveSync(p.project_id, null);
        }
        if (activeSyncRef.current?.projectId === p.project_id && activeSyncRef.current.opId === p.op_id) {
          syncBusyRef.current = false;
          setSyncBusy(false);
          activeSyncRef.current = null;
        }
        setTimeout(() => {
          if (alive && syncProgressSeqRef.current === seq && p.project_id === projectIdRef.current) {
            setSyncProgress(null);
          }
        }, 900);
      }
    }).then((d) => {
      if (!alive) { d(); return; }
      off = d;
    });
    return () => { alive = false; if (off) off(); };
  }, []);

  useEffect(() => {
    if (!projectId) { setItems(null); return; }
    setErr(null);
    // Guard against fast project-switch races — if the user clicks A then
    // immediately B, the slower A response would overwrite B's items.
    let alive = true;
    invoke<DriveList>("list_drive_root", { projectId })
      .then((d) => { if (alive) setItems(d.items ?? []); })
      .catch((e) => { if (alive) { setErr(String(e)); setItems([]); } });
    return () => { alive = false; };
  }, [projectId]);

  // Read-only deliverables for this project (latest delivery per requirement).
  useEffect(() => {
    if (!projectId) { setDeliveries(null); return; }
    let alive = true;
    clientJson<ProjectDelivery[]>(`/api/projects/${projectId}/deliveries`)
      .then((d) => { if (alive) setDeliveries(d); })
      .catch(() => { if (alive) setDeliveries([]); });
    return () => { alive = false; };
  }, [projectId]);

  const downloadDelivery = async (d: ProjectDelivery) => {
    if (dlBusyRef.current || activeDeliveryDownloads.has(d.requirement_id)) return;
    const activeProjectId = projectIdRef.current;
    const activeRequirementId = d.requirement_id;
    const activeDeliveryId = d.delivery_id;
    setActiveDeliveryDownload(d.requirement_id, d.delivery_id);
    dlBusyRef.current = activeDeliveryId;
    setDlBusy(activeDeliveryId);
    const stillCurrent = () =>
      aliveRef.current &&
      projectIdRef.current === activeProjectId &&
      activeDeliveryDownloads.get(activeRequirementId) === activeDeliveryId;
    try {
      const res = await invoke<{ saved_path?: string }>("download_delivery", {
        reqId: activeRequirementId,
        deliveryId: activeDeliveryId,
      });
      if (stillCurrent()) {
        toast({ title: "已下载到本地", description: res?.saved_path || "", tone: "success" });
      }
    } catch (e: any) {
      if (stillCurrent()) {
        toast({ title: "下载失败", description: String(e), tone: "error" });
      }
    } finally {
      if (activeDeliveryDownloads.get(activeRequirementId) === activeDeliveryId) {
        setActiveDeliveryDownload(activeRequirementId, null);
      }
      if (dlBusyRef.current === activeDeliveryId && projectIdRef.current === activeProjectId) {
        dlBusyRef.current = null;
        if (aliveRef.current) setDlBusy(null);
      }
    }
  };

  // upload progress
  useEffect(() => {
    // `alive` guards against fast unmount: in React StrictMode dev mode (and
    // genuine fast navigation), this effect's cleanup can run BEFORE listen()
    // resolves, leaving `off` undefined. The async resolve then registers a
    // listener with no one to clean it up. Mirror FileAttachRail's pattern.
    let alive = true;
    let off: (() => void) | undefined;
    listen<UploadProgress>("drive-upload-progress", (p) => {
      if (!alive || p.req_id !== projectIdRef.current) return;
      const active = activeUploadRef.current;
      if (!active || active.projectId !== p.req_id || active.opId !== p.op_id) return;
      const seq = ++uploadProgressSeqRef.current;
      setProgress(p);
      if (p.phase === "done") {
        setTimeout(() => {
          if (alive && uploadProgressSeqRef.current === seq && p.req_id === projectIdRef.current && activeUploadRef.current?.opId === p.op_id) {
            setProgress(null);
          }
        }, 600);
      }
    }).then((d) => {
      if (!alive) { d(); return; }
      off = d;
    });
    return () => { alive = false; if (off) off(); };
  }, []);

  const currentProject = projects?.find((p) => p.id === projectId) || null;
  const uploadDisabled = busy || syncBusy || (!!projectId && activeDriveSyncs.has(projectId));
  const syncDisabled = syncBusy || busy || (!!projectId && activeDriveUploads.has(projectId));

  const reloadDrive = async (activeProjectId: string) => {
    setErr(null);
    try {
      const d = await invoke<DriveList>("list_drive_root", { projectId: activeProjectId });
      if (stillOnProject(activeProjectId)) setItems(d.items ?? []);
    } catch (e: any) {
      if (stillOnProject(activeProjectId)) setErr(String(e));
    }
  };

  const pickAndUpload = async () => {
    const activeProjectId = projectId;
    if (
      !activeProjectId ||
      uploadBusyRef.current ||
      syncBusyRef.current ||
      hasActiveProjectDriveAction(activeProjectId)
    ) return;
    const opId = newOperationId("drive-upload");
    const token = ++uploadTokenRef.current;
    let uploadedCount = 0;
    uploadBusyRef.current = true;
    setActiveDriveUpload(activeProjectId, opId);
    activeUploadRef.current = { projectId: activeProjectId, opId };
    setErr(null);
    setBusy(true);
    const refreshAfterUpload = async () => {
      try {
        const fresh = await invoke<DriveList>("list_drive_root", { projectId: activeProjectId });
        if (stillOnProject(activeProjectId)) setItems(fresh.items ?? []);
      } catch (refreshErr: any) {
        if (stillOnProject(activeProjectId)) setErr(String(refreshErr));
        throw refreshErr;
      }
    };
    try {
      const paths = await openDriveFiles();
      if (paths.length === 0) { return; }
      for (const p of paths) {
        await invoke("upload_drive_item", { projectId: activeProjectId, filePath: p, opId });
        uploadedCount += 1;
      }
      try {
        await refreshAfterUpload();
      } catch (refreshErr: any) {
        if (stillOnProject(activeProjectId)) {
          toast({
            title: "上传完成，列表刷新失败",
            description: String(refreshErr),
            tone: "warn",
          });
        }
        return;
      }
      if (stillOnProject(activeProjectId)) {
        toast({ title: `已上传 ${paths.length} 个文件`, tone: "success" });
      }
    } catch (e: any) {
      if (uploadedCount > 0) {
        try {
          await refreshAfterUpload();
        } catch {
          // Keep the original upload error as the toast/detail; refreshAfterUpload
          // already surfaced list refresh failure in the inline error area.
        }
      }
      if (stillOnProject(activeProjectId)) setErr(String(e));
      if (stillOnProject(activeProjectId)) {
        toast({
          title: uploadedCount > 0 ? `已上传 ${uploadedCount} 个，后续失败` : "上传失败",
          description: String(e),
          tone: "error",
        });
      }
    } finally {
      if (activeDriveUploads.get(activeProjectId) === opId) {
        setActiveDriveUpload(activeProjectId, null);
      }
      if (uploadTokenRef.current === token) {
        uploadBusyRef.current = false;
        if (stillOnProject(activeProjectId)) {
          setBusy(false);
          setProgress(null);
        }
      }
    }
  };

  const syncToLocal = async () => {
    if (
      !projectId ||
      syncBusyRef.current ||
      uploadBusyRef.current ||
      hasActiveProjectDriveAction(projectId)
    ) return;
    const activeProjectId = projectId;
    const opId = newOperationId("drive-sync");
    const token = ++syncTokenRef.current;
    syncBusyRef.current = true;
    setActiveDriveSync(activeProjectId, opId);
    activeSyncRef.current = { projectId: activeProjectId, opId };
    setSyncBusy(true);
    setErr(null);
    try {
      await invoke("trigger_drive_sync", { projectId: activeProjectId, opId });
      if (stillOnProject(activeProjectId) && syncTokenRef.current === token) {
        setSyncProgress(null);
        toast({ title: "网盘同步完成", description: "已下载到本地项目网盘目录。", tone: "success" });
      }
    } catch (e: any) {
      if (stillOnProject(activeProjectId) && syncTokenRef.current === token) {
        activeSyncRef.current = null;
        setSyncProgress(null);
        toast({ title: "同步失败", description: String(e), tone: "error" });
      }
    } finally {
      if (activeDriveSyncs.get(activeProjectId) === opId) {
        setActiveDriveSync(activeProjectId, null);
      }
      const currentOp =
        activeSyncRef.current?.projectId === activeProjectId && activeSyncRef.current.opId === opId;
      if (stillOnProject(activeProjectId) && (syncTokenRef.current === token || currentOp)) {
        setSyncBusy(false);
        syncBusyRef.current = false;
        setSyncProgress(null);
        if (activeSyncRef.current?.projectId === activeProjectId && activeSyncRef.current.opId === opId) {
          activeSyncRef.current = null;
        }
      }
    }
  };

  // No projectId — show project picker
  if (!projectId) {
    return (
      <div className="flex-1 overflow-auto p-6">
        <header className="mb-5">
          <h1 className="text-h2 text-ink">项目网盘</h1>
          <p className="text-body-sm text-ink-muted mt-1">
            选一个项目，进入它的共享文件区。
          </p>
        </header>

        {err && <div className="glass p-4 text-error mb-4">{err}</div>}

        {projects === null ? (
          <div className="space-y-2">
            <Skeleton height="h-16" rounded="md" />
            <Skeleton height="h-16" rounded="md" />
          </div>
        ) : projects.length === 0 ? (
          <EmptyState title="你还没加入任何项目" description="可以让管理员把你加进项目。" />
        ) : (
          <div className="grid sm:grid-cols-2 gap-3">
            {projects.map((p) => (
              <Card
                key={p.id}
                interactive
                onClick={() => nav(`/p/${p.id}`)}
                className="flex items-center gap-3"
              >
                <div className="grid h-10 w-10 place-items-center rounded-md bg-accent-soft text-accent">
                  <FolderKanban className="h-5 w-5" />
                </div>
                <div className="min-w-0">
                  <div className="text-body text-ink truncate">{p.name}</div>
                  <div className="text-caption text-ink-muted truncate">{p.slug}</div>
                </div>
              </Card>
            ))}
          </div>
        )}
      </div>
    );
  }

  // Project drive root list
  return (
    <div className="flex-1 overflow-auto p-6">
      <button
        onClick={() => nav("/p")}
        className="inline-flex items-center gap-1.5 text-body-sm text-ink-muted hover:text-ink mb-4"
      >
        <ArrowLeft className="h-4 w-4" /> 返回项目列表
      </button>

      <header className="mb-5 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h1 className="truncate text-h2 text-ink">
            {currentProject?.name ?? "项目网盘"}
          </h1>
          <p className="text-body-sm text-ink-muted mt-1">
            团队共享文件，所有成员可见。
          </p>
        </div>
        <div className="flex flex-wrap gap-2 sm:justify-end">
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<Mic2 className="h-3.5 w-3.5" />}
            onClick={() => nav(`/p/${projectId}/meetings`)}
          >
            会议纪要
          </Button>
          <Button
            variant="ghost"
            size="sm"
            leftIcon={<RefreshCw className="h-3.5 w-3.5" />}
            onClick={() => {
              void reloadDrive(projectId);
            }}
          >
            刷新
          </Button>
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<CloudDownload className="h-3.5 w-3.5" />}
            loading={syncBusy}
            disabled={syncDisabled}
            onClick={syncToLocal}
          >
            同步到本地
          </Button>
          <Button
            variant="accent"
            size="sm"
            leftIcon={<Plus className="h-3.5 w-3.5" />}
            loading={busy}
            disabled={uploadDisabled}
            onClick={pickAndUpload}
          >
            上传文件
          </Button>
        </div>
      </header>

      {progress && progress.total > 0 && (
        <Card variant="glass-quiet" padding="md" className="mb-4">
          <div className="flex items-center justify-between text-caption text-ink-muted mb-1">
            <span className="flex items-center gap-1.5">
              <Loader2 className="h-3 w-3 animate-spin" />
              {progress.phase === "finalize" ? "拼装中…" : "上传中"}
            </span>
            <span>{Math.round((progress.sent / progress.total) * 100)}%</span>
          </div>
          <Progress value={(progress.sent / progress.total) * 100} size="sm" tone="accent" />
        </Card>
      )}

      {syncProgress && (
        <Card variant="glass-quiet" padding="md" className="mb-4">
          <div className="flex items-center justify-between text-caption text-ink-muted mb-1">
            <span className="flex items-center gap-1.5">
              <Loader2 className="h-3 w-3 animate-spin" />
              同步中
            </span>
            <span>{syncProgress.percent}%</span>
          </div>
          <Progress value={syncProgress.percent} size="sm" tone="accent" />
        </Card>
      )}

      {err && <div className="glass p-4 text-error mb-4">{err}</div>}

      {items === null ? (
        <div className="space-y-2">
          <Skeleton height="h-12" rounded="md" />
          <Skeleton height="h-12" rounded="md" />
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          title="网盘是空的"
          description="点右上「上传文件」上传你的第一份共享文档。"
          action={
            <Button
              variant="accent"
              size="sm"
              leftIcon={<CloudUpload className="h-3.5 w-3.5" />}
              loading={busy}
              disabled={uploadDisabled}
              onClick={pickAndUpload}
            >
              上传文件
            </Button>
          }
        />
      ) : (
        <ul className="glass-quiet divide-y divide-line/60 rounded-md overflow-hidden">
          {items.map((it) => (
            <li key={it.id} className="flex items-center justify-between px-4 py-3 gap-3">
              <div className="flex items-center gap-3 min-w-0">
                {it.kind === "folder"
                  ? <FolderIcon className="h-4 w-4 text-warn shrink-0" />
                  : <FileIcon className="h-4 w-4 text-ink-faint shrink-0" />}
                <span className="text-body-sm text-ink truncate">{it.name}</span>
              </div>
              <span className="text-caption text-ink-faint shrink-0">
                {it.size_bytes ? `${(it.size_bytes / 1024).toFixed(1)} KB` : it.kind === "folder" ? "目录" : ""}
              </span>
            </li>
          ))}
        </ul>
      )}

      {deliveries && deliveries.length > 0 && (
        <div className="mt-6">
          <div className="flex items-center gap-2 mb-3">
            <PackageCheck className="h-4 w-4 text-success" />
            <h2 className="text-h4 text-ink">交付物</h2>
            <span className="text-caption text-ink-faint">只读 · 来自需求交付</span>
          </div>
          <ul className="glass-quiet divide-y divide-line/60 rounded-md overflow-hidden">
            {deliveries.map((d) => (
              <li key={d.delivery_id} className="flex items-center justify-between px-4 py-3 gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-caption text-ink-faint">{d.requirement_code}</span>
                    <StatusBadge status={d.requirement_status} size="sm" />
                    {d.review_passed === false && (
                      <span className="rounded-full border border-warn/40 bg-warn/10 px-1.5 py-0.5 text-[10px] font-medium text-warn">
                        未通过复审·草稿
                      </span>
                    )}
                  </div>
                  <div className="text-body-sm text-ink truncate">{d.requirement_title || "(未命名)"}</div>
                  <div className="text-caption text-ink-muted">
                    第 {d.round} 轮 · {d.file_count} 个文件 · {(d.package_size / 1024).toFixed(0)} KB · {d.submitted_by_nickname}
                  </div>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={<Download className="h-3.5 w-3.5" />}
                  loading={dlBusy === d.delivery_id}
                  disabled={!!dlBusy && dlBusy !== d.delivery_id}
                  onClick={() => downloadDelivery(d)}
                >
                  下载
                </Button>
              </li>
            ))}
          </ul>
        </div>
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
