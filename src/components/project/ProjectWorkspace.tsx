"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ArrowLeft, ChevronDown, FileCode, FileText, FolderOpen, FolderPlus, Info, PanelLeftClose, PanelLeftOpen, PanelRightClose, RefreshCw, Shield, Search, ShieldCheck, SquareTerminal, X, Zap } from "lucide-react";
import { ZoomControl } from "@/components/ZoomControl";
import { useZoom } from "@/lib/use-zoom";
import { PERMISSION_CHOICES, PERMISSION_HINTS, PERMISSION_LABELS } from "@/lib/backend";
import type { PermissionMode, Project } from "@/lib/types";
import { ChatPanel } from "@/components/chat/ChatPanel";
import { FileTree } from "@/components/explorer/FileTree";
import { FileViewer } from "@/components/explorer/FileViewer";
import { TreeOverlays, useTreeOps } from "@/components/explorer/tree-ops";
import { ChangesPanel } from "./ChangesPanel";
import { FlowPanel, MEMORY_INSTRUCTIONS_PATH } from "./FlowPanel";
import { MemoButton, MemoView } from "./MemoPanel";
import { TeamProvider, useTeamCtl, useTeamLive } from "./TeamContext";
import { ResizeHandle } from "./ResizeHandle";
import { ResizeHandleY } from "./ResizeHandleY";
import { TerminalPanel } from "./TerminalPanel";
import { resolveBackend, type FileListing } from "@/lib/backend";
import { appRulesText } from "@/lib/memory-prompt";
import { desktop, errorMessage, type GitStatus, type SheetBook } from "@/lib/desktop";
import { ConnectionBanner } from "@/components/remote/ConnectionBanner";
import { projectRoot } from "@/lib/ssh-core";
import { fileKind, isTextKind } from "@/lib/file-kind";
import {
  DEFAULT_RATIOS,
  PANE_MIN,
  RAIL_WIDTH,
  TERMINAL_MIN,
  TERMINAL_RATIO_DEFAULT,
  VIEWER_MIN,
  ratiosFromDrag,
  resolveLayout,
  resolvePaneWidths,
  resolveTerminalHeight,
  terminalRatioFromDrag,
  type PaneRatios,
} from "@/lib/pane-layout";
import { usePlatform } from "@/lib/platform";
import { routes } from "@/lib/routes";
import { useHydrated, useStoredState } from "@/lib/storage";
import { readMemory } from "@/lib/memory-store";
import { librarySkillName } from "@/lib/skills-store";
import { useProjects } from "@/lib/store";
import { parentDir, remapPath, withExpanded } from "@/lib/tree-paths";
import { useUiState } from "@/lib/ui-prefs";
import { useAsync } from "@/lib/use-async";

/** 이번 실행에서 표준 문서를 확인한 프로젝트 폴더 (프로젝트를 열 때마다 반복하지 않음) */
const docsChecked = new Set<string>();

/** 요소 너비(px). 창 크기·사이드바 접힘으로 바뀌면 다시 계산한다. */
function useElementWidth(el: HTMLElement | null) {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return width;
}

/** 요소 높이(px). */
function useElementHeight(el: HTMLElement | null) {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setHeight(entry.contentRect.height));
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return height;
}

// 탐색기 | 뷰어 | 채팅 3단. 경계선을 드래그해 너비를 조절하고(비율 저장), 탐색기·뷰어는 얇은 막대로 접어 채팅을 넓게 쓸 수 있다.
// active: 지금 화면에 보이는 프로젝트인지 (보이는 프로젝트만 폴더를 감시한다)
/** 프로젝트 화면 위쪽 바로가기 (루트의 표준 문서) */
/** 뷰어에 띄우는 읽기 전용 가상 문서: 앱이 Claude에게 넘기는 지침(프로젝트 밖 파일이라 전용 명령으로 읽는다) */
const APP_INSTRUCTIONS_PATH = "앱 지침 · AIWORKSPACE_MEMORY.md";
/** 공통 메모리 가상 문서 본문 (마크다운) */
function memoryDocText(): string {
  const text = readMemory().text.trim();
  return `# 공통 메모리\n\n${text || "(아직 저장된 메모리가 없습니다.)"}\n`;
}
const STANDARD_DOCS =[{ id: "status", label: "작업 현황", file: "작업현황.md" }];

/** 조직도(OrgChart)와 채팅(ChatPanel)이 팀 상태를 주고받도록 프로젝트 화면마다 TeamProvider를 둔다 */
export function ProjectWorkspace(props: { id: string; active?: boolean }) {
  return (
    <TeamProvider>
      <ProjectWorkspaceBody {...props} />
    </TeamProvider>
  );
}

