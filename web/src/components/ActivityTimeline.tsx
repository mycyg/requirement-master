import { useEffect, useState } from "react";
import {
  Bot,
  CheckCircle2,
  CircleAlert,
  ClipboardCheck,
  FileUp,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Send,
  UserCheck,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { parseServerDate } from "@yqgl/shared";
import { api } from "@/lib/api";
import type { Activity } from "@/lib/types";

const ACTION_META: Record<string, { label: string; Icon: LucideIcon }> = {
  created: { label: "创建需求", Icon: ClipboardCheck },
  clarified: { label: "AI 完成澄清", Icon: CheckCircle2 },
  submitted: { label: "投递", Icon: Send },
  claimed: { label: "接单", Icon: UserCheck },
  status_changed: { label: "状态变更", Icon: RefreshCw },
  commented: { label: "评论", Icon: MessageSquare },
  file_added: { label: "上传附件", Icon: FileUp },
  synced: { label: "客户端已同步", Icon: CheckCircle2 },
  ai_started: { label: "AI 开始处理", Icon: Bot },
  ai_delivered: { label: "AI 交付", Icon: Bot },
  ai_failed: { label: "AI 处理失败", Icon: CircleAlert },
  accepted: { label: "验收", Icon: CheckCircle2 },
  revision_requested: { label: "申请返工", Icon: RotateCcw },
};

// Friendly labels + formatting for activity `detail` payloads — readable rows
// instead of a raw JSON dump.
const DETAIL_LABELS: Record<string, string> = {
  reason: "结果",
  review_reason: "复审意见",
  notes: "AI 说明",
  seconds: "耗时",
  round: "轮次",
  files: "文件数",
  file_count: "文件数",
  status: "状态",
  from: "原状态",
  to: "新状态",
  filename: "文件",
  review_passed: "复审",
};
const LONG_DETAIL_KEYS = new Set(["review_reason", "notes", "reason_md"]);

function formatDetailValue(key: string, v: unknown): string {
  if (v === null || v === undefined) return "";
  if (key === "seconds") return `${Math.round(Number(v))} 秒`;
  if (key === "round") return `第 ${v} 轮`;
  if (key === "files" || key === "file_count") return `${v} 个`;
  if (key === "review_passed") return v ? "通过" : "未通过";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function ActivityDetail({ detail }: { detail: Record<string, unknown> | null }) {
  if (!detail) return null;
  const rows = Object.entries(detail)
    .map(([k, v]) => ({ k, label: DETAIL_LABELS[k] ?? k, val: formatDetailValue(k, v), long: LONG_DETAIL_KEYS.has(k) }))
    .filter((r) => r.val !== "");
  if (rows.length === 0) return null;
  return (
    <dl className="mt-2 space-y-1 rounded-lg border border-stone-200 bg-[#fffdf8] px-3 py-2 text-xs">
      {rows.map((r) =>
        r.long ? (
          <div key={r.k}>
            <dt className="text-stone-400">{r.label}</dt>
            <dd className="mt-0.5 whitespace-pre-wrap text-stone-600">{r.val}</dd>
          </div>
        ) : (
          <div key={r.k} className="flex gap-2">
            <dt className="shrink-0 text-stone-400">{r.label}</dt>
            <dd className="min-w-0 break-words text-stone-600">{r.val}</dd>
          </div>
        ),
      )}
    </dl>
  );
}

export function ActivityTimeline({ reqId }: { reqId: string }) {
  const [items, setItems] = useState<Activity[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setErr(null);
    setItems(null);
    api.listActivity(reqId)
      .then((rows) => { if (alive) setItems(rows); })
      // Without this catch, a failed load left items=null forever and the
      // tab spun on "加载中…" with no error or retry.
      .catch((e) => { if (alive) { setErr(String(e)); setItems([]); } });
    return () => { alive = false; };
  }, [reqId, reloadTick]);

  if (err) return (
    <div className="text-sm text-red-700">
      动态加载失败：{err}
      <button className="ml-2 underline" onClick={() => setReloadTick((t) => t + 1)}>重试</button>
    </div>
  );
  if (!items) return <div className="text-stone-500">加载中…</div>;
  if (items.length === 0) return <div className="empty-state">还没有动态。</div>;

  return (
    <ol className="relative space-y-4 border-l border-stone-300 pl-6">
      {items.map((a) => {
        let detail: any = null;
        try { detail = a.detail_json ? JSON.parse(a.detail_json) : null; } catch { /* ignore */ }
        const meta = ACTION_META[a.action] ?? { label: a.action, Icon: RefreshCw };
        const Icon = meta.Icon;
        const label =
          a.action === "ai_delivered" && detail?.review_passed === false
            ? "AI 交付（未通过复审 · 草稿）"
            : meta.label;
        return (
          <li key={a.id} className="relative">
            <span className="absolute -left-[35px] top-0.5 grid h-5 w-5 place-items-center rounded-full border border-stone-300 bg-[#fffdf8] ring-4 ring-[#f7f5ef]">
              <Icon className="h-3 w-3 text-stone-500" aria-hidden="true" />
            </span>
            <div className="text-sm">
              <span className="font-semibold text-stone-900">{label}</span>
              <span className="ml-2 text-xs text-stone-500">by <b>{a.actor_nickname}</b></span>
              <span className="ml-2 text-xs text-stone-400">{parseServerDate(a.created_at)?.toLocaleString("zh-CN")}</span>
            </div>
            <ActivityDetail detail={detail} />
          </li>
        );
      })}
    </ol>
  );
}
