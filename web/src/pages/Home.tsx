import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, Archive, ArrowRight, FolderOpen, Plus, RotateCcw, Trash2, UserRound, X } from "lucide-react";
import { api } from "@/lib/api";
import type { Project } from "@/lib/types";
import { ProjectStateConfirm } from "@/components/ProjectStateConfirm";

type ProjectState = "active" | "archived" | "deleted";
type ProjectAction = "archive" | "delete" | "restore";

export function Home() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [state, setState] = useState<ProjectState>("active");
  const [creating, setCreating] = useState(false);
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [action, setAction] = useState<{ project: Project; type: ProjectAction } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const stateRef = useRef<ProjectState>("active");
  const refreshTokenRef = useRef(0);
  const actionSeqRef = useRef(0);
  const creatingBusyRef = useRef(false);
  const actionBusyRef = useRef(false);

  const projectMatchesState = (project: Project, targetState: ProjectState) => {
    if (targetState === "active") return !project.archived && !project.deleted_at;
    if (targetState === "archived") return project.archived && !project.deleted_at;
    return !!project.deleted_at;
  };

  const refresh = async (targetState = state) => {
    const token = ++refreshTokenRef.current;
    try {
      const nextProjects = await api.listProjects(targetState);
      if (token !== refreshTokenRef.current || stateRef.current !== targetState) return;
      setProjects(nextProjects);
      setErr(null);
    } catch (e: any) {
      if (token !== refreshTokenRef.current || stateRef.current !== targetState) return;
      setErr(String(e));
    }
  };

  const resetStateView = (targetState: ProjectState) => {
    stateRef.current = targetState;
    refreshTokenRef.current++;
    actionSeqRef.current++;
    setProjects([]);
    setAction(null);
    setActionBusy(false);
    setActionErr(null);
    actionBusyRef.current = false;
    setErr(null);
  };

  useEffect(() => {
    resetStateView(state);
    refresh(state);
    /* eslint-disable-next-line */
  }, [state]);

  const submit = async () => {
    if (creatingBusyRef.current) return;
    creatingBusyRef.current = true;
    setErr(null);
    setCreatingBusy(true);
    try {
      await api.createProject({ name: name.trim(), slug: slug.trim() });
      setName(""); setSlug(""); setCreating(false);
      refresh();
    } catch (e: any) {
      setErr(String(e));
    } finally {
      creatingBusyRef.current = false;
      setCreatingBusy(false);
    }
  };

  const runProjectAction = async () => {
    if (!action || actionBusyRef.current) return;
    const target = action;
    const targetState = stateRef.current;
    const seq = ++actionSeqRef.current;
    const isCurrentAction = () =>
      actionSeqRef.current === seq &&
      stateRef.current === targetState &&
      projectMatchesState(target.project, targetState);
    if (!isCurrentAction()) return;
    actionBusyRef.current = true;
    setActionBusy(true);
    setActionErr(null);
    try {
      if (target.type === "archive") await api.archiveProject(target.project.id);
      if (target.type === "delete") await api.deleteProject(target.project.id);
      if (target.type === "restore") await api.restoreProject(target.project.id);
      if (!isCurrentAction()) return;
      setAction(null);
      await refresh(targetState);
    } catch (e: any) {
      if (isCurrentAction()) setActionErr(String(e));
    } finally {
      actionBusyRef.current = false;
      if (isCurrentAction()) setActionBusy(false);
    }
  };

  const selectState = (targetState: ProjectState) => {
    if (actionBusyRef.current) return;
    if (targetState === stateRef.current) return;
    resetStateView(targetState);
    setState(targetState);
  };

  const openProjectAction = (project: Project, type: ProjectAction) => {
    if (!projectMatchesState(project, stateRef.current)) return;
    setAction({ project, type });
    setActionErr(null);
  };

  const stateTabs: { key: ProjectState; label: string }[] = [
    { key: "active", label: "正常" },
    { key: "archived", label: "已归档" },
    { key: "deleted", label: "回收站" },
  ];

  return (
    <main className="narrow-container">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="eyebrow">项目</p>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight text-stone-950">项目</h1>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-stone-500">
            把需求按项目收口，后续澄清、接单、交付都从这里进入。
          </p>
        </div>
        <button
          className={creating ? "button-secondary" : "button-primary"}
          onClick={() => setCreating((v) => !v)}
        >
          {creating ? <X className="h-4 w-4" aria-hidden="true" /> : <Plus className="h-4 w-4" aria-hidden="true" />}
          {creating ? "取消" : "新建项目"}
        </button>
      </div>

      {creating && (
        <div className="paper-surface mt-6 p-5">
          <div className="grid gap-3 sm:grid-cols-2">
            <input
              className="field"
              aria-label="项目名"
              placeholder="项目名（可中文）"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <input
              className="field font-mono"
              aria-label="项目 slug"
              placeholder="slug (a-z0-9-_，用于路径/编号前缀)"
              value={slug}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
            />
          </div>
          {err && (
            <p className="mt-3 flex items-center gap-2 text-sm text-red-700">
              <AlertCircle className="h-4 w-4" aria-hidden="true" />
              {err}
            </p>
          )}
          <button
            className="button-primary mt-4"
            disabled={creatingBusy || !name.trim() || !slug.trim()}
            onClick={submit}
          >
            {creatingBusy ? "创建中..." : "创建"}
          </button>
        </div>
      )}

      {!creating && err && (
        <p className="mt-5 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <AlertCircle className="h-4 w-4" aria-hidden="true" />
          {err}
        </p>
      )}

      <div className="mt-6 flex flex-wrap gap-2">
        {stateTabs.map((tab) => (
          <button
            key={tab.key}
            className={`button-secondary min-h-9 px-3 py-1.5 text-xs ${state === tab.key ? "border-stone-950 bg-stone-950 text-[#fffdf8]" : ""}`}
            onClick={() => selectState(tab.key)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <ul className="paper-surface mt-8 divide-y divide-stone-200/80 overflow-hidden">
        {projects.length === 0 && (
          <li className="m-4 flex flex-col items-center gap-3 rounded-lg border border-dashed border-stone-300 bg-stone-50/40 px-6 py-10 text-center">
            <div className="grid h-12 w-12 place-items-center rounded-full bg-stone-100 text-stone-400">
              <FolderOpen className="h-6 w-6" aria-hidden="true" />
            </div>
            <p className="text-sm font-medium text-stone-700">
              {state === "active" ? "还没有项目" : state === "archived" ? "归档夹里是空的" : "回收站是空的"}
            </p>
            <p className="max-w-prose text-xs text-stone-500">
              {state === "active"
                ? "项目是需求的容器。建一个项目（比如「2026 Q1 营销」），然后往里面提需求 — AI 会帮你打磨清楚，团队接走后会自动通知你验收。"
                : state === "archived"
                ? "归档的项目仍可恢复或永久删除；切到「正常」标签管理在用项目。"
                : "切到「正常」或「已归档」标签管理项目；30 天后回收站会自动清理。"}
            </p>
            {state === "active" && !creating && (
              <button className="button-primary mt-2" onClick={() => setCreating(true)}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                建一个开始
              </button>
            )}
          </li>
        )}
        {projects.map((p) => (
          <li key={p.id} className="group flex flex-col gap-3 px-4 py-4 transition hover:bg-white sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <div className="min-w-0">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <FolderOpen className="h-4 w-4 shrink-0 text-stone-400" aria-hidden="true" />
                <Link to={`/p/${p.id}`} className="truncate text-base font-semibold text-stone-950 group-hover:underline">
                  {p.name}
                </Link>
                <span className="pill font-mono">{p.slug}</span>
                {p.archived && !p.deleted_at && <span className="pill border-[#e0c895] bg-[#fff7e2] text-[#8a5d10]">已归档</span>}
                {p.deleted_at && <span className="pill border-red-200 bg-red-50 text-red-700">回收站</span>}
              </div>
              {p.description && <p className="mt-2 line-clamp-2 text-sm text-stone-500">{p.description}</p>}
              <p className="mt-2 flex items-center gap-1.5 text-xs text-stone-400">
                <UserRound className="h-3.5 w-3.5" aria-hidden="true" />
                {p.owner_nickname}
              </p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              {!p.deleted_at && (
                <Link to={`/p/${p.id}`} className="button-secondary w-full sm:w-auto">
                  打开
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
              )}
              {!p.archived && !p.deleted_at && (
                <Link to={`/p/${p.id}/new`} className="button-secondary w-full sm:w-auto">
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  提一条新需求
                </Link>
              )}
              {!p.archived && !p.deleted_at && (
                <button className="button-secondary w-full sm:w-auto" onClick={() => openProjectAction(p, "archive")}>
                  <Archive className="h-4 w-4" aria-hidden="true" />
                  归档
                </button>
              )}
              {(p.archived || p.deleted_at) && (
                <button className="button-primary w-full sm:w-auto" onClick={() => openProjectAction(p, "restore")}>
                  <RotateCcw className="h-4 w-4" aria-hidden="true" />
                  恢复
                </button>
              )}
              {!p.deleted_at && (
                <button className="button-danger w-full sm:w-auto" onClick={() => openProjectAction(p, "delete")}>
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                  删除
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {action && (
        <ProjectStateConfirm
          project={action.project}
          action={action.type}
          busy={actionBusy}
          error={actionErr}
          onCancel={() => { if (!actionBusyRef.current) setAction(null); }}
          onConfirm={runProjectAction}
        />
      )}
    </main>
  );
}