function ProjectWorkspaceBody({ id, active = true }: { id: string; active?: boolean }) {
  const hydrated = useHydrated();
  const platform = usePlatform();
  const { projects, updateProject } = useProjects();
  const project = projects.find((p) => p.id === id);
  // 채팅 확대·축소: 막대는 이 머리줄에, 비율 적용·Ctrl+휠은 채팅 칸에 있다
  const chatZoom = useZoom("chat", { stickBottom: true });

  const [tab, setTab] = useState<"files" | "changes">("files");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(["src"]));
  // 펼친 폴더가 바뀔 때마다 올린다: 펼친 폴더의 안쪽 목록을 그때 읽는다 (처음부터 전부 읽지 않는다)
  const [expandNonce, setExpandNonce] = useState(0);
  const changeExpanded = (change: (prev: Set<string>) => Set<string>) => {
    setExpanded(change);
    setExpandNonce((n) => n + 1);
  };
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  // 뷰어에 파일 대신 개인 메모를 보이는 중 (파일을 열면 꺼진다)
  const [memoOpen, setMemoOpen] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);
  // 실시간 갱신용 버전: 올리면 이전 내용을 보여 주다가 조용히 다시 읽는다 (깜빡임 없음)
  const [treeVersion, setTreeVersion] = useState(0);
  const [fileVersion, setFileVersion] = useState(0);
  const selectedRef = useRef<string | null>(null);
  useEffect(() => {
    selectedRef.current = selectedPath;
  }, [selectedPath]);

  // 패널 너비: 드래그 중에는 화면에만 반영(draft)하고, 놓으면 비율을 저장한다
  const [panesEl, setPanesEl] = useState<HTMLDivElement | null>(null);
  const totalWidth = useElementWidth(panesEl);
  const { panes, setPanes, collapsed, setCollapsed, terminal, setTerminal } = useUiState();
  const [draft, setDraft] = useState<PaneRatios | null>(null);
  const ratios = draft ?? panes;
  const base = resolvePaneWidths(totalWidth, ratios);
  const layout = resolveLayout(totalWidth, ratios, collapsed);
  const measured = totalWidth > 0;
  const resizeTo = (pane: "files" | "chat", px: number) =>
    setDraft(ratiosFromDrag(totalWidth, { files: collapsed.files ? base.files : layout.files, chat: layout.chat }, pane, px));
  const commit = () => {
    if (draft) setPanes(draft);
    setDraft(null);
  };
  const filesStyle = measured ? { width: layout.files } : { width: `${ratios.files * 100}%` };
  const chatStyle = collapsed.code ? undefined : measured ? { width: layout.chat } : { width: `${ratios.chat * 100}%` };

  // 뷰어 아래 터미널 높이: 드래그 중에는 화면에만 반영(termDraft)하고, 놓으면 비율을 저장한다
  const [viewerEl, setViewerEl] = useState<HTMLDivElement | null>(null);
  const viewerAreaHeight = useElementHeight(viewerEl);
  const [termDraft, setTermDraft] = useState<number | null>(null);
  const termDraftRef = useRef<number | null>(null);
  const termRatio = termDraft ?? terminal.ratio;
  const termHeight = viewerAreaHeight > 0 ? resolveTerminalHeight(viewerAreaHeight, termRatio) : undefined;
  const resizeTerm = (px: number) => {
    const next = terminalRatioFromDrag(viewerAreaHeight, px);
    termDraftRef.current = next;
    setTermDraft(next);
  };
  const commitTerm = () => {
    if (termDraftRef.current !== null) setTerminal({ ratio: termDraftRef.current });
    termDraftRef.current = null;
    setTermDraft(null);
  };

  const resolution = useMemo(() => (project ? resolveBackend(project, platform) : null), [project, platform]);
  const backend = resolution?.backend ?? null;
  const localRoot = backend?.kind === "local" && project?.location ? projectRoot(project.location) : null; // 원격(SSH) 프로젝트는 ssh://… 형태
  const remoteHostId = project?.location?.remote?.hostId ?? null;
  const isLocal = backend?.kind === "local";

  const listingKey = backend && project ? `${backend.kind}:${project.id}` : null;
  const listing = useAsync<FileListing>(listingKey, () => backend!.listFiles(project!, [...expanded]), refreshCount + treeVersion + expandNonce);

  // Git 변경 목록: 파일이 바뀔 때마다(실시간 갱신) 함께 다시 읽는다
  const git = useAsync<GitStatus>(localRoot ? `git:${project?.id}` : null, () => desktop.gitStatus(localRoot!), refreshCount + treeVersion);
  const changes = git.status === "success" && git.data.isRepo ? git.data.changes : [];
  const hasChange = !!selectedPath && changes.some((c) => c.path === selectedPath);

  // 표준 문서(작업현황.md): 처음 열 때 없으면 만든다 (옛 TODO.md·기능명세서.md가 있으면 합쳐서 옮긴다)
  useEffect(() => {
    if (!localRoot || docsChecked.has(localRoot)) return;
    docsChecked.add(localRoot);
    desktop
      .ensureProjectDocs(localRoot)
      .then((created) => {
        if (created.length) setRefreshCount((n) => n + 1);
      })
      .catch((error) => console.error("[docs] 표준 문서를 만들지 못했습니다", error));
  }, [localRoot]);

  // 실시간 갱신: 보고 있는 프로젝트 폴더를 감시해 트리와 열린 파일을 자동으로 다시 읽는다.
  // 감시를 시작하지 못하는 환경(Linux 감시 한도, Drive 마운트 폴더 등)에서는 5초마다 다시 읽고, 창으로 돌아올 때도 한 번 다시 읽는다.
  const liveRoot = active ? localRoot : null;
  useEffect(() => {
    if (!liveRoot) return;
    let disposed = false;
    let treeTimer: ReturnType<typeof setTimeout> | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let unlisten: (() => void) | null = null;
    const reloadTree = () => {
      if (treeTimer) return; // 짧은 시간에 몰린 변경은 한 번만
      treeTimer = setTimeout(() => {
        treeTimer = null;
        setTreeVersion((n) => n + 1);
      }, 300);
    };
    const reloadAll = () => {
      reloadTree();
      setFileVersion((n) => n + 1);
    };
    void (async () => {
      const off = await listen<{ root: string; paths: string[] }>("project-fs-changed", (event) => {
        if (event.payload.root !== liveRoot) return;
        reloadTree();
        const open = selectedRef.current;
        // 경로가 아주 많으면(상한) 열린 파일도 바뀌었을 수 있다고 본다
        if (open && (event.payload.paths.length >= 500 || event.payload.paths.includes(open))) setFileVersion((n) => n + 1);
      });
      if (disposed) return off();
      unlisten = off;
      const watching = await desktop.watchProject(liveRoot).catch(() => false);
      if (disposed) return;
      reloadAll(); // 다른 탭에 가 있는 동안 바뀐 것을 반영
      if (!watching) poll = setInterval(reloadAll, 5000);
    })();
    window.addEventListener("focus", reloadAll);
    return () => {
      disposed = true;
      if (treeTimer) clearTimeout(treeTimer);
      if (poll) clearInterval(poll);
      unlisten?.();
      window.removeEventListener("focus", reloadAll);
      void desktop.unwatchProject(liveRoot).catch(() => {});
    };
  }, [liveRoot]);

  // 형식에 따라 읽는 방식이 다르다: 텍스트 계열은 글자로, 이미지·PDF는 바이트로, 그 밖의 형식은 읽지 않는다 (뷰어가 안내만 보여 줌).
  // 변경 내용을 볼 때는 파일 자체를 읽지 않는다 (삭제된 파일도 변경 내용은 볼 수 있다).
  const kind = selectedPath ? fileKind(selectedPath) : null;
  const contentKey = listingKey && selectedPath && kind && isTextKind(kind) && !showDiff ? `${listingKey}:${selectedPath}` : null;
  useStoredState<unknown>("memories", null); // 공통 메모리가 바뀌면 다시 그려 가상 문서를 새로 읽는다
  const memoryStamp = readMemory().updatedAt;
  const content = useAsync<string>(contentKey && selectedPath === MEMORY_INSTRUCTIONS_PATH ? `${contentKey}:${memoryStamp}` : contentKey, () => (selectedPath === APP_INSTRUCTIONS_PATH ? Promise.resolve(appRulesText()) : selectedPath === MEMORY_INSTRUCTIONS_PATH ? Promise.resolve(memoryDocText()) : librarySkillName(selectedPath) ? desktop.skillsRead(librarySkillName(selectedPath)!) : backend!.readFile(project!, selectedPath!)), refreshCount + fileVersion);
  const bytesKey = listingKey && selectedPath && (kind === "image" || kind === "pdf") && !showDiff ? `${listingKey}:bytes:${selectedPath}` : null;
  const bytes = useAsync<ArrayBuffer>(bytesKey, () => backend!.readFileBytes(project!, selectedPath!), refreshCount + fileVersion);
  const sheetKey = listingKey && selectedPath && kind === "sheet" && !showDiff ? `${listingKey}:sheet:${selectedPath}` : null;
  const sheet = useAsync<SheetBook>(sheetKey, () => backend!.readSheet(project!, selectedPath!), refreshCount + fileVersion);
  const diffKey = localRoot && showDiff && selectedPath ? `diff:${project?.id}:${selectedPath}` : null;
  const diff = useAsync<string>(diffKey, () => desktop.gitDiff(localRoot!, selectedPath!), refreshCount + fileVersion);

  // 파일 트리 조작: 새 파일·폴더 만들기, 트리 안에서 끌어 옮기기, 파일 관리자에서 끌어다 복사해 넣기
  const tree = useTreeOps({
    root: localRoot,
    enabled: active && !!localRoot && tab === "files" && !collapsed.files,
    expand: (dir) => changeExpanded((prev) => withExpanded(prev, dir)),
    onChanged: () => setRefreshCount((n) => n + 1),
    onOpenFile: (path) => {
      setSelectedPath(path);
      setMemoOpen(false);
      setShowDiff(false);
      if (collapsed.code) setCollapsed({ code: false });
    },
    onDeleted: (path) => {
      const inside = (p: string) => p === path || p.startsWith(`${path}/`);
      setSelectedPath((prev) => (prev && inside(prev) ? null : prev));
      changeExpanded((prev) => new Set([...prev].filter((p) => !inside(p))));
    },
    onMoved: (from, to) => {
      setSelectedPath((prev) => (prev ? remapPath(prev, from, to) : prev));
      changeExpanded((prev) => new Set([...prev].map((p) => remapPath(p, from, to))));
    },
  });

  // ChatPanel에 넘기는 콜백은 참조를 고정한다 (바뀌면 긴 대화의 모든 메시지가 다시 그려진다). 최신 값은 ref로 읽는다
  const collapsedRef = useRef({ code: collapsed.code, setCollapsed });
  useEffect(() => {
    collapsedRef.current = { code: collapsed.code, setCollapsed };
  });
  const chatOpenFile = useCallback((path: string) => {
    setSelectedPath(path);
    setMemoOpen(false);
    setShowDiff(false);
    if (collapsedRef.current.code) collapsedRef.current.setCollapsed({ code: false });
  }, []);
  const chatPermissionMode = useCallback((permissionMode: PermissionMode) => updateProject(id, { permissionMode }), [updateProject, id]);
  const chatAllowedTools = useCallback((allowedTools: string[]) => updateProject(id, { allowedTools }), [updateProject, id]);
  const chatLeadModel = useCallback((model: Pick<Project, "leadModel">) => updateProject(id, model), [updateProject, id]);

  if (!hydrated) return <p className="p-6 text-sm text-muted">불러오는 중…</p>;

  if (!project || !backend) {
    return (
      <div className="p-6 text-sm">
        <p className="mb-3">프로젝트를 찾을 수 없습니다.</p>
        <Link href={routes.home} className="text-accent underline">
          프로젝트 목록으로
        </Link>
      </div>
    );
  }

  /** 파일을 연다. 뷰어가 접혀 있으면 펼친다. diffMode: 변경 내용으로 연다 */
  const openFile = (path: string, diffMode: boolean) => {
    setSelectedPath(path);
    setMemoOpen(false);
    setShowDiff(diffMode);
    if (collapsed.code) setCollapsed({ code: false });
  };

  const docShortcuts = localRoot && (
    <div className="inline-flex items-center gap-1.5" data-testid="doc-shortcuts">
      {STANDARD_DOCS.map((doc) => {
        const exists = listing.status === "success" && listing.data.nodes.some((n) => n.type === "file" && n.name === doc.file);
        return (
          <button
            key={doc.file}
            onClick={() => openFile(doc.file, false)}
            disabled={!exists}
            title={exists ? `${doc.label} (${doc.file} 열기)` : `${doc.label} — ${doc.file} 파일이 없습니다`}
            aria-label={doc.label}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-border px-1.5 py-1.5 text-xs hover:bg-background disabled:opacity-40 @[320px]:px-2"
            data-testid={doc.id === "status" ? "open-doc-status" : `open-doc-${doc.id}`}
          >
            <FileText className="size-3.5" aria-hidden />
            <span className="hidden @[380px]:inline">{doc.label}</span>
          </button>
        );
      })}
    </div>
  );

  /** 뷰어 머리줄 오른쪽 버튼(터미널·접기): 파일 보기와 메모 보기가 함께 쓴다 */
  const viewerAction = (
    <>
      {localRoot && (
        <button
          onClick={() => setTerminal({ open: !terminal.open })}
          aria-label={terminal.open ? "터미널 닫기" : "터미널 열기"}
          aria-pressed={terminal.open}
          title={terminal.open ? "터미널 닫기 (셸은 계속 실행됩니다)" : remoteHostId ? "뷰어 아래에 터미널 열기 (원격 폴더로 ssh 접속)" : "뷰어 아래에 이 프로젝트 폴더의 터미널 열기"}
          className={`rounded p-1 hover:text-foreground ${terminal.open ? "bg-accent-soft text-accent" : "text-muted"}`}
          data-testid="toggle-terminal"
        >
          <SquareTerminal className="size-3.5" />
        </button>
      )}
      <button
        onClick={() => setCollapsed({ code: true })}
        aria-label="뷰어 접기"
        title="뷰어 접기 (채팅을 넓게)"
        className="rounded p-1 text-muted hover:text-foreground"
        data-testid="collapse-code"
      >
        <PanelRightClose className="size-3.5" />
      </button>
    </>
  );

  const backLink = (
    <Link href={routes.home} aria-label="프로젝트 목록" title="프로젝트 목록으로" className="shrink-0 rounded p-1 text-muted hover:text-foreground" data-testid="back-to-projects">
      <ArrowLeft className="size-4" />
    </Link>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={setPanesEl} className="flex min-h-0 flex-1" data-testid="workspace-panes">
        {collapsed.files ? (
          <Rail label="탐색기 펴기" icon={PanelLeftOpen} onExpand={() => setCollapsed({ files: false })} testId="rail-files" top={backLink} />
        ) : (
          <section className="@container flex shrink-0 flex-col bg-surface" style={filesStyle} data-testid="pane-files">
            <div className="flex items-center gap-2 border-b border-border px-2 py-2">
              {backLink}
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-sm font-semibold">{project.name}</h1>
                <p className="truncate text-xs text-muted" title={project.location?.path}>
                  {project.location?.remote ? `원격 · ${project.location.path}` : (project.location?.path ?? project.description)}
                </p>
              </div>
              {remoteHostId && <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[11px] text-muted" data-testid="remote-badge">SSH</span>}
            </div>
            {openError && <p className="border-b border-border px-3 py-1 text-xs text-red-600">{openError}</p>}
            <div className="flex items-center gap-1 whitespace-nowrap border-b border-border px-2 py-1.5 @max-[230px]:gap-0.5 @max-[230px]:px-1">
              <div role="tablist" aria-label="탐색기 보기" className="inline-flex shrink-0 rounded-md border border-border p-0.5 text-xs">
                <TabButton active={tab === "files"} onClick={() => setTab("files")} testId="tab-files">
                  파일
                </TabButton>
                <TabButton active={tab === "changes"} onClick={() => setTab("changes")} testId="tab-changes">
                  변경{changes.length > 0 ? ` ${changes.length}` : ""}
                </TabButton>
              </div>
              <div className="ml-auto flex shrink-0 items-center">
                {backend.kind === "local" && tab === "files" && (
                  <button
                    onClick={() => tree.startCreate(tree.activeDir, "dir")}
                    aria-label="새 폴더"
                    title="새 폴더 (선택한 폴더 안에 만듭니다)"
                    className="rounded p-1 text-muted hover:text-foreground @max-[230px]:p-0.5"
                    data-testid="tree-new-folder"
                  >
                    <FolderPlus className="size-3.5" />
                  </button>
                )}
                {localRoot && !remoteHostId && (
                  <button
                    onClick={async () => {
                      setOpenError(null);
                      try {
                        await desktop.openProjectFolder(localRoot);
                      } catch (error) {
                        setOpenError(errorMessage(error));
                      }
                    }}
                    aria-label="폴더 열기"
                    title="이 프로젝트 폴더를 파일 관리자(Windows 탐색기·Linux 파일 관리자)로 엽니다"
                    className="rounded p-1 text-muted hover:text-foreground @max-[230px]:p-0.5"
                    data-testid="open-folder"
                  >
                    <FolderOpen className="size-3.5" />
                  </button>
                )}
                {backend.kind === "local" && (
                  <button
                    onClick={() => setRefreshCount((n) => n + 1)}
                    aria-label="새로고침"
                    title="새로고침"
                    className="rounded p-1 text-muted hover:text-foreground @max-[230px]:p-0.5"
                  >
                    <RefreshCw className="size-3.5" />
                  </button>
                )}
                <button
                  onClick={() => setCollapsed({ files: true })}
                  aria-label="탐색기 접기"
                  title="탐색기 접기"
                  className="rounded p-1 text-muted hover:text-foreground @max-[230px]:p-0.5"
                  data-testid="collapse-files"
                >
                  <PanelLeftClose className="size-3.5" />
                </button>
              </div>
            </div>
            <TreeOverlays tree={tree} />
            <div
              className={`min-h-0 flex-1 overflow-y-auto p-2 ${tab === "files" && tree.ops.dropDir === "" ? "ring-2 ring-inset ring-accent" : ""}`}
              data-tree-dir={tab === "files" && localRoot ? "" : undefined}
              onContextMenu={tab === "files" && localRoot ? (event) => tree.ops.onContextMenu(event, "") : undefined}
              data-testid="tree-scroll"
            >
              {tab === "changes" ? (
                <ChangesPanel git={git} root={localRoot!} selectedPath={showDiff ? selectedPath : null} onSelect={(path) => openFile(path, true)} onChanged={() => setRefreshCount((n) => n + 1)} onReverted={(paths) => setSelectedPath((prev) => (prev && paths.some((p) => prev === p.replace(/\/$/, "") || prev.startsWith(p)) ? null : prev))} />
              ) : (
                <>
                  {listing.status === "loading" && <p className="p-2 text-sm text-muted">파일 목록을 불러오는 중…</p>}
                  {listing.status === "error" && <p className="p-2 text-sm text-red-600">{errorMessage(listing.error)}</p>}
                  {listing.status === "success" && listing.data.nodes.length === 0 && backend.kind !== "unavailable" && (
                    <p className="p-2 text-sm text-muted">빈 폴더입니다.</p>
                  )}
                  {listing.status === "success" && (
                    <FileTree
                      nodes={listing.data.nodes}
                      expanded={expanded}
                      total={listing.data.total}
                      selectedPath={showDiff ? null : selectedPath}
                      onToggle={(path) => {
                        tree.setActiveDir(path);
                        changeExpanded((prev) => {
                          const next = new Set(prev);
                          if (next.has(path)) next.delete(path);
                          else next.add(path);
                          return next;
                        });
                      }}
                      onSelect={(path) => {
                        tree.setActiveDir(parentDir(path));
                        openFile(path, false);
                      }}
                      ops={localRoot ? tree.ops : undefined}
                    />
                  )}
                </>
              )}
            </div>
            <PlatformNotice
              notice={
                resolution?.notice ??
                (tab === "files" && listing.status === "success" && listing.data.truncated
                  ? "항목이 20만 개를 넘거나 12단계보다 깊은 곳은 일부만 표시합니다. (node_modules, .git 등은 항상 제외)"
                  : undefined)
              }
            />
          </section>
        )}

        {!collapsed.files && !collapsed.code && (
          <ResizeHandle
            label="탐색기 너비 조절"
            side="left"
            value={layout.files}
            min={PANE_MIN.files}
            max={totalWidth - PANE_MIN.code - layout.chat}
            onResize={(px) => resizeTo("files", px)}
            onCommit={commit}
            onReset={() => setPanes({ ...ratios, files: DEFAULT_RATIOS.files })}
          />
        )}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <FlowPanel
          project={project}
          onModelChange={isLocal ? (model) => updateProject(project.id, model) : undefined}
          root={localRoot}
          refreshKey={refreshCount + treeVersion}
          onOpenInstruction={(path) => openFile(path ?? APP_INSTRUCTIONS_PATH, false)}
        />
        {remoteHostId && <ConnectionBanner hostId={remoteHostId} onReconnected={() => setRefreshCount((n) => n + 1)} />}
        <div className="flex min-h-0 min-w-0 flex-1">
        {collapsed.code ? (
          <Rail label="뷰어 펴기" icon={FileCode} onExpand={() => setCollapsed({ code: false })} testId="rail-code" />
        ) : (
          <section className="flex min-w-0 flex-1 flex-col" data-testid="pane-code">
            <div ref={setViewerEl} className="flex min-h-0 flex-1 flex-col">
              <div className="min-h-0 flex-1 overflow-hidden">
              {memoOpen ? (
                <MemoView projectId={project.id} action={viewerAction} />
              ) : (
              <FileViewer
                path={selectedPath}
                content={content.status === "success" ? content.data : undefined}
                bytes={bytes.status === "success" ? bytes.data : undefined}
                sheet={sheet.status === "success" ? sheet.data : undefined}
                loading={content.status === "loading" || bytes.status === "loading" || sheet.status === "loading"}
                error={
                  content.status === "error"
                    ? errorMessage(content.error)
                    : bytes.status === "error"
                      ? errorMessage(bytes.error)
                      : sheet.status === "error"
                        ? errorMessage(sheet.error)
                        : undefined
                }
                diff={
                  localRoot
                    ? {
                        active: showDiff,
                        hasChange,
                        text: diff.status === "success" ? diff.data : undefined,
                        loading: diff.status === "loading",
                        error: diff.status === "error" ? errorMessage(diff.error) : undefined,
                        onChange: setShowDiff,
                      }
                    : undefined
                }
                action={viewerAction}
              />
              )}
              </div>
              {terminal.open && localRoot && project && (
                <>
                  <ResizeHandleY
                    label="뷰어와 터미널 높이 조절"
                    value={termHeight ?? 0}
                    min={TERMINAL_MIN}
                    max={Math.max(TERMINAL_MIN, viewerAreaHeight - VIEWER_MIN)}
                    onResize={resizeTerm}
                    onCommit={commitTerm}
                    onReset={() => setTerminal({ ratio: TERMINAL_RATIO_DEFAULT })}
                  />
                  <div className="shrink-0" style={{ height: termHeight }} data-testid="project-terminal-pane">
                    <TerminalPanel
                      sessionKey={`p-${project.id}`}
                      root={localRoot}
                      title="터미널"
                      ids={{ section: "project-terminal", host: "project-terminal-host", restart: "project-terminal-restart", error: "project-terminal-error" }}
                      autoFocus
                      bare
                    />
                  </div>
                </>
              )}
            </div>
          </section>
        )}

        {!collapsed.code && (
          <ResizeHandle
            label="채팅 너비 조절"
            side="right"
            value={layout.chat}
            min={PANE_MIN.chat}
            max={totalWidth - PANE_MIN.code - layout.files}
            onResize={(px) => resizeTo("chat", px)}
            onCommit={commit}
            onReset={() => setPanes({ ...ratios, chat: DEFAULT_RATIOS.chat })}
          />
        )}

        <section className={`flex flex-col bg-surface ${collapsed.code ? "min-w-0 flex-1" : "shrink-0"}`} style={chatStyle} data-testid="pane-chat">
          <div className="@container relative flex h-10 shrink-0 items-center gap-1 whitespace-nowrap @[320px]:gap-1.5 border-b border-border px-2 text-xs" data-testid="chat-tabbar">
            <ChatTargetName />
            <MemoButton active={memoOpen} onToggle={() => { setMemoOpen((v) => !v); if (collapsed.code) setCollapsed({ code: false }); }} />
            {docShortcuts}
            <ChatZoomButton zoom={chatZoom.zoom} onChange={chatZoom.setZoom} />
            {isLocal && (
              <PermissionButton
                mode={project.permissionMode ?? "default"}
                rules={project.allowedTools ?? []}
                onModeChange={(permissionMode) => updateProject(project.id, { permissionMode })}
                onRulesChange={(allowedTools) => updateProject(project.id, { allowedTools })}
              />
            )}
          </div>
          <div className="flex min-h-0 flex-1 flex-col">
            <ChatPanel
              project={project}
              backend={backend}
              onPermissionModeChange={chatPermissionMode}
              onAllowedToolsChange={chatAllowedTools}
              onLeadModelChange={chatLeadModel}
              zoom={chatZoom.zoom}
              bindZoom={chatZoom.bind}
              onOpenFile={chatOpenFile}
            />
          </div>
        </section>
        </div>
        </div>
      </div>
    </div>
  );
}

