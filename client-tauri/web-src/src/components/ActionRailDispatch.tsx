import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Check,
  Crown,
  Download,
  FileText,
  FolderOpen,
  PackageOpen,
  Plus,
  Rocket,
  RotateCcw,
  Send,
  Trash2,
  UserCog,
} from "lucide-react";
import { Button, Card, Modal, Textarea, toast, isSubmitter, isAdmin } from "@yqgl/shared";
import type { Requirement } from "@yqgl/shared";
import { invoke } from "@/lib/tauri";
import { AssigneeSelector } from "@/components/AssigneeSelector";
import {
  FileAttachRail,
  hasActiveManualAttachmentUpload,
  useManualAttachmentUploadBusy,
} from "@/components/FileAttachRail";

/**
 * 派活 Space 在 TaskDetail 里挂载的操作面板。根据 status 给出不同入口：
 *  - draft / clarifying / summary_ready: 编辑分派 + 投递
 *  - ready: 重新分派 + 撤回
 *  - claimed / doing: 改分派、催进度（只读状态显示）
 *  - delivered: ★ 验收 / 打回（核心动作）
 *  - revision_requested / accepted: 只读总结
 *
 * 验收 / 打回 的核心交互特意做得显眼 —— 顶部 hero 卡片 + accent 渐变背景 +
 * 一键打开本地交付目录，避免提交人忘了点。
 */
type Me = { id: string; nickname: string; is_admin?: boolean } | null;
type Props = {
  req: Requirement;
  me: Me;
  onChange: () => void;
};

