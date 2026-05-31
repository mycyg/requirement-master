import { useEffect, useState } from "react";
import { Archive, RotateCcw, Trash2, X } from "lucide-react";
import { Modal } from "@yqgl/shared";
import type { Project } from "@/lib/types";

type Action = "archive" | "delete" | "restore";

const ACTION_COPY: Record<Action, {
  title: string;
  body: string;
  button: string;
  tone: string;
}> = {
  archive: {
    title: "归档项目",
    body: "归档后项目会从默认列表隐藏，数据仍然保留，可从已归档列表恢复。",
    button: "确认归档",
    tone: "button-secondary",
  },
  delete: {
    title: "删除项目",
    body: "这是软删除：项目会进入回收站，需求、网盘、会议和交付文件都会保留，可恢复。",
    button: "确认删除",
    tone: "button-danger",
  },
  restore: {
    title: "恢复项目",
    body: "恢复后项目会回到正常项目列表，可以继续提需求和管理资料。",
    button: "确认恢复",
    tone: "button-primary",
  },
};

export function ProjectStateConfirm({
  project,
  action,
  busy = false,
  error,
  onCancel,
  onConfirm,
}: {
  project: Project;
  action: Action;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => Promise<void> | void;
}) {
  const [value, setValue] = useState("");
  const copy = ACTION_COPY[action];
  const Icon = action === "archive" ? Archive : action === "delete" ? Trash2 : RotateCcw;
  const canConfirm = value.trim() === project.name && !busy;

  useEffect(() => {
    setValue("");
  }, [project.id, action]);

  return (
    <Modal
      open
      size="md"
      dismissOnBackdrop={!busy}
      onClose={() => { if (!busy) onCancel(); }}
      className="border border-stone-200 bg-[#fffdf8] text-stone-900 shadow-2xl"
      title={<span className="flex items-center gap-2"><Icon className="h-5 w-5 text-stone-500" aria-hidden="true" />{copy.title}</span>}
      description={copy.body}
      footer={
        <>
          <button className="button-secondary" disabled={busy} onClick={onCancel}>取消</button>
          <button className={copy.tone} disabled={!canConfirm} onClick={onConfirm}>
            <Icon className="h-4 w-4" aria-hidden="true" />
            {busy ? "处理中…" : copy.button}
          </button>
        </>
      }
    >
      <button
        className="button-ghost absolute right-4 top-4 min-h-9 w-9 px-0"
        aria-label="关闭"
        disabled={busy}
        onClick={() => { if (!busy) onCancel(); }}
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
      <div className="rounded-lg border border-stone-200 bg-[#fffaf1] p-3">
        <div className="text-sm font-semibold text-stone-950">{project.name}</div>
        <div className="mt-1 font-mono text-xs text-stone-500">{project.slug}</div>
      </div>
      <label className="mt-4 block text-xs font-medium text-stone-500" htmlFor="project-confirm-name">
        输入项目名确认
      </label>
      <input
        id="project-confirm-name"
        className="field mt-2"
        value={value}
        autoFocus
        onChange={(event) => setValue(event.target.value)}
        placeholder={project.name}
      />
      {error && <p className="mt-3 text-sm text-red-700">{error}</p>}
    </Modal>
  );
}