/** 머리줄의 대화 상대 이름: 대화 상대만 구독해 팀 상태(live) 갱신에는 다시 그려지지 않는다 */
function ChatTargetName() {
  const { target } = useTeamCtl();
  return (
    <span className="min-w-8 flex-1 truncate text-xs text-muted" data-testid="chat-target-name">
      {target ?? "총괄"}
    </span>
  );
}

/** 머리줄 채팅 확대 버튼: 돋보기 + 비율만 보이고, 누르면 아래에 확대·축소 막대 팝오버가 뜬다 */
function ChatZoomButton({ zoom, onChange }: { zoom: number; onChange: (zoom: number) => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const changed = Math.round(zoom) !== 100;
  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title="채팅 확대·축소 (Ctrl+휠)"
        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-border px-1.5 py-1.5 text-xs hover:bg-background @[320px]:px-2"
        data-testid="chat-zoom-open"
      >
        <Search className="size-3.5 text-muted" aria-hidden />
        <span className={`tabular-nums ${changed ? "font-medium text-accent" : "text-muted"}`}>{Math.round(zoom)}%</span>
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-1 rounded-lg border border-border bg-surface p-2 shadow-lg">
          <ZoomControl zoom={zoom} onChange={onChange} label="채팅 확대·축소" testId="chat-zoom" />
        </div>
      )}
    </div>
  );
}