export function ActionRailDispatch({ req, me, onChange }: Props) {
  const nav = useNavigate();
  const [submitOpen, setSubmitOpen] = useState(false);
  const [assigneesOpen, setAssigneesOpen] = useState(false);
  const [assigneesSaving, setAssigneesSaving] = useState(false);
  const [reviseOpen, setReviseOpen] = useState(false);
  const [acceptOpen, setAcceptOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const actionBusyRef = useRef(false);
  const reqIdRef = useRef(req.id);
  const actionTokenRef = useRef(0);
  const sideActionTokenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionTokenRef.current++;
      sideActionTokenRef.current++;
      actionBusyRef.current = false;
    };
  }, []);

  useEffect(() => {
    reqIdRef.current = req.id;
    actionTokenRef.current++;
    sideActionTokenRef.current++;
    actionBusyRef.current = false;
    setBusy(false);
    setAssigneesSaving(false);
  }, [req.id]);

  const meIsSubmitter = isSubmitter(req, me);
  const meIsAdmin = isAdmin(me);
  const manualAttachmentBusy = useManualAttachmentUploadBusy(req.id);
  // Submitters always; admins also (they can manage anyone's requirements).
  if (!meIsSubmitter && !meIsAdmin) return null;

  const actionInFlight = busy || actionBusyRef.current;
  const closeSubmit = () => { if (!actionBusyRef.current) setSubmitOpen(false); };
  const closeAccept = () => { if (!actionBusyRef.current) setAcceptOpen(false); };
  const closeRevise = () => { if (!actionBusyRef.current) setReviseOpen(false); };

  const runExclusive = async (actionReqId: string, fn: (isCurrent: () => boolean) => Promise<void>) => {
    if (actionBusyRef.current) return;
    const token = ++actionTokenRef.current;
    const isCurrent = () => mountedRef.current && reqIdRef.current === actionReqId && actionTokenRef.current === token;
    actionBusyRef.current = true;
    setBusy(true);
    try {
      await fn(isCurrent);
    } finally {
      if (isCurrent()) {
        actionBusyRef.current = false;
        setBusy(false);
      }
    }
  };

  const toastCurrentActionError = (actionReqId: string, actionToken: number, title: string, error: unknown) => {
    if (mountedRef.current && reqIdRef.current === actionReqId && actionTokenRef.current === actionToken) {
      toast({ title, description: String(error), tone: "error" });
    }
  };

  const submit = async () => {
    const actionReqId = req.id;
    if (hasActiveManualAttachmentUpload(actionReqId)) {
      toast({ title: "附件还在上传中", description: "等上传完成后再投递，避免漏文件。", tone: "warn" });
      return;
    }
    const actionToken = actionTokenRef.current + 1;
    await runExclusive(actionReqId, async (isCurrent) => {
      await invoke("submit_requirement", { reqId: actionReqId });
      if (!isCurrent()) return;
      toast({ title: "已投递", description: "等接单人接走，会在「投递池」里看到。", tone: "success" });
      setSubmitOpen(false);
      onChange();
    }).catch((e: any) => {
      toastCurrentActionError(actionReqId, actionToken, "投递失败", e);
    });
  };

  const acceptIt = async (note: string) => {
    const actionReqId = req.id;
    const actionToken = actionTokenRef.current + 1;
    await runExclusive(actionReqId, async (isCurrent) => {
      await invoke("accept_requirement", { reqId: actionReqId, note: note || null });
      if (!isCurrent()) return;
      toast({ title: "验收通过", description: "需求已归档。", tone: "success" });
      setAcceptOpen(false);
      onChange();
    }).catch((e: any) => {
      toastCurrentActionError(actionReqId, actionToken, "验收失败", e);
    });
  };

  const reviseIt = async (reason: string) => {
    if (!reason.trim()) {
      toast({ title: "请写一下哪里需要返工", tone: "warn" });
      return;
    }
    const actionReqId = req.id;
    const actionToken = actionTokenRef.current + 1;
    await runExclusive(actionReqId, async (isCurrent) => {
      await invoke("request_revision", { reqId: actionReqId, reasonMd: reason.trim() });
      if (!isCurrent()) return;
      toast({ title: "已打回返工", description: "接单人会收到通知。", tone: "info" });
      setReviseOpen(false);
      onChange();
    }).catch((e: any) => {
      toastCurrentActionError(actionReqId, actionToken, "打回失败", e);
    });
  };

  const downloadDelivery = async () => {
    const actionReqId = req.id;
    const actionToken = actionTokenRef.current + 1;
    await runExclusive(actionReqId, async (isCurrent) => {
      await invoke("download_delivery", { reqId: actionReqId });
      if (!isCurrent()) return;
      toast({ title: "已发起下载", description: "查看本地交付目录可看到 zip 文件。", tone: "info" });
    }).catch((e: any) => {
      toastCurrentActionError(actionReqId, actionToken, "下载失败", e);
    });
  };

  const deleteIt = async () => {
    if (actionBusyRef.current) return;
    const actionReqId = req.id;
    if (!confirm(`确定彻底删除需求「${req.code} · ${req.title || "未命名"}」吗？此操作不可撤销。`)) return;
    const actionToken = actionTokenRef.current + 1;
    await runExclusive(actionReqId, async (isCurrent) => {
      await invoke("delete_requirement", { reqId: actionReqId });
      if (!isCurrent()) return;
      toast({ title: "已删除", tone: "info" });
      nav("/");
    }).catch((e: any) => {
      toastCurrentActionError(actionReqId, actionToken, "删除失败", e);
    });
  };

  const openDeliveryFolder = async () => {
    if (actionBusyRef.current) return;
    const actionReqId = req.id;
    const token = ++sideActionTokenRef.current;
    const projectSlug = req.project_slug;
    const code = req.code;
    const isCurrent = () => mountedRef.current && reqIdRef.current === actionReqId && sideActionTokenRef.current === token;
    try {
      const cfg = await invoke<{ sync_root: string }>("get_config");
      if (!isCurrent()) return;
      await invoke("open_folder", {
        path: `${cfg.sync_root}\\${projectSlug}\\${code}\\deliveries`,
      });
    } catch (e: any) {
      if (isCurrent()) toast({ title: "打不开本地目录", description: String(e), tone: "error" });
    }
  };

  // Hero banner — only when there's a delivery awaiting acceptance.
  const heroForDelivered = req.status === "delivered" && (
    <Card
      variant="glass-strong"
      padding="lg"
      className="mb-5 border border-accent/30"
      style={{
        background: "linear-gradient(135deg, rgba(255,110,142,0.12) 0%, rgba(107,91,255,0.08) 100%)",
      }}
    >
      <div className="flex items-start gap-4">
        <div className="grid h-10 w-10 shrink-0 place-items-center rounded-md bg-accent text-white">
          <PackageOpen className="h-5 w-5" />
        </div>
        <div className="flex-1 min-w-0">
          <h2 className="text-h3 text-ink">交付来了，等你验收</h2>
          <p className="text-body-sm text-ink-muted mt-1">
            接单人已经把活做完了。先下载/打开本地交付目录看一眼，再决定通过或打回。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="accent" leftIcon={<Check className="h-4 w-4" />} disabled={actionInFlight} onClick={() => setAcceptOpen(true)}>
              通过
            </Button>
            <Button variant="secondary" leftIcon={<RotateCcw className="h-4 w-4" />} disabled={actionInFlight} onClick={() => setReviseOpen(true)}>
              打回返工
            </Button>
            <Button variant="ghost" leftIcon={<Download className="h-4 w-4" />} loading={actionInFlight} disabled={actionInFlight} onClick={downloadDelivery}>
              下载交付物
            </Button>
            <Button variant="ghost" leftIcon={<FolderOpen className="h-4 w-4" />} disabled={actionInFlight} onClick={openDeliveryFolder}>
              打开本地目录
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );

  // Inline buttons row by status
  const actions = (() => {
    const isDraft = ["draft", "clarifying", "summary_ready"].includes(req.status);
    const isReady = req.status === "ready";
    const isWorking = ["claimed", "doing", "ai_processing", "delivery_doc_pending"].includes(req.status);
    return (
      <>
        {/* For draft phase, the canonical "投递" path now lives behind AI
            clarification. Show 投递 button only when status=summary_ready
            (after AI did its job). draft/clarifying → guide them to /clarify
            via TaskDetail's banner instead. */}
        {req.status === "summary_ready" && (
          <Button
            variant="accent"
            leftIcon={<Rocket className="h-4 w-4" />}
            disabled={busy || manualAttachmentBusy}
            onClick={() => setSubmitOpen(true)}
          >
            投递
          </Button>
        )}
        {(isDraft || isReady || isWorking) && (
          <Button
            variant="secondary"
            leftIcon={<UserCog className="h-4 w-4" />}
            disabled={actionInFlight}
            onClick={() => { if (!actionBusyRef.current) setAssigneesOpen(true); }}
          >
            {isReady ? "重新分派" : "改分派"}
          </Button>
        )}
        {req.status === "revision_requested" && (
          <span className="text-body-sm text-ink-muted self-center">已打回，等接单人重做。</span>
        )}
        {req.status === "accepted" && (
          <>
            <span className="inline-flex items-center gap-1.5 text-body-sm text-success">
              <Check className="h-4 w-4" /> 已通过验收
            </span>
            <Button
              variant="secondary"
              size="sm"
              leftIcon={<Plus className="h-3.5 w-3.5" />}
              onClick={() => nav(`/r/new?parent_req_id=${req.id}`)}
            >
              基于此新建后续
            </Button>
          </>
        )}
        {/* Delete: submitter can delete while still private; admin always */}
        {(meIsAdmin || (meIsSubmitter && ["draft", "clarifying", "summary_ready", "cancelled"].includes(req.status))) && (
          <Button
            variant="ghost"
            size="sm"
            leftIcon={<Trash2 className="h-3.5 w-3.5" />}
            disabled={busy}
            onClick={deleteIt}
            className="text-error hover:bg-error-soft"
          >
            删除
          </Button>
        )}
      </>
    );
  })();

  return (
    <>
      {heroForDelivered}

      <Card variant="glass-quiet" padding="md" className="mb-5">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 text-body-sm text-ink-muted">
            {meIsAdmin && !meIsSubmitter ? (
              <>
                <Crown className="h-4 w-4 text-accent" />
                <span>管理员工具栏 — 你可以管理任何人的需求</span>
              </>
            ) : (
              <>
                <FileText className="h-4 w-4" />
                <span>你是这个需求的发起人，这里是你能做的事</span>
              </>
            )}
          </div>
          <div className="flex gap-2 flex-wrap">{actions}</div>
        </div>
      </Card>

      {/* For draft-phase submitters, expose the file attach rail inline */}
      {meIsSubmitter && ["draft", "clarifying", "summary_ready"].includes(req.status) && (
        <Card variant="glass" padding="md" className="mb-5">
          <h3 className="text-h4 text-ink mb-3 flex items-center gap-2">
            <FileText className="h-4 w-4 text-ink-muted" />
            规格附件
          </h3>
          <FileAttachRail reqId={req.id} reqStatus={req.status} />
        </Card>
      )}

      {/* Modals */}
      <Modal open={submitOpen} onClose={closeSubmit} dismissOnBackdrop={!actionInFlight} title="确认投递？">
        <div className="space-y-3">
          <p className="text-body-sm text-ink-muted">
            投递后接单人会立刻收到通知。投递后你还能改截止 / 分派，但内容已经定型。
          </p>
          {manualAttachmentBusy && (
            <p className="text-caption text-warn">附件还在上传中，完成后再投递，避免漏文件。</p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" disabled={actionInFlight} onClick={closeSubmit}>取消</Button>
            <Button
              variant="accent"
              loading={actionInFlight}
              disabled={actionInFlight || manualAttachmentBusy}
              leftIcon={<Send className="h-4 w-4" />}
              onClick={submit}
            >
              确认投递
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={assigneesOpen} onClose={() => { if (!assigneesSaving) setAssigneesOpen(false); }} dismissOnBackdrop={!assigneesSaving} title="重新分派">
        <AssigneesEditor
          req={req}
          onCancel={() => { if (!assigneesSaving) setAssigneesOpen(false); }}
          onDone={() => { setAssigneesOpen(false); onChange(); }}
          onBusyChange={setAssigneesSaving}
        />
      </Modal>

      <Modal open={acceptOpen} onClose={closeAccept} dismissOnBackdrop={!actionInFlight} title="验收通过">
        <AcceptForm onCancel={closeAccept} onSubmit={acceptIt} busy={actionInFlight} />
      </Modal>

      <Modal open={reviseOpen} onClose={closeRevise} dismissOnBackdrop={!actionInFlight} title="打回返工">
        <ReviseForm onCancel={closeRevise} onSubmit={reviseIt} busy={actionInFlight} />
      </Modal>
    </>
  );
}

function AssigneesEditor({
  req,
  onCancel,
  onDone,
  onBusyChange,
}: {
  req: Requirement;
  onCancel: () => void;
  onDone: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const initLead = req.assignees?.find((a) => a.role === "lead")?.user_id ?? null;
  const initCollab = (req.assignees ?? [])
    .filter((a) => a.role !== "lead")
    .map((a) => a.user_id);
  const [leadUserId, setLead] = useState<string | null>(initLead);
  const [collabIds, setCollab] = useState<string[]>(initCollab);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const actionTokenRef = useRef(0);
  const reqIdRef = useRef(req.id);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionTokenRef.current++;
      busyRef.current = false;
      onBusyChange(false);
    };
  }, [onBusyChange]);

  useEffect(() => {
    reqIdRef.current = req.id;
    actionTokenRef.current++;
    busyRef.current = false;
    setBusy(false);
    onBusyChange(false);
  }, [req.id, onBusyChange]);

  const save = async () => {
    if (busyRef.current) return;
    const actionReqId = req.id;
    const token = ++actionTokenRef.current;
    const isCurrent = () => mountedRef.current && reqIdRef.current === actionReqId && actionTokenRef.current === token;
    busyRef.current = true;
    setBusy(true);
    onBusyChange(true);
    try {
      await invoke("put_assignees", {
        reqId: actionReqId,
        leadUserId,
        collaboratorUserIds: collabIds,
      });
      if (!isCurrent()) return;
      toast({ title: "已更新分派", tone: "success" });
      onDone();
    } catch (e: any) {
      if (isCurrent()) toast({ title: "更新失败", description: String(e), tone: "error" });
    } finally {
      if (isCurrent()) {
        busyRef.current = false;
        onBusyChange(false);
        setBusy(false);
      }
    }
  };

  return (
    <div className="space-y-3">
      <AssigneeSelector
        leadUserId={leadUserId}
        collaboratorUserIds={collabIds}
        onChange={({ leadUserId: l, collaboratorUserIds: c }) => { setLead(l); setCollab(c); }}
        disabled={busy}
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={onCancel}>取消</Button>
        <Button variant="accent" loading={busy} disabled={busy} onClick={save}>保存</Button>
      </div>
    </div>
  );
}

