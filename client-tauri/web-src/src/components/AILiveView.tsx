import { useEffect, useRef, useState } from "react";
import { Bot, CheckCircle2, CircleAlert, Loader2, Terminal, Wrench } from "lucide-react";
import type { PushEvent } from "@yqgl/shared";

/**
 * Live "what is the AI worker doing" log. Renders the `ai.*` events the
 * backend autonomous agent publishes on the `req:<id>` SSE topic
 * (ai.started / ai.thinking / ai.text / ai.tool_call / ai.done / ai.failed).
 * Mounted in TaskDetail while status === "ai_processing".
 */
export function AILiveView({ events }: { events: PushEvent[] }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const aiEvents = events.filter((e) => e.event.startsWith("ai."));
  const mountedAtRef = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());
  // Tick once a second so the "elapsed" counter in the waiting row stays live.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [aiEvents.length]);

  const lastEv = aiEvents.length ? aiEvents[aiEvents.length - 1] : null;
  const terminal = lastEv?.event === "ai.done" || lastEv?.event === "ai.failed";
  const waitedSince = lastEv?.at ?? mountedAtRef.current;
  const waitedSec = Math.max(0, Math.round((now - waitedSince) / 1000));

  return (
    <div className="glass-sunken rounded-md p-4">
      <div className="mb-3 flex items-center gap-2 text-eyebrow text-accent-2">
        <Bot className="h-4 w-4" aria-hidden="true" />
        AI 助理实时进度
      </div>
      <div ref={scrollRef} className="max-h-80 space-y-1.5 overflow-auto font-mono text-caption text-ink-soft">
        {aiEvents.map((e, i) => (
          <Line key={i} ev={e} />
        ))}
        {/* Active waiting row — never a dead "准备中". A spinner + live elapsed
            seconds (resets each time a new ai.* event lands) shows it's working,
            and after a minute a gentle hint reassures the user it'll auto-update
            so they don't think it froze. Hidden once a terminal event lands (the
            page flips out of ai_processing right after). */}
        {!terminal && (
          <div className="flex items-start gap-2 text-ink-muted">
            <Loader2 className="mt-0.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            <span>
              {aiEvents.length === 0 ? "AI 正在启动并处理，请稍候" : "等待 AI 下一步"}（已 {waitedSec}s）
              {waitedSec >= 60 && (
                <span className="text-warn"> · 处理较久，完成会自动更新，也可先去忙别的</span>
              )}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

function Line({ ev }: { ev: PushEvent }) {
  const d = ev.data as any;
  const t = new Date(ev.at).toLocaleTimeString("zh-CN", { hour12: false });

  if (ev.event === "ai.started") {
    return (
      <div className="flex gap-2 text-accent-2">
        <Loader2 className="mt-0.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        <span>[{t}] 启动（最多 {d?.max_turns} 轮 · 超时 {d?.timeout_s}s）</span>
      </div>
    );
  }
  if (ev.event === "ai.thinking") {
    return (
      <div className="flex gap-2 text-ink-muted">
        <Terminal className="mt-0.5 h-3.5 w-3.5 text-warn" aria-hidden="true" />
        <span>[{t}] <span className="text-warn">第 {d?.turn} 轮思考</span>：{d?.text}</span>
      </div>
    );
  }
  if (ev.event === "ai.text") {
    return (
      <div className="flex gap-2 text-ink-muted">
        <Terminal className="mt-0.5 h-3.5 w-3.5 text-info" aria-hidden="true" />
        <span>[{t}] <span className="text-info">第 {d?.turn} 轮</span>：{d?.text}</span>
      </div>
    );
  }
  if (ev.event === "ai.tool_call") {
    return (
      <div className="flex gap-2 text-success">
        <Wrench className="mt-0.5 h-3.5 w-3.5" aria-hidden="true" />
        <span>[{t}] 第 {d?.turn} 轮 <b>{d?.name}</b>（{d?.input_preview}）</span>
      </div>
    );
  }
  if (ev.event === "ai.done") {
    return (
      <div className="flex gap-2 text-success">
        <CheckCircle2 className="mt-0.5 h-3.5 w-3.5" aria-hidden="true" />
        <span>[{t}] 完成（共 {d?.turns} 轮）</span>
      </div>
    );
  }
  if (ev.event === "ai.failed") {
    // Prefer the reviewer's actual objection (review_reason) over the worker's
    // self-notes — that's the "why" the user asked for.
    const detail = d?.review_reason || d?.notes;
    return (
      <div className="flex gap-2 text-error">
        <CircleAlert className="mt-0.5 h-3.5 w-3.5" aria-hidden="true" />
        <span>[{t}] {d?.reason}{detail ? ` — ${detail}` : ""}</span>
      </div>
    );
  }
  return <div className="text-ink-faint">[{t}] {ev.event}: {JSON.stringify(d).slice(0, 200)}</div>;
}
