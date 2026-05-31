import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, UploadCloud } from "lucide-react";
import { api } from "@/lib/api";
import type { Attachment } from "@/lib/types";

export function FileUpload({
  reqId,
  onUploaded,
  onBusyChange,
}: {
  reqId: string;
  onUploaded: (a: Attachment) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onBusyChange?.(false);
    };
  }, [onBusyChange]);

  const upload = useCallback(async (files: FileList | null) => {
    if (!files || !files.length || busyRef.current) return;
    busyRef.current = true;
    onBusyChange?.(true);
    if (mountedRef.current) setErr(null);
    try {
      for (const f of Array.from(files)) {
        if (mountedRef.current) setBusy(f.name);
        try {
          const att = await api.uploadSimple(reqId, f);
          if (mountedRef.current) onUploaded(att);
        } catch (e: any) {
          if (mountedRef.current) setErr(String(e));
          break;
        }
      }
    } finally {
      busyRef.current = false;
      onBusyChange?.(false);
      if (mountedRef.current) setBusy(null);
    }
  }, [reqId, onUploaded, onBusyChange]);

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label="上传文件：点击或拖放，按回车选择文件"
      className="paper-panel cursor-pointer border-2 border-dashed border-stone-300 p-6 text-center transition hover:border-stone-500 hover:bg-[var(--surface)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-stone-500"
      onClick={(e) => {
        if (busyRef.current) return;
        if ((e.target as HTMLElement).closest("button")) return;
        inputRef.current?.click();
      }}
      onKeyDown={(e) => {
        if (busyRef.current) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          inputRef.current?.click();
        }
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (busyRef.current) return;
        upload(e.dataTransfer.files);
      }}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          upload(e.target.files);
          e.currentTarget.value = "";
        }}
      />
      <UploadCloud className="mx-auto h-7 w-7 text-stone-400" aria-hidden="true" />
      <div className="mt-3 text-sm font-medium text-stone-700">
        {busy ? `上传中：${busy}...` : "点击或拖拽文件上传"}
      </div>
      <p className="mt-1 text-xs text-stone-500">支持 PDF / Word / Excel / 图片 / 文本 等</p>
      <button
        type="button"
        className="button-secondary mt-4 min-h-9 px-3 py-1.5 text-xs"
        disabled={!!busy}
        onClick={(e) => {
          e.stopPropagation();
          inputRef.current?.click();
        }}
      >
        选择文件
      </button>
      {err && (
        <div className="mt-3 inline-flex items-center gap-1.5 text-xs text-red-700">
          <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
          {err}
        </div>
      )}
    </div>
  );
}
