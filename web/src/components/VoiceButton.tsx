import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Loader2, Mic, Square } from "lucide-react";

/**
 * Press-and-hold to record. On release, POSTs the blob to /api/voice/transcribe
 * and calls onText(text).
 *
 * Stubbed for M5: backend endpoint not yet wired. The UI works (records audio,
 * shows duration) but a graceful "未启用" error will appear if the endpoint
 * returns 404.
 */
export function VoiceButton({ onText }: { onText: (text: string) => void }) {
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const mediaRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const startBusyRef = useRef(false);
  const aliveRef = useRef(true);
  const transcribeGenRef = useRef(0);
  // Monotonic press generation. getUserMedia can take seconds (permission
  // prompt); a boolean "is recording wanted" flag CANNOT tell which press a
  // resolving stream belongs to — rapid press→release→press let the first
  // start()'s stream open a recorder that the second press could no longer
  // stop (hot mic + leaked track). Each start() claims a generation; stop()
  // and unmount bump it; a resolving start() whose generation is stale closes
  // its own stream and bails. (SpeakButton uses the same pattern.)
  const recordGenRef = useRef(0);

  const start = async () => {
    if (!aliveRef.current) return;
    if (startBusyRef.current || busy || recording || mediaRef.current || streamRef.current) return;
    startBusyRef.current = true;
    setErr(null);
    const myGen = ++recordGenRef.current;
    let stream: MediaStream | null = null;
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("当前浏览器不支持录音");
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (myGen !== recordGenRef.current) {
        // Superseded by a release or a newer press during the prompt — close
        // THIS stream so it never becomes an unstoppable hot mic.
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      const activeStream = stream;
      const preferredMime = "audio/webm;codecs=opus";
      const canUsePreferredMime =
        typeof MediaRecorder !== "undefined" &&
        typeof MediaRecorder.isTypeSupported === "function" &&
        MediaRecorder.isTypeSupported(preferredMime);
      const options = canUsePreferredMime
        ? { mimeType: preferredMime }
        : undefined;
      const mr = new MediaRecorder(activeStream, options);
      const transcribeGen = ++transcribeGenRef.current;
      chunksRef.current = [];
      mr.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
      mr.onstop = async () => {
        startBusyRef.current = false;
        activeStream.getTracks().forEach((t) => t.stop());
        if (streamRef.current === activeStream) streamRef.current = null;
        const isCurrentTranscribe = () => aliveRef.current && transcribeGenRef.current === transcribeGen;
        if (!isCurrentTranscribe()) return;
        const blob = new Blob(chunksRef.current, { type: "audio/webm" });
        setBusy(true);
        try {
          const fd = new FormData();
          fd.append("audio", blob, "voice.webm");
          const r = await fetch("/api/voice/transcribe", {
            method: "POST",
            credentials: "include",
            body: fd,
          });
          if (!r.ok) throw new Error(`${r.status}: ${(await r.text()).slice(0, 200)}`);
          const data = await r.json() as { text: string };
          if (isCurrentTranscribe() && data.text) onText(data.text);
        } catch (e: any) {
          if (isCurrentTranscribe()) setErr(String(e));
        } finally {
          if (isCurrentTranscribe()) setBusy(false);
        }
      };
      mr.start();
      mediaRef.current = mr;
      setRecording(true);
    } catch (e: any) {
      if (streamRef.current === stream) streamRef.current = null;
      stream?.getTracks().forEach((t) => t.stop());
      if (aliveRef.current && myGen === recordGenRef.current) setErr(String(e));
    } finally {
      if (!mediaRef.current) startBusyRef.current = false;
    }
  };

  const stop = () => {
    recordGenRef.current++;  // supersede any in-flight start()
    startBusyRef.current = false;
    if (mediaRef.current) {
      mediaRef.current.stop();  // onstop releases the stream tracks
      mediaRef.current = null;
    } else if (streamRef.current) {
      // Stream opened but recorder not created yet (released mid-prompt) —
      // release the mic tracks directly.
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setRecording(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== " " && e.key !== "Enter") return;
    e.preventDefault();
    if (!recording && !busy && !e.repeat) void start();
  };

  const onKeyUp = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== " " && e.key !== "Enter") return;
    e.preventDefault();
    stop();
  };

  // Unmount: supersede any in-flight start(), stop any active recorder, and
  // release mic tracks so navigating away mid-record never leaves the mic open.
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      recordGenRef.current++;
      transcribeGenRef.current++;
      startBusyRef.current = false;
      try { mediaRef.current?.stop(); } catch { /* ignore */ }
      mediaRef.current = null;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, []);

  return (
    <div className="inline-flex min-w-0 flex-wrap items-center gap-2">
      <button
        type="button"
        className={`button min-h-9 touch-none px-3 py-1.5 text-xs ${
          recording ? "border-red-700 bg-red-700 text-white" : "border-stone-300 bg-[#fffdf8] text-stone-700 hover:border-stone-500"
        } ${busy ? "opacity-50" : ""}`}
        disabled={busy}
        aria-pressed={recording}
        title="按住录音；键盘可按住空格或回车"
        onPointerDown={start}
        onPointerUp={stop}
        onPointerCancel={stop}
        onPointerLeave={stop}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        ) : recording ? (
          <Square className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Mic className="h-3.5 w-3.5" aria-hidden="true" />
        )}
        {busy ? "转写中..." : recording ? "松手停止" : "按住说话"}
      </button>
      {err && <span className="max-w-[220px] truncate text-xs text-red-700" title={err}>{err}</span>}
    </div>
  );
}
