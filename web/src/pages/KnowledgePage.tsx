import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Bot, ExternalLink, FileSearch, Filter, Search, Sparkles } from "lucide-react";
import { api } from "@/lib/api";
import type { KnowledgeAskRun, KnowledgeSearchHit, Project } from "@/lib/types";

function internalLink(url: string, label: string) {
  return url.startsWith("/") ? <Link className="link-subtle text-xs" to={url}>{label}<ExternalLink className="h-3 w-3" /></Link> : <a className="link-subtle text-xs" href={url}>{label}</a>;
}

const DEFAULT_ASK_POLL_LIMIT = 120;
const DEFAULT_ASK_POLL_INTERVAL_MS = 1000;

function askPollLimit(): number {
  const value = typeof window === "undefined" ? undefined : Number((window as any).__YQGL_KNOWLEDGE_POLL_LIMIT__);
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_ASK_POLL_LIMIT;
}

function askPollIntervalMs(): number {
  const value = typeof window === "undefined" ? undefined : Number((window as any).__YQGL_KNOWLEDGE_POLL_INTERVAL_MS__);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : DEFAULT_ASK_POLL_INTERVAL_MS;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export function KnowledgePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialProject = searchParams.get("project_id") || "";
  const runId = searchParams.get("run_id");
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState(initialProject);
  const [query, setQuery] = useState(searchParams.get("q") || "");
  const [hits, setHits] = useState<KnowledgeSearchHit[]>([]);
  const [question, setQuestion] = useState("");
  const [run, setRun] = useState<KnowledgeAskRun | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const [askBusy, setAskBusy] = useState(false);
  const [searchErr, setSearchErr] = useState<string | null>(null);
  const [askErr, setAskErr] = useState<string | null>(null);
  const searchSeqRef = useRef(0);
  const runSeqRef = useRef(0);
  const activeAskRunRef = useRef<string | null>(null);
  const currentRunIdRef = useRef(runId);
  const askTokenRef = useRef(0);
  const askBusyRef = useRef(false);
  const searchBusyRef = useRef(false);
  const skipNextUrlSearchRef = useRef<string | null>(null);
  const urlSearchInFlightRef = useRef<{ key: string; promise: Promise<{ hits: KnowledgeSearchHit[] }> } | null>(null);

  const projectName = useMemo(() => projects.find((item) => item.id === projectId)?.name, [projects, projectId]);

  useEffect(() => {
    api.listProjects().then(setProjects).catch(() => setProjects([]));
  }, []);

  const applyRunUpdate = (next: KnowledgeAskRun) => {
    setRun((current) => {
      if (current?.id === next.id && current.status !== "running" && next.status === "running") {
        return current;
      }
      return next;
    });
  };

  const pollKnowledgeRun = async (
    id: string,
    isCurrent: () => boolean,
    onRun?: (next: KnowledgeAskRun) => void,
  ) => {
    const limit = askPollLimit();
    const intervalMs = askPollIntervalMs();
    for (let i = 0; i < limit; i += 1) {
      if (!isCurrent()) return;
      const next = await api.getKnowledgeRun(id);
      if (!isCurrent()) return;
      onRun?.(next);
      applyRunUpdate(next);
      if (next.status !== "running") return;
      await delay(intervalMs);
    }
    if (!isCurrent()) return;
    setRun((current) => current?.id === id && current.status === "running"
      ? { ...current, status: "failed", answer_md: "AI 助理处理时间过长，请稍后重试。", citations: [] }
      : current,
    );
  };

  useEffect(() => {
    const urlProjectId = searchParams.get("project_id") || "";
    const urlQuery = searchParams.get("q") || "";
    setProjectId(urlProjectId);
    setQuery(urlQuery);
    const urlRunId = searchParams.get("run_id");
    if (!urlRunId) setRun(null);
    const q = urlQuery.trim();
    if (!q) {
      skipNextUrlSearchRef.current = null;
      urlSearchInFlightRef.current = null;
      searchSeqRef.current += 1;
      searchBusyRef.current = false;
      setHits([]);
      setSearchErr(null);
      setSearchBusy(false);
      return;
    }
    if (urlRunId) {
      skipNextUrlSearchRef.current = null;
      urlSearchInFlightRef.current = null;
      searchBusyRef.current = false;
      setSearchErr(null);
      setSearchBusy(false);
      return;
    }
    const searchKey = `${urlProjectId}\n${q}`;
    if (skipNextUrlSearchRef.current === searchKey) {
      skipNextUrlSearchRef.current = null;
      return;
    }
    const seq = ++searchSeqRef.current;
    searchBusyRef.current = true;
    setSearchBusy(true);
    setSearchErr(null);
    setHits([]);
    let searchPromise = urlSearchInFlightRef.current?.key === searchKey
      ? urlSearchInFlightRef.current.promise
      : null;
    if (!searchPromise) {
      searchPromise = api.searchKnowledge({ q, project_id: urlProjectId || null, limit: 40 });
      urlSearchInFlightRef.current = { key: searchKey, promise: searchPromise };
    }
    searchPromise
      .then((out) => {
        if (seq === searchSeqRef.current) setHits(out.hits);
      })
      .catch((e) => {
        if (seq === searchSeqRef.current) {
          setHits([]);
          setSearchErr(String(e));
        }
      })
      .finally(() => {
        if (urlSearchInFlightRef.current?.promise === searchPromise) {
          urlSearchInFlightRef.current = null;
        }
        if (seq === searchSeqRef.current) {
          searchBusyRef.current = false;
          setSearchBusy(false);
        }
      });
  }, [searchParams]);

  useEffect(() => {
    currentRunIdRef.current = runId;
    if ((askBusy || askBusyRef.current) && (!activeAskRunRef.current || activeAskRunRef.current !== runId)) {
      askTokenRef.current += 1;
      activeAskRunRef.current = null;
      askBusyRef.current = false;
      setAskBusy(false);
    }
    const seq = ++runSeqRef.current;
    if (!runId) {
      setRun(null);
      setAskErr(null);
      return;
    }
    if (activeAskRunRef.current === runId) {
      return;
    }
    setRun(null);
    setAskErr(null);
    let alive = true;
    const isCurrent = () => seq === runSeqRef.current && currentRunIdRef.current === runId;
    const isAliveCurrent = () => alive && isCurrent();
    pollKnowledgeRun(runId, isAliveCurrent, (next) => {
        const nextProjectId = next.project_id || "";
        setProjectId(nextProjectId);
        setSearchParams((prev) => {
          if (prev.get("run_id") !== next.id) return prev;
          if ((prev.get("project_id") || "") === nextProjectId) return prev;
          const p = new URLSearchParams(prev);
          if (nextProjectId) p.set("project_id", nextProjectId);
          else p.delete("project_id");
          return p;
        }, { replace: true });
      })
      .catch((e) => { if (isAliveCurrent()) setAskErr(String(e)); });
    return () => { alive = false; };
  }, [runId, setSearchParams]);

  const doSearch = async () => {
    const q = query.trim();
    if (!q || searchBusyRef.current) return;
    searchBusyRef.current = true;
    askTokenRef.current += 1;
    activeAskRunRef.current = null;
    askBusyRef.current = false;
    setAskBusy(false);
    const searchKey = `${projectId}\n${q}`;
    const urlAlreadyMatches =
      (searchParams.get("project_id") || "") === projectId &&
      (searchParams.get("q") || "") === q &&
      !searchParams.get("run_id");
    skipNextUrlSearchRef.current = urlAlreadyMatches ? null : searchKey;
    const seq = ++searchSeqRef.current;
    setSearchBusy(true); setSearchErr(null); setHits([]);
    try {
      setSearchParams((prev) => {
        const p = new URLSearchParams(prev);
        p.set("q", q);
        if (projectId) p.set("project_id", projectId);
        else p.delete("project_id");
        p.delete("run_id");
        return p;
      }, { replace: true });
      setRun(null);
      const out = await api.searchKnowledge({ q, project_id: projectId || null, limit: 40 });
      if (seq === searchSeqRef.current) setHits(out.hits);
    } catch (e: any) {
      if (seq === searchSeqRef.current) {
        setHits([]);
        setSearchErr(String(e));
      }
    } finally {
      if (seq === searchSeqRef.current) {
        searchBusyRef.current = false;
        setSearchBusy(false);
      }
    }
  };

  const updateProject = (next: string) => {
    askTokenRef.current += 1;
    activeAskRunRef.current = null;
    askBusyRef.current = false;
    setAskBusy(false);
    searchSeqRef.current += 1;
    setHits([]);
    setSearchErr(null);
    setProjectId(next);
    setSearchParams((prev) => {
      const p = new URLSearchParams(prev);
      if (next) p.set("project_id", next);
      else p.delete("project_id");
      if (query.trim()) p.set("q", query.trim());
      else p.delete("q");
      p.delete("run_id");
      return p;
    }, { replace: true });
    setRun(null);
  };

  // Token bumped on each ask() and on unmount. The poll loop would otherwise
  // keep calling getKnowledgeRun + setRun after the user
  // navigated away (setState-after-unmount) or fired a second ask. Mirrors the
  // Tauri Knowledge twin's askTokenRef.
  useEffect(() => () => {
    askTokenRef.current += 1;
    searchSeqRef.current += 1;
    askBusyRef.current = false;
    searchBusyRef.current = false;
  }, []);

  const ask = async () => {
    if (!question.trim() || askBusyRef.current) return;
    askBusyRef.current = true;
    const myToken = ++askTokenRef.current;
    setAskBusy(true); setAskErr(null); setRun(null);
    try {
      const created = await api.askKnowledge({ question: question.trim(), project_id: projectId || null });
      if (askTokenRef.current !== myToken) return;
      activeAskRunRef.current = created.id;
      currentRunIdRef.current = created.id;
      setSearchParams((prev) => {
        const p = new URLSearchParams(prev);
        p.set("run_id", created.id);
        p.delete("q");
        if (projectId) p.set("project_id", projectId);
        else p.delete("project_id");
        return p;
      }, { replace: true });
      await pollKnowledgeRun(
        created.id,
        () => askTokenRef.current === myToken && currentRunIdRef.current === created.id,
      );
    } catch (e: any) {
      if (askTokenRef.current === myToken) setAskErr(String(e));
    } finally {
      if (askTokenRef.current === myToken) {
        activeAskRunRef.current = null;
        askBusyRef.current = false;
        setAskBusy(false);
      }
    }
  };

  return (
    <main className="app-container">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="eyebrow">在历史里翻翻</p>
          <h1 className="mt-2 text-3xl font-semibold text-stone-950">历史搜索</h1>
          <p className="mt-2 max-w-2xl text-sm text-stone-500">查项目过去的决策、规则、交付物 —— 在需求、会议、文档里找证据。</p>
        </div>
        <label className="flex min-w-[260px] items-center gap-2">
          <Filter className="h-4 w-4 text-stone-400" aria-hidden="true" />
          <select aria-label="知识库项目范围" className="select-field" value={projectId} onChange={(e) => updateProject(e.target.value)}>
            <option value="">全部项目</option>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
      </div>

      <div className="mt-6 grid gap-4 xl:grid-cols-[minmax(0,1.1fr)_minmax(360px,0.9fr)]">
        <section className="paper-surface p-4">
          <div className="flex flex-col gap-2 md:flex-row">
            <input
              className="field min-h-11 flex-1"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) doSearch(); }}
              placeholder="搜需求编号、会议标题、文件名、接单人、关键句…"
              aria-label="知识库搜索关键词"
            />
            <button className="button-primary" disabled={searchBusy || !query.trim()} onClick={doSearch}>
              <Search className="h-4 w-4" aria-hidden="true" />
              {searchBusy ? "搜索中…" : "搜索"}
            </button>
          </div>
          {projectName && <p className="mt-2 text-xs text-stone-500">当前只搜：{projectName}</p>}
          {searchErr && <p className="mt-3 text-sm text-red-700">{searchErr}</p>}
          <div className="mt-4 space-y-3">
            {hits.length === 0 ? (
              <div className="empty-state">还没有命中。换一些关键词试试。</div>
            ) : hits.map((hit) => (
              <article key={`${hit.document_id}-${hit.line_no}`} className="rounded-lg border border-stone-200 bg-[#fffdf8] p-4">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="pill">{hit.source_type}</span>
                      <span className="text-xs text-stone-400">L{hit.line_no}</span>
                    </div>
                    <h3 className="mt-2 break-words text-sm font-semibold text-stone-950">{hit.title}</h3>
                  </div>
                  {internalLink(hit.source_url, "打开证据")}
                </div>
                <pre className="mt-3 max-h-44 overflow-auto whitespace-pre-wrap rounded-lg border border-stone-200 bg-[#fffaf1] p-3 text-xs leading-5 text-stone-700">{hit.snippet}</pre>
              </article>
            ))}
          </div>
        </section>

        <aside className="paper-surface p-4">
          <div className="flex items-center gap-2">
            <Bot className="h-4 w-4 text-stone-500" aria-hidden="true" />
            <h2 className="text-base font-semibold text-stone-950">Agent 问答</h2>
          </div>
          <textarea
            className="textarea-field mt-3 min-h-28"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="问一个基于项目历史的问题"
            aria-label="知识库问题"
          />
          <button className="button-accent mt-3 w-full" disabled={askBusy || !question.trim()} onClick={ask}>
            <Sparkles className="h-4 w-4" aria-hidden="true" />
            {askBusy ? "正在查找证据…" : "让 AI 助理找证据"}
          </button>
          {run && (
            <div className="mt-4 rounded-lg border border-stone-200 bg-[#fffdf8] p-4">
              <div className="mb-2 flex items-center justify-between gap-2 text-xs text-stone-500">
                <span>{run.status}</span>
                <span>{run.citations.length} 条证据</span>
              </div>
              <pre className="whitespace-pre-wrap text-sm leading-6 text-stone-800">{run.answer_md || "正在翻资料…"}</pre>
            </div>
          )}
          {askErr && <p className="mt-3 text-sm text-red-700">{askErr}</p>}
          <div className="mt-4 rounded-lg border border-stone-200 bg-[#fffaf1] p-3 text-xs leading-5 text-stone-500">
            <FileSearch className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />
            AI 助理只能基于项目的需求、会议、文档等历史回答；找不到证据时会直接说明。
          </div>
        </aside>
      </div>
    </main>
  );
}
