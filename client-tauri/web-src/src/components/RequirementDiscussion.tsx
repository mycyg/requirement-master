import { useCallback, useEffect, useRef, useState } from "react";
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
import { Button, EmptyState, Textarea, parseServerDate, toast } from "@yqgl/shared";
import { clientJson } from "@/lib/tauri";
import { VoiceButton } from "@/components/VoiceButton";

type Comment = { id: string; author_nickname: string; body: string; created_at: string };
type Activity = { id: string; actor_nickname: string; action: string; detail_json: string | null; created_at: string };

const fmt = (d: string) => parseServerDate(d)?.toLocaleString("zh-CN", { hour12: false }) ?? d;

/** Per-requirement comments. Reads/writes /api/requirements/{id}/comments via
 *  clientFetch (so the Tauri webview reaches the backend with auth). */
export function CommentsPanel({ reqId }: { reqId: string }) {
  const [items, setItems] = useState<Comment[] | null>(null);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const reqRef = useRef(reqId);
  const sendBusyRef = useRef(false);

  const refresh = useCallback(() => {
    const seq = ++loadSeqRef.current;
    setLoadErr(null);
    return clientJson<Comment[]>(`/api/requirements/${reqId}/comments`)
      .then((rows) => { if (seq === loadSeqRef.current && reqRef.current === reqId) setItems(rows); })
      .catch((e) => { if (seq === loadSeqRef.current && reqRef.current === reqId) { setLoadErr(String(e)); setItems([]); } });
  }, [reqId]);

  useEffect(() => {
    reqRef.current = reqId;
    setItems(null); setBody(""); sendBusyRef.current = false; setBusy(false);
    refresh();
    return () => { loadSeqRef.current++; reqRef.current = ""; sendBusyRef.current = false; };
  }, [reqId, refresh]);

  const send = async () => {
    const text = body.trim();
    if (!text || sendBusyRef.current) return;
    sendBusyRef.current = true;
    const activeReqId = reqId;
    setBusy(true);
    try {
      await clientJson<Comment>(`/api/requirements/${activeReqId}/comments`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: text }),
      });
      if (reqRef.current !== activeReqId) return;
      setBody("");
      refresh();
    } catch (e: any) {
      if (reqRef.current === activeReqId) toast({ title: "评论失败", description: String(e), tone: "error" });
    } finally {
      if (reqRef.current === activeReqId) { sendBusyRef.current = false; setBusy(false); }
    }
  };

  return (
    <div className="space-y-4">
      {loadErr ? (
        <div className="text-body-sm text-error">
          评论加载失败：{loadErr}
          <button className="ml-2 underline" onClick={refresh}>重试</button>
        </div>
      ) : !items ? (
        <div className="text-caption text-ink-faint">加载中…</div>
      ) : items.length === 0 ? (
        <EmptyState title="还没有评论" description="第一条评论由你来写。" />
      ) : (
        <ul className="space-y-2">
          {items.map((c) => (
            <li key={c.id} className="glass-sunken rounded-sm p-3">
              <div className="text-caption">
                <b className="text-ink">{c.author_nickname}</b>
                <span className="ml-2 text-ink-faint">{fmt(c.created_at)}</span>
              </div>
              <div className="mt-1 whitespace-pre-wrap text-body-sm text-ink-soft">{c.body}</div>
            </li>
          ))}
        </ul>
      )}

      <div className="glass-quiet rounded-md p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-caption text-ink-muted">
            <MessageSquare className="h-3.5 w-3.5" /> 添加评论
          </span>
          <VoiceButton onText={(t) => setBody((s) => (s ? `${s} ` : "") + t)} />
        </div>
        <Textarea
          autosize
          rows={2}
          placeholder="写一条评论…（Ctrl/⌘+Enter 发送）"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); send(); } }}
        />
        <div className="mt-2 flex justify-end">
          <Button size="sm" loading={busy} disabled={!body.trim() || busy} leftIcon={<Send className="h-3.5 w-3.5" />} onClick={send}>
            发送
          </Button>
        </div>
      </div>
    </div>
  );
}

const ACTION_META: Record<string, { label: string; Icon: LucideIcon }> = {
  created: { label: "创建需求", Icon: ClipboardCheck },
  clarified: { label: "AI 完成澄清", Icon: CheckCircle2 },
  submitted: { label: "投递", Icon: Send },
  claimed: { label: "接单", Icon: UserCheck },
  status_changed: { label: "状态变更", Icon: RefreshCw },
  planning_updated: { label: "更新排期", Icon: RefreshCw },
  schedule_updated: { label: "更新日程", Icon: RefreshCw },
  commented: { label: "评论", Icon: MessageSquare },
  file_added: { label: "上传附件", Icon: FileUp },
  synced: { label: "客户端已同步", Icon: CheckCircle2 },
  ai_started: { label: "AI 开始处理", Icon: Bot },
  ai_delivered: { label: "AI 交付", Icon: Bot },
  ai_failed: { label: "AI 处理失败", Icon: CircleAlert },
  accepted: { label: "验收通过", Icon: CheckCircle2 },
  revision_requested: { label: "申请返工", Icon: RotateCcw },
};

/** Per-requirement activity timeline. Reads /api/requirements/{id}/activity. */
export function ActivityTimeline({ reqId }: { reqId: string }) {
  const [items, setItems] = useState<Activity[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setErr(null); setItems(null);
    clientJson<Activity[]>(`/api/requirements/${reqId}/activity`)
      .then((rows) => { if (alive) setItems(rows); })
      .catch((e) => { if (alive) { setErr(String(e)); setItems([]); } });
    return () => { alive = false; };
  }, [reqId, tick]);

  if (err) return (
    <div className="text-body-sm text-error">
      动态加载失败：{err}
      <button className="ml-2 underline" onClick={() => setTick((t) => t + 1)}>重试</button>
    </div>
  );
  if (!items) return <div className="text-caption text-ink-faint">加载中…</div>;
  if (items.length === 0) return <EmptyState title="还没有动态" description="接单、评论、交付、验收等操作都会记在这里。" />;

  return (
    <ol className="relative space-y-3 border-l border-line pl-5">
      {items.map((a) => {
        let detail: Record<string, unknown> | null = null;
        try { detail = a.detail_json ? JSON.parse(a.detail_json) : null; } catch { /* ignore */ }
        const meta = ACTION_META[a.action] ?? { label: a.action, Icon: RefreshCw };
        const Icon = meta.Icon;
        return (
          <li key={a.id} className="relative">
            <span className="absolute -left-[27px] top-0.5 grid h-5 w-5 place-items-center rounded-full glass-sunken">
              <Icon className="h-3 w-3 text-ink-muted" aria-hidden="true" />
            </span>
            <div className="text-body-sm">
              <span className="font-medium text-ink">{meta.label}</span>
              <span className="ml-2 text-caption text-ink-muted">by <b>{a.actor_nickname}</b></span>
              <span className="ml-2 text-caption text-ink-faint">{fmt(a.created_at)}</span>
            </div>
            {detail && Object.keys(detail).length > 0 && (
              <pre className="mt-1.5 overflow-auto whitespace-pre-wrap rounded-sm glass-sunken p-2 text-caption text-ink-muted">{JSON.stringify(detail, null, 2)}</pre>
            )}
          </li>
        );
      })}
    </ol>
  );
}
