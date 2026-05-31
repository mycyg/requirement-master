import { useCallback, useEffect, useRef, useState } from "react";
import { Modal, Button, Stepper, Progress, toast } from "@yqgl/shared";
import { invoke, useEvent } from "@/lib/tauri";

const STEPS = [
  { key: "confirm", label: "确认范围" },
  { key: "upload", label: "打包并上传" },
  { key: "wait", label: "等 AI 写交付文档" },
];

export function DeliveryWizard({
  open,
  onClose,
  reqId,
  projectSlug,
  code,
  onCompleted,
}: {
  open: boolean;
  onClose: () => void;
  reqId: string;
  projectSlug: string;
  code: string;
  onCompleted?: () => void;
}) {
  const [step, setStep] = useState(0);
  const [folder, setFolder] = useState("");
  const [folderError, setFolderError] = useState<string | null>(null);
  const [progress, setProgress] = useState({ sent: 0, total: 1, phase: "idle" });
  const [busy, setBusy] = useState(false);
  const [waitTimedOut, setWaitTimedOut] = useState(false);
  const completedRef = useRef(false);
  const startBusyRef = useRef(false);
  const pollingRef = useRef(false);
  const pollTokenRef = useRef(0);
  const folderLoadTokenRef = useRef(0);
  const folderTouchedRef = useRef(false);
  const reqIdRef = useRef(reqId);
  const openRef = useRef(open);
  reqIdRef.current = reqId;
  openRef.current = open;

  const isCurrentRun = useCallback((token: number, expectedReqId: string) => (
    openRef.current && reqIdRef.current === expectedReqId && pollTokenRef.current === token
  ), []);

  useEffect(() => {
    pollTokenRef.current++;
    const folderLoadToken = ++folderLoadTokenRef.current;
    if (!open) return;
    setStep(0);
    setFolder("");
    setFolderError(null);
    folderTouchedRef.current = false;
    setProgress({ sent: 0, total: 1, phase: "idle" });
    setWaitTimedOut(false);
    setBusy(false);
    startBusyRef.current = false;
    pollingRef.current = false;
    completedRef.current = false;
    invoke<{ sync_root: string }>("get_config").then((cfg) => {
      if (folderLoadToken !== folderLoadTokenRef.current || folderTouchedRef.current) return;
      if (!cfg.sync_root?.trim()) {
        setFolderError("还没有配置需求工作目录，请先去设置里填写，或手动输入本次交付目录。");
        return;
      }
      setFolder(`${cfg.sync_root}\\${projectSlug}\\${code}`);
    }).catch((e) => {
      if (folderLoadToken !== folderLoadTokenRef.current || folderTouchedRef.current) return;
      setFolderError(`读取工作目录失败：${String(e)}。请手动输入本次交付目录。`);
    });
    return () => {
      pollTokenRef.current++;
      folderLoadTokenRef.current++;
    };
  }, [open, reqId, projectSlug, code]);

  const complete = useCallback((token = pollTokenRef.current, completedReqId = reqIdRef.current) => {
    if (!isCurrentRun(token, completedReqId)) return;
    if (completedRef.current) return;
    completedRef.current = true;
    toast({ title: "交付文档已生成", tone: "success", action: { label: "查看", onClick: onClose } });
    onCompleted?.();
    onClose();
  }, [isCurrentRun, onClose, onCompleted]);

  const pollCompletion = useCallback((token = pollTokenRef.current, pollReqId = reqIdRef.current) => {
    if (pollingRef.current || completedRef.current || !isCurrentRun(token, pollReqId)) return;
    pollingRef.current = true;
    void (async () => {
      try {
        for (let i = 0; i < 24; i++) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          if (!isCurrentRun(token, pollReqId) || completedRef.current) return;
          const latest = await invoke<{
            status?: string;
            delivery_doc_ready_at?: string | null;
          }>("get_requirement", { reqId: pollReqId }).catch(() => null);
          if (!isCurrentRun(token, pollReqId) || completedRef.current) return;
          if (
            latest?.delivery_doc_ready_at ||
            latest?.status === "delivered" ||
            latest?.status === "accepted"
          ) {
            complete(token, pollReqId);
            return;
          }
        }
        if (isCurrentRun(token, pollReqId) && !completedRef.current) {
          setWaitTimedOut(true);
          toast({
            title: "交付文档还没生成",
            description: "可以先关闭窗口，稍后回到工单详情查看结果。",
            tone: "warn",
          });
        }
      } finally {
        if (isCurrentRun(token, pollReqId)) pollingRef.current = false;
      }
    })();
  }, [complete, isCurrentRun]);

  useEvent<{ req_id: string; phase: string; sent: number; total: number }>("delivery-progress", (p) => {
    if (p.req_id !== reqIdRef.current) return;
    const token = pollTokenRef.current;
    setProgress({ sent: p.sent, total: p.total || 1, phase: p.phase });
    if (p.phase === "doc_pending" || p.phase === "done") {
      setStep(2);
      setWaitTimedOut(false);
      pollCompletion(token, p.req_id);
    }
  });

  useEvent<{ event: string; data: any }>("push-event", (p) => {
    const currentReqId = reqIdRef.current;
    if (p.event === "delivery.doc_ready" && p.data?.requirement_id === currentReqId) {
      complete(pollTokenRef.current, currentReqId);
    }
  });

  const start = async () => {
    if (startBusyRef.current) return;
    const deliveryFolder = folder.trim();
    if (!deliveryFolder) {
      setFolderError("请先填写本次要打包上传的交付目录。");
      return;
    }
    startBusyRef.current = true;
    setBusy(true);
    setFolderError(null);
    const startReqId = reqIdRef.current;
    const token = pollTokenRef.current;
    try {
      setStep(1);
      await invoke("start_delivery", { reqId: startReqId, folder: deliveryFolder });
      if (!isCurrentRun(token, startReqId)) return;
      if (!completedRef.current) {
        setStep(2);
        pollCompletion(token, startReqId);
      }
    } catch (e: any) {
      if (!isCurrentRun(token, startReqId)) return;
      const msg = String(e);
      toast({ title: "上传失败", description: msg, tone: "error" });
      setStep(0);
    } finally {
      if (isCurrentRun(token, startReqId)) {
        startBusyRef.current = false;
        setBusy(false);
      }
    }
  };

  const pct = progress.total ? Math.round((progress.sent / progress.total) * 100) : 0;
  const locked = step === 1 || busy;
  const requestClose = () => {
    if (locked) {
      toast({ title: "交付上传中", description: "请等待上传结束，避免丢失进度视图。", tone: "info" });
      return;
    }
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={requestClose}
      title="完成并交付"
      size="md"
      dismissOnBackdrop={!locked}
      footer={
        <>
          <Button variant="secondary" disabled={locked} onClick={requestClose}>取消</Button>
          {step === 0 && (
            <Button variant="accent" loading={busy} disabled={!folder.trim()} onClick={start}>开始上传</Button>
          )}
          {step === 2 && (
            <Button variant="secondary" disabled={locked} onClick={requestClose}>关闭</Button>
          )}
        </>
      }
    >
      <Stepper steps={STEPS} current={step} />

      <div className="mt-5 space-y-3">
        {step === 0 && (
          <>
            <p className="text-body-sm text-ink-muted">
              将打包以下目录并上传作为本次交付。系统会自动排除 .git / node_modules / .venv / .vscode 等。
            </p>
            <input
              className="field"
              aria-label="交付目录"
              value={folder}
              onChange={(e) => {
                folderTouchedRef.current = true;
                setFolder(e.target.value);
                if (folderError) setFolderError(null);
              }}
            />
            {folderError && <p className="text-caption text-error">{folderError}</p>}
          </>
        )}
        {step === 1 && (
          <>
            <div className="text-body-sm text-ink-muted">{progress.phase === "zip" ? "正在打包…" : "正在上传…"}</div>
            <Progress value={pct} showLabel />
            <div className="text-caption text-ink-faint">
              已发送 {(progress.sent / 1024 / 1024).toFixed(2)} MB / {(progress.total / 1024 / 1024).toFixed(2)} MB
            </div>
          </>
        )}
        {step === 2 && (
          <div className="text-center py-4">
            <div className="text-h4 text-ink mb-2">已提交</div>
            {waitTimedOut ? (
              <>
                <div className="text-body-sm text-ink-muted">
                  还没等到交付文档生成结果。后台会继续处理，稍后回到工单详情查看。
                </div>
                <div className="inline-block mt-3 px-3 py-1 rounded-pill bg-warn-soft text-warn text-caption">
                  可先关闭
                </div>
              </>
            ) : (
              <>
                <div className="text-body-sm text-ink-muted">AI 助理正在写交付文档…</div>
                <div className="anim-pulse-accent inline-block mt-3 px-3 py-1 rounded-pill bg-accent-soft text-accent text-caption">
                  等待中
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