function AcceptForm({
  onCancel,
  onSubmit,
  busy,
}: {
  onCancel: () => void;
  onSubmit: (note: string) => void | Promise<void>;
  busy: boolean;
}) {
  const [note, setNote] = useState("");
  return (
    <div className="space-y-3">
      <p className="text-body-sm text-ink-muted">
        通过后接单人会收到致谢通知，需求转为「已通过」状态。
      </p>
      <label className="block">
        <span className="text-eyebrow text-ink-muted block mb-1">致谢 / 备注（可选）</span>
        <Textarea
          autosize
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={3}
          placeholder="比如：超出预期，文档写得很清楚"
          disabled={busy}
        />
      </label>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={onCancel}>取消</Button>
        <Button variant="accent" loading={busy} disabled={busy} leftIcon={<Check className="h-4 w-4" />} onClick={() => onSubmit(note)}>
          确认通过
        </Button>
      </div>
    </div>
  );
}

function ReviseForm({
  onCancel,
  onSubmit,
  busy,
}: {
  onCancel: () => void;
  onSubmit: (reason: string) => void | Promise<void>;
  busy: boolean;
}) {
  const [reason, setReason] = useState("");
  return (
    <div className="space-y-3">
      <p className="text-body-sm text-ink-muted">
        把需要返工的部分写清楚 — 接单人会基于你的描述继续调整。
      </p>
      <label className="block">
        <span className="text-eyebrow text-ink-muted block mb-1">需要返工的部分（必填）</span>
        <Textarea
          autosize
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={5}
          placeholder="比如：导出按钮位置不对，应该放在右上角；数据看板需要补全季度同比图表"
          autoFocus
          disabled={busy}
        />
      </label>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={onCancel}>取消</Button>
        <Button
          variant="danger"
          loading={busy}
          leftIcon={<RotateCcw className="h-4 w-4" />}
          onClick={() => onSubmit(reason)}
          disabled={busy || !reason.trim()}
        >
          打回返工
        </Button>
      </div>
    </div>
  );
}