/**
 * 머리줄 권한 버튼: 지금 모드를 보여 주고 누르면 다른 모드로 바꾼다(변경 전 확인 ↔ 자동 승인, 그 밖의 옛 모드는 변경 전 확인으로).
 * 변경 전 확인일 때만 오른쪽 ▾로 "항상 허용" 규칙 목록을 연다. 규칙 해제는 실행 중에는 막는다.
 */
function PermissionButton({
  mode,
  rules,
  running,
  onModeChange,
  onRulesChange,
}: {
  mode: PermissionMode;
  rules: string[];
  running?: boolean;
  onModeChange: (mode: PermissionMode) => void;
  onRulesChange: (rules: string[]) => void;
}) {
  const live = useTeamLive();
  const busy = running ?? live.running;
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const legacy = !PERMISSION_CHOICES.includes(mode);
  const auto = mode === "auto";
  const showRules = mode === "default";
  const next: PermissionMode = auto ? "default" : legacy ? "default" : "auto";
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const Icon = auto ? Zap : Shield;
  return (
    <div ref={rootRef} className="relative shrink-0">
      <div className={`inline-flex items-stretch overflow-hidden whitespace-nowrap rounded-md border text-xs ${auto ? "border-amber-500 bg-amber-500 text-white dark:bg-amber-400 dark:text-zinc-950" : "border-border"}`}>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            onModeChange(next);
          }}
          title={`${PERMISSION_HINTS[mode]} 누르면 ${PERMISSION_LABELS[next]}(으)로 바뀝니다.`}
          aria-label={`에이전트 권한: ${PERMISSION_LABELS[mode]}. 누르면 ${PERMISSION_LABELS[next]}로 바꿉니다`}
          className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap px-1.5 py-1.5 @[320px]:px-2 ${auto ? "" : "hover:bg-background"}`}
          data-testid="permission-toggle"
          data-mode={mode}
        >
          <Icon className="size-3.5" aria-hidden />
          {auto ? "자동" : mode === "default" ? "확인" : "확인으로"}
        </button>
        {showRules && (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-label={`항상 허용 규칙 ${rules.length}개 보기`}
            title="항상 허용 규칙"
            className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap border-l border-border px-1.5 text-muted hover:bg-background hover:text-foreground"
            data-testid="allowed-rules-open"
          >
            {rules.length > 0 && <span>{rules.length}</span>}
            <ChevronDown className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
      {showRules && open && (
        <div className="absolute right-0 top-full z-30 mt-1 w-72 rounded-lg border border-border bg-surface p-2 text-xs shadow-lg" data-testid="allowed-rules">
          <p className="mb-1 flex items-center gap-1 font-medium text-muted">
            <ShieldCheck className="size-3.5" aria-hidden />
            항상 허용
          </p>
          {rules.length === 0 ? (
            <p className="text-muted">항상 허용한 규칙이 없습니다.</p>
          ) : (
            <ul className="space-y-1" aria-label="항상 허용 규칙">
              {rules.map((rule) => (
                <li key={rule} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono" title={rule}>
                    {rule}
                  </span>
                  <button
                    type="button"
                    onClick={() => onRulesChange(rules.filter((r) => r !== rule))}
                    disabled={busy}
                    aria-label={`${rule} 허용 해제`}
                    className="rounded p-0.5 text-muted hover:text-red-600 disabled:opacity-40"
                    data-testid="allowed-rule-remove"
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** 접힌 패널: 얇은 막대의 버튼을 누르면 다시 펼친다 */
function Rail({ label, icon: Icon, onExpand, testId, top }: { label: string; icon: typeof FileCode; onExpand: () => void; testId: string; top?: React.ReactNode }) {
  return (
    <div style={{ width: RAIL_WIDTH }} className="flex shrink-0 flex-col items-center border-r border-border bg-surface text-muted">
      {top && <div className="pt-1.5">{top}</div>}
      <button
        onClick={onExpand}
        title={label}
        aria-label={label}
        data-testid={testId}
        className="flex w-full flex-1 flex-col items-center py-2.5 hover:bg-background hover:text-foreground"
      >
        <Icon className="size-4" aria-hidden />
      </button>
    </div>
  );
}

function TabButton({ active, onClick, testId, children }: { active: boolean; onClick: () => void; testId: string; children: React.ReactNode }) {
  return (
    <button
      role="tab"
      aria-selected={active}
      onClick={onClick}
      data-testid={testId}
      className={`shrink-0 whitespace-nowrap rounded px-2 py-0.5 @max-[230px]:px-1.5 ${active ? "bg-accent text-white dark:text-zinc-950" : "text-muted hover:text-foreground"}`}
    >
      {children}
    </button>
  );
}

/** 실행할 수 없는 이유나 주의 사항 안내 */
function PlatformNotice({ notice }: { notice?: string }) {
  if (!notice) return null;
  return (
    <p className="flex gap-1.5 border-t border-border px-4 py-2 text-xs text-muted">
      <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      {notice}
    </p>
  );
}
