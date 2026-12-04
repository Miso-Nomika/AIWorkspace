"use client";

// 조직도 줄 아래 사이드바 뺀 폭 전체의 "작업 흐름" 패널: 얇은 머리줄 → 폭 전체의 총괄 줄 → 아래에 왼쪽 팀원 열(고정),
// 작업 박스(조사·팀원 호출·직접 수정·정리)를 오른쪽으로 잇고, 맨 오른쪽에 지침 목록. 각 박스 아래에 그 작업에 불린 팀원 노드를 세로선으로 잇는다. 늘 보이며(일이 없으면 점선 자리표시),
// 아래 가장자리를 끌어 높이를 바꾸고 접을 수 있다(ui-prefs에 저장). 데이터는 ChatPanel이 TeamContext에 올린 live.

import { Check, ChevronDown, ChevronRight, Circle, CircleAlert, Loader2, Pause, Plus, RefreshCw, Search, Square } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ZoomControl } from "@/components/ZoomControl";
import { modelLabel } from "@/lib/models";
import { buildFlowTasks, formatDuration, taskStateOf, type BoxState, type FlowTask } from "@/lib/team-plan";
import { numberRoles, teamStateLabel, type TeamState } from "@/lib/team-status";
import type { Project } from "@/lib/types";
import { FLOW_MAX, FLOW_MIN, FLOW_SIDE_MAX, FLOW_SIDE_MIN, FLOW_TEAM_MAX, FLOW_TEAM_MIN, normalizeFlowHeight, normalizeFlowSideWidth, normalizeFlowTeamWidth, useUiState } from "@/lib/ui-prefs";
import { useZoom } from "@/lib/use-zoom";
import { desktop, type InstructionItem, type McpServer } from "@/lib/desktop";
import { CODEX_NEEDED, useCodexStatus } from "@/lib/codex-status";
import { useImageGen } from "@/lib/image-gen-store";
import { enableMcp, useEnabledMcp, useInstructionTab } from "@/lib/mcp-store";
import { isPlaceholder, mcpFixPrompt, mcpInstallError, mcpTestErrorText } from "@/lib/mcp-install";
import { testMcp, useMcpTests } from "@/lib/mcp-test";
import { librarySkillPath, useEnabledSkills } from "@/lib/skills-store";
import { installSkillFromUrl, syncSkillsNow } from "@/lib/skills-sync";
import { skillInstallError } from "@/lib/skills-install";
import { LeadRow, OrgColumn, OrgCompact } from "./OrgChart";
import { useTeam } from "./TeamContext";

const DOT: Record<TeamState, string> = {
  idle: "bg-zinc-400",
  waking: "bg-sky-500 animate-pulse",
  working: "bg-green-500 animate-pulse",
  waiting: "bg-orange-500 animate-pulse",
  done: "bg-zinc-400",
  error: "bg-red-500",
  stopped: "rounded-sm! bg-zinc-400 dark:bg-zinc-500",
};

/** 단계 박스: 제목이 다 보이는 폭, 한 줄(h-6) */
const STEP_BOX = "flex h-6 min-w-16 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border bg-surface px-2 text-[11px]";
/** 팀원 노드: 두 줄(h-11), 폭은 내용에 맞고 같은 열의 단계 박스와 폭을 맞춘다 */
const MEMBER_BOX = "flex h-11 min-w-16 shrink-0 flex-col justify-center whitespace-nowrap rounded-lg border bg-surface px-2 text-xs";

function StepIcon({ state }: { state: BoxState }) {
  if (state === "done") return <Check className="size-3.5 shrink-0 text-accent" aria-hidden />;
  if (state === "doing") return <Loader2 className="size-3.5 shrink-0 animate-spin text-accent" aria-hidden />;
  if (state === "waiting") return <Pause className="size-3.5 shrink-0 text-accent" aria-hidden />;
  if (state === "unfinished") return <CircleAlert className="size-3.5 shrink-0 text-orange-600" aria-hidden />;
  if (state === "stopped") return <Square className="size-3 shrink-0 fill-current text-zinc-500 dark:text-zinc-400" aria-hidden />;
  return <Circle className="size-3.5 shrink-0 text-muted" aria-hidden />;
}

/** 진행 중일 때만 1초마다 갱신되는 현재 시각(ms) */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

interface Edge {
  key: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  active: boolean;
  /** 중단된 박스로 들어가는 선: 흐리게 */
  dim: boolean;
}

/** 가지 그래프: 칸(열) = 목록 순서, 줄(lane) = 가로 행. 박스 위치를 재서 SVG 연결선을 박스 뒤에 깐다 */
function FlowGraph({ tasks, doingKey, doingRef, renderMember }: { tasks: FlowTask[]; doingKey: string | undefined; doingRef: React.RefObject<HTMLLIElement | null>; renderMember: (id: string) => React.ReactNode }) {
  const wrapRef = useRef<HTMLOListElement | null>(null);
  const stepRefs = useRef(new Map<string, HTMLDivElement>());
  const [geo, setGeo] = useState<{ w: number; h: number; edges: Edge[] }>({ w: 0, h: 0, edges: [] });
  const laneCount = tasks.reduce((m, t) => Math.max(m, t.lane + 1), 1);
  // TODO: FlowTask.col이 생기면 캐스팅을 없앤다 (없으면 목록 순서가 칸)
  const colOf = (t: FlowTask, i: number) => (t as { col?: number }).col ?? i;
  const colCount = tasks.reduce((m, t, i) => Math.max(m, colOf(t, i) + 1), 1);

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const measure = () => {
      const edges: Edge[] = [];
      for (const t of tasks) {
        const to = stepRefs.current.get(t.key);
        if (!to) continue;
        for (const fromKey of t.from) {
          const from = stepRefs.current.get(fromKey);
          if (!from) continue;
          const src = tasks.find((x) => x.key === fromKey);
          edges.push({
            key: `${fromKey}>${t.key}`,
            x1: from.offsetLeft + from.offsetWidth,
            y1: from.offsetTop + from.offsetHeight / 2,
            x2: to.offsetLeft,
            y2: to.offsetTop + to.offsetHeight / 2,
            active: src?.state === "done",
            dim: t.state === "stopped",
          });
        }
      }
      setGeo((prev) => {
        const next = { w: wrap.offsetWidth, h: wrap.offsetHeight, edges };
        return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(wrap);
    for (const el of stepRefs.current.values()) observer.observe(el);
    return () => observer.disconnect();
  }, [tasks]);

  return (
    <ol ref={wrapRef} className="relative grid min-w-max items-start gap-x-6 gap-y-2" style={{ gridTemplateColumns: `repeat(${colCount}, max-content)`, gridTemplateRows: `repeat(${laneCount}, auto)` }}>
      <svg aria-hidden className="pointer-events-none absolute left-0 top-0" width={geo.w} height={geo.h} data-testid="flow-edges">
        {geo.edges.map((e) => (
          <line key={e.key} x1={e.x1} y1={e.y1} x2={e.x2} y2={e.y2} strokeWidth={1} className={`${e.active ? "stroke-accent" : "stroke-border"} ${e.dim ? "opacity-40" : ""}`} />
        ))}
      </svg>
      {tasks.map((t, i) => (
        <li key={t.key} ref={t.key === doingKey ? doingRef : undefined} className="flex w-max flex-col items-stretch" style={{ gridColumn: colOf(t, i) + 1, gridRow: t.lane + 1 }}>
          <div
            ref={(el) => {
              if (el) stepRefs.current.set(t.key, el);
              else stepRefs.current.delete(t.key);
            }}
            className={`${STEP_BOX} ${t.state === "doing" ? "border-accent bg-accent/10" : t.state === "waiting" ? "border-accent" : t.state === "unfinished" ? "border-orange-500" : t.state === "stopped" ? "border-zinc-400 text-zinc-500 opacity-60 dark:border-zinc-600 dark:text-zinc-400" : "border-border"} ${t.state === "pending" ? "text-muted" : ""}`}
            title={t.title}
            data-testid="flow-step"
            data-state={t.state}
            data-source={t.source}
            data-lane={t.lane}
          >
            <StepIcon state={t.state} />
            <span className={`min-w-0 max-w-36 truncate ${t.state === "doing" ? "font-medium text-accent" : ""}`}>{t.title}</span>
            {t.state === "waiting" && <span className="text-[10px] text-accent">허락 대기</span>}
            {t.state === "unfinished" && <span className="text-[10px] text-orange-600">못 마침</span>}
          </div>
          {t.members.map(renderMember)}
        </li>
      ))}
    </ol>
  );
}

function Vline() {
  return <span aria-hidden className="h-1 w-px shrink-0 self-center bg-border" />;
}

interface MemberInfo {
  id: string;
  name: string;
  title: string;
  state: TeamState;
  model?: string;
  startedAt?: string;
  endedAt?: string;
  /** 같은 팀원을 다시 부른 호출끼리 같은 값 (가지 배치용) */
  who?: string;
  /** 새 지시로 바뀐 앞 호출의 id (같은 줄 이어가기) */
  replaces?: string;
}

function MemberNode({ member, name, now, onOpen }: { member?: MemberInfo; name: string; now: number; onOpen: () => void }) {
  const state: TeamState = member?.state ?? "done";
  let elapsed = "";
  if (member?.startedAt) {
    const end = member.endedAt ? Date.parse(member.endedAt) : now;
    elapsed = formatDuration(Math.max(0, end - Date.parse(member.startedAt)));
  }
  return (
    <>
      <Vline />
      <button
        type="button"
        onClick={onOpen}
        className={`${MEMBER_BOX} text-left hover:bg-background ${state === "waiting" ? "border-orange-500" : "border-border"}`}
        title={[name, teamStateLabel(state), member?.model ? modelLabel(member.model) : ""].filter(Boolean).join(" · ")}
        aria-label={`${name}와 대화`}
        data-testid="flow-member"
        data-state={state}
      >
        <span className="flex items-center gap-1">
          <span className={`inline-block size-2 shrink-0 rounded-full ${DOT[state]}`} aria-hidden />
          <span className="font-medium">{name}</span>
          {elapsed && <span className="ml-auto pl-1 text-[10px] text-muted">{elapsed}</span>}
        </span>
        <span className="h-3.5 text-[10px] leading-3.5 text-muted">{member?.model ? modelLabel(member.model) : teamStateLabel(state)}</span>
      </button>
    </>
  );
}

type ModelChange = (model: Pick<Project, "leadModel">) => void;

/** 공통 메모리를 뷰어에 보일 가상 문서 경로 (앱 지침과 같은 방식) */
export const MEMORY_INSTRUCTIONS_PATH = "공통 메모리 · MEMORY.md";

type ListItem = Omit<InstructionItem, "kind"> & { kind: InstructionItem["kind"] | "memory" | "tool" };

const KIND_LABEL: Record<ListItem["kind"], string> = { app: "앱", memory: "메모리", project: "프로젝트", skill: "스킬", library: "스킬", mcp: "MCP", tool: "도구" };

/** "지침" 탭: 앱 지침·프로젝트 CLAUDE.md·프로젝트 스킬·스킬 보관함(프로젝트별 켬/끔). 파일 감시 신호(refreshKey)와 총괄 실행 시작·끝에 다시 읽는다 (주기 폴링 없음) */
function InstructionList({ projectId, root, refreshKey, running, onOpen }: { projectId: string; root: string | null; refreshKey: number; running: boolean; onOpen: (path: string | null) => void }) {
  const [items, setItems] = useState<InstructionItem[]>([]);
  const { enabled, toggle } = useEnabledSkills(projectId);
  const { enabled: mcpEnabled, toggle: mcpToggle } = useEnabledMcp(projectId);
  const mcpState = useMcpTests(root);
  const { sendToChat } = useTeam();
  const [mcpOpen, setMcpOpen] = useState<string | null>(null);
  const { tab, setTab } = useInstructionTab();
  const imageGen = useImageGen(projectId);
  const codex = useCodexStatus();
  const [syncedAt, setSyncedAt] = useState(0);
  const [highlight, setHighlight] = useState<string | null>(null);
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(null), 2500);
    return () => clearTimeout(timer);
  }, [highlight]);
  const wasRunning = useRef(running);
  useEffect(() => {
    // 총괄 실행이 끝났을 때만 스킬 보관함을 동기화하고 목록을 다시 읽는다
    if (wasRunning.current && !running) void syncSkillsNow().then(() => setSyncedAt(Date.now()));
    wasRunning.current = running;
  }, [running]);
  useEffect(() => {
    if (!root) return;
    let stale = false;
    desktop
      .instructionsList(root)
      .then((list) => !stale && setItems(list))
      .catch((error) => console.error("[instructions] 지침 목록을 읽지 못했습니다", error));
    return () => {
      stale = true;
    };
  }, [root, refreshKey, running, syncedAt]);
  const base: InstructionItem[] = items.length ? items : [{ kind: "app", label: "앱 지침", path: null, description: "AIWorkspace가 Claude에게 넘기는 지침" }];
  const memoryItem: ListItem = { kind: "memory", label: "공통 메모리", path: MEMORY_INSTRUCTIONS_PATH, description: "모든 프로젝트에 적용되는 공통 메모리" };
  const appAt = base.findIndex((it) => it.kind === "app");
  const withMemory: ListItem[] = [...base.slice(0, appAt + 1), memoryItem, ...base.slice(appAt + 1)];
  // 위 탭 두 개: 기술문서(앱 지침·메모리·CLAUDE.md·스킬) / MCP
  const mcpItems = withMemory.filter((it) => it.kind === "mcp");
  const mcpOn = mcpItems.filter((it) => mcpEnabled.includes(it.label)).length;
  const mcpFailed = mcpItems.some((it) => mcpState(it.label)?.status === "failed");
  const toolItem: ListItem = { kind: "tool", label: "이미지 생성 (Codex)", path: null, description: "Codex로 이미지를 만들어 프로젝트에 저장하는 도구" };
  const shown: ListItem[] = tab === "mcp" ? mcpItems : [...withMemory.filter((it) => it.kind !== "mcp"), toolItem];
  const tabs: { id: "docs" | "mcp"; label: string }[] = [
    { id: "docs", label: "기술문서" },
    { id: "mcp", label: "MCP" },
  ];
  return (
    <div className="flex flex-col gap-1">
    <div role="tablist" aria-label="지침 분류" className="grid min-w-0 grid-cols-2 gap-1 whitespace-nowrap" data-testid="instruction-tabs">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          id={`instruction-tab-${t.id}`}
          aria-selected={tab === t.id}
          tabIndex={tab === t.id ? 0 : -1}
          onClick={() => setTab(t.id)}
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") return;
            e.preventDefault();
            const next = e.key === "Home" ? "docs" : e.key === "End" ? "mcp" : t.id === "docs" ? "mcp" : "docs";
            setTab(next);
            document.getElementById(`instruction-tab-${next}`)?.focus();
          }}
          className={`flex min-w-0 items-center justify-center gap-1 overflow-hidden rounded px-1.5 py-0.5 text-[11px] leading-4 ${tab === t.id ? "bg-accent/15 font-medium text-foreground" : "text-muted hover:text-foreground"}`}
          data-testid={`instruction-tab-${t.id}`}
        >
          {t.label}
          {t.id === "mcp" && (
            <>
              <span className="text-[10px] text-muted" data-testid="instruction-tab-mcp-count">
                {mcpOn}/{mcpItems.length}
              </span>
              {mcpFailed && <span className="size-1.5 shrink-0 rounded-full bg-red-600" role="img" aria-label="연결 시험 실패 있음" data-testid="instruction-tab-mcp-fail" />}
            </>
          )}
        </button>
      ))}
    </div>
    <ul className="flex flex-col gap-1" data-testid="instruction-list" role="tabpanel" aria-labelledby={`instruction-tab-${tab}`}>
      {shown.map((it) => (
        <li key={`${it.kind}:${it.path ?? ""}`} className={`flex min-w-0 flex-wrap items-center gap-1 rounded border transition-colors hover:bg-background ${it.kind === "library" && it.label === highlight ? "border-accent bg-accent/10" : "border-border bg-surface"}`}>
          <button
            type="button"
            onClick={() => {
              if (it.kind === "mcp" && mcpState(it.label)?.status === "failed") setMcpOpen((cur) => (cur === it.label ? null : it.label));
              else if (it.kind !== "tool") onOpen(it.kind === "library" ? librarySkillPath(it.label) : it.path);
            }}
            title={`${it.label}${it.description ? ` — ${it.description}` : ""} (눌러서 뷰어로 보기)`}
            className="block min-w-0 flex-1 px-1 py-0.5 text-left text-[11px] leading-4"
            data-testid="instruction-item"
            data-kind={it.kind}
          >
            <span className="flex items-center gap-1">
              <span className="shrink-0 rounded bg-background px-1 text-[10px] text-muted">{KIND_LABEL[it.kind]}</span>
              <span className="min-w-0 truncate font-medium">{it.label}</span>
            </span>
          </button>
          {it.kind === "library" && (
            <button
              type="button"
              onClick={() => toggle(it.label)}
              aria-pressed={enabled.includes(it.label)}
              aria-label={`${it.label} 스킬 ${enabled.includes(it.label) ? "끄기" : "켜기"}`}
              title={enabled.includes(it.label) ? "이 프로젝트에서 켜짐 (눌러서 끄기)" : "이 프로젝트에서 꺼짐 (눌러서 켜기)"}
              className={`mr-1 inline-flex h-3.5 w-6 shrink-0 items-center rounded-full px-0.5 transition-colors ${enabled.includes(it.label) ? "justify-end bg-accent" : "justify-start bg-border"}`}
              data-testid="skill-toggle"
            >
              <span className="size-2.5 rounded-full bg-white" aria-hidden />
            </button>
          )}
          {it.kind === "tool" && (() => {
            const blocked = codex.unavailable && !imageGen.enabled;
            const title = blocked ? `${CODEX_NEEDED} — 대시보드의 Codex 줄에서 확인하세요` : imageGen.enabled ? "이 프로젝트에서 켜짐 (눌러서 끄기)" : "이 프로젝트에서 꺼짐 (눌러서 켜기)";
            return (
              <>
                {blocked && (
                  <span className="shrink-0 text-[10px] leading-4 text-amber-600" data-testid="image-gen-reason">
                    {CODEX_NEEDED}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => !blocked && imageGen.toggle()}
                  aria-pressed={imageGen.enabled}
                  aria-disabled={blocked}
                  aria-label={`이미지 생성 도구 ${imageGen.enabled ? "끄기" : "켜기"}`}
                  title={title}
                  className={`mr-1 inline-flex h-3.5 w-6 shrink-0 items-center rounded-full px-0.5 transition-colors ${blocked ? "cursor-not-allowed opacity-40" : ""} ${imageGen.enabled ? "justify-end bg-accent" : "justify-start bg-border"}`}
                  data-testid="image-gen-toggle"
                >
                  <span className="size-2.5 rounded-full bg-white" aria-hidden />
                </button>
              </>
            );
          })()}
          {it.kind === "mcp" && (() => {
            const st = mcpState(it.label);
            return (
              <>
                {st?.status === "testing" && <Loader2 className="size-3 shrink-0 animate-spin text-muted" aria-label={`${it.label} 시험 중`} data-testid="mcp-status" data-state="testing" />}
                {st?.status === "ok" && (
                  <span title={st.server ? `연결됨 — ${st.server}` : "연결됨"} aria-label={`${it.label} 연결됨`} className="shrink-0 text-[11px] leading-4 text-green-600" data-testid="mcp-status" data-state="ok">
                    ✓
                  </span>
                )}
                {st?.status === "failed" && (
                  <button
                    type="button"
                    onClick={() => setMcpOpen((cur) => (cur === it.label ? null : it.label))}
                    title={`연결 실패 — ${mcpTestErrorText(st.error)}`}
                    aria-label={`${it.label} 연결 실패 내용 보기`}
                    className="shrink-0 text-[11px] leading-4 text-red-600"
                    data-testid="mcp-status"
                    data-state="failed"
                  >
                    ✗
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => root && void testMcp(root, it.label)}
                  disabled={!root || st?.status === "testing"}
                  aria-label={`${it.label} 연결 시험`}
                  title="다시 시험"
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted hover:text-foreground disabled:opacity-40"
                  data-testid="mcp-retest"
                >
                  <RefreshCw className="size-3" aria-hidden />
                </button>
              </>
            );
          })()}
          {it.kind === "mcp" && (
            <button
              type="button"
              onClick={() => mcpToggle(it.label)}
              aria-pressed={mcpEnabled.includes(it.label)}
              aria-label={`${it.label} MCP ${mcpEnabled.includes(it.label) ? "끄기" : "켜기"}`}
              title={mcpEnabled.includes(it.label) ? "이 프로젝트에서 켜짐 (눌러서 끄기)" : "이 프로젝트에서 꺼짐 (눌러서 켜기)"}
              className={`mr-1 inline-flex h-3.5 w-6 shrink-0 items-center rounded-full px-0.5 transition-colors ${mcpEnabled.includes(it.label) ? "justify-end bg-accent" : "justify-start bg-border"}`}
              data-testid="mcp-toggle"
            >
              <span className="size-2.5 rounded-full bg-white" aria-hidden />
            </button>
          )}
          {it.kind === "mcp" && mcpOpen === it.label && (() => {
            const st = mcpState(it.label);
            if (st?.status !== "failed") return null;
            return (
              <div className="flex w-full flex-col gap-1 px-1 pb-1 text-[10px] leading-4" data-testid="mcp-error">
                <span className="text-red-600">
                  {st.error} — {mcpTestErrorText(st.error)}
                </span>
                {st.stderr.trim() && (
                  <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded bg-background p-1 font-mono text-[10px] leading-4" data-testid="mcp-stderr">
                    {st.stderr}
                  </pre>
                )}
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => sendToChat(mcpFixPrompt(it.label, st.error, st.stderr, it.path))}
                    aria-label={`${it.label} AI에게 맡기기`}
                    className="rounded bg-accent px-1 text-white hover:opacity-90"
                    data-testid="mcp-delegate"
                  >
                    AI에게 맡기기
                  </button>
                  <button
                    type="button"
                    onClick={() => root && void testMcp(root, it.label)}
                    aria-label={`${it.label} 다시 시험`}
                    className="rounded px-1 text-muted hover:text-foreground"
                  >
                    다시 시험
                  </button>
                </div>
              </div>
            );
          })()}
        </li>
      ))}
      {tab === "docs" ? (
        <li className="list-none">
          <SkillAdd onInstalled={(name) => { setHighlight(name); setSyncedAt(Date.now()); }} />
        </li>
      ) : (
        <li className="list-none">
          <McpAdd
            projectId={projectId}
            onSaved={(names) => {
              setSyncedAt(Date.now());
              if (root) for (const n of names) void testMcp(root, n);
            }}
          />
        </li>
      )}
    </ul>
    </div>
  );
}

/** 목록 맨 끝 "링크로 스킬 추가": 한 줄 주소 입력 → 설치. 스크립트가 든 스킬은 한 번 더 확인한다 */
function SkillAdd({ onInstalled }: { onInstalled: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [needsConfirm, setNeedsConfirm] = useState(false);
  const close = () => {
    setOpen(false);
    setUrl("");
    setError("");
    setNeedsConfirm(false);
  };
  const submit = async (allowScripts: boolean) => {
    const value = url.trim();
    if (!value || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await installSkillFromUrl(value, allowScripts);
      if (result.hasScripts && !result.installed) {
        setNeedsConfirm(true);
        return;
      }
      close();
      onInstalled(result.name);
    } catch (e) {
      setNeedsConfirm(false);
      setError(skillInstallError(e));
    } finally {
      setBusy(false);
    }
  };
  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full items-center gap-1 rounded border border-dashed border-border px-1 py-0.5 text-left text-[11px] leading-4 text-muted hover:bg-background hover:text-foreground"
        data-testid="skill-add"
      >
        <Plus className="size-3 shrink-0" aria-hidden />
        링크로 스킬 추가
      </button>
    );
  }
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex min-w-0 items-center gap-1 rounded border border-border bg-surface px-1 py-0.5">
        <input
          autoFocus
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setNeedsConfirm(false);
            setError("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit(false);
            else if (e.key === "Escape") close();
          }}
          disabled={busy}
          placeholder="스킬 링크 (https://…)"
          aria-label="스킬 링크"
          className="min-w-0 flex-1 bg-transparent text-[11px] leading-4 outline-none placeholder:text-muted"
          data-testid="skill-add-input"
        />
        <button
          type="button"
          onClick={() => void submit(false)}
          disabled={busy || !url.trim()}
          aria-label="스킬 추가"
          title="추가 (Enter)"
          className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted hover:text-foreground disabled:opacity-40"
          data-testid="skill-add-submit"
        >
          {busy ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <Plus className="size-3" aria-hidden />}
        </button>
      </div>
      {needsConfirm && (
        <p className="flex flex-wrap items-center gap-1 px-1 text-[10px] leading-4 text-muted">
          스크립트가 포함된 스킬입니다
          <button
            type="button"
            onClick={() => void submit(true)}
            disabled={busy}
            className="rounded bg-red-600 px-1 text-white hover:bg-red-700 disabled:opacity-40"
            data-testid="skill-add-confirm-scripts"
          >
            그래도 설치
          </button>
        </p>
      )}
      {error && (
        <p className="px-1 text-[10px] leading-4 text-red-600" data-testid="skill-add-error">
          {error}
        </p>
      )}
    </div>
  );
}

/** 서버의 값 칸(env·headers) 중 채워야 하는 것의 키 */
const fieldKey = (i: number, kind: "env" | "headers", k: string) => `${i}\u0000${kind}\u0000${k}`;

/** 목록 맨 끝 "MCP 추가": GitHub 링크·mcpServers JSON·claude mcp add 한 줄 → 확인 화면(빈 값 입력) → 저장 */
function McpAdd({ projectId, onSaved }: { projectId: string; onSaved: (names: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [existing, setExisting] = useState<string[]>([]);
  const [askOverwrite, setAskOverwrite] = useState(false);
  const close = () => {
    setOpen(false);
    setText("");
    setError("");
    setServers(null);
    setValues({});
    setExisting([]);
    setAskOverwrite(false);
  };
  const find = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    setError("");
    try {
      const found = value.startsWith("https://github.com/") ? await desktop.mcpFetchUrl(value) : await desktop.mcpParse(value);
      if (!found.length) throw new Error("NO_MCP_CONFIG");
      const saved = await desktop.mcpList().catch(() => [] as McpServer[]);
      const initial: Record<string, string> = {};
      found.forEach((s, i) => {
        for (const kind of ["env", "headers"] as const) {
          for (const [k, v] of Object.entries(s[kind] ?? {})) if (isPlaceholder(v)) initial[fieldKey(i, kind, k)] = "";
        }
      });
      setValues(initial);
      setExisting(found.map((s) => s.name).filter((n) => saved.some((x) => x.name === n)));
      setServers(found);
    } catch (e) {
      setError(mcpInstallError(e));
    } finally {
      setBusy(false);
    }
  };
  const save = async (overwrite: boolean) => {
    if (!servers || busy) return;
    if (existing.length && !overwrite) {
      setAskOverwrite(true);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const final = servers.map((s, i) => {
        const out: McpServer = { ...s };
        for (const kind of ["env", "headers"] as const) {
          const map = s[kind];
          if (map) out[kind] = Object.fromEntries(Object.entries(map).map(([k, v]) => [k, isPlaceholder(v) ? (values[fieldKey(i, kind, k)] ?? "") : v]));
        }
        return out;
      });
      await desktop.mcpSave(final);
      enableMcp(projectId, final.map((s) => s.name));
      await syncSkillsNow();
      close();
      onSaved(final.map((s) => s.name));
    } catch (e) {
      setError(mcpInstallError(e));
    } finally {
      setBusy(false);
    }
  };
  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full items-center gap-1 rounded border border-dashed border-border px-1 py-0.5 text-left text-[11px] leading-4 text-muted hover:bg-background hover:text-foreground"
        data-testid="mcp-add"
      >
        <Plus className="size-3 shrink-0" aria-hidden />
        MCP 추가
      </button>
    );
  }
  return (
    <div className="flex flex-col gap-0.5">
      {!servers ? (
        <div className="flex min-w-0 items-start gap-1 rounded border border-border bg-surface px-1 py-0.5">
          <textarea
            autoFocus
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setError("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") close();
            }}
            disabled={busy}
            rows={3}
            placeholder="GitHub 링크, mcpServers JSON, claude mcp add … 한 줄"
            aria-label="MCP 설정"
            className="min-w-0 flex-1 resize-none bg-transparent text-[11px] leading-4 outline-none placeholder:text-muted"
            data-testid="mcp-add-input"
          />
          <button
            type="button"
            onClick={() => void find()}
            disabled={busy || !text.trim()}
            aria-label="MCP 설정 확인"
            title="설정 확인"
            className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted hover:text-foreground disabled:opacity-40"
            data-testid="mcp-add-submit"
          >
            {busy ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <Plus className="size-3" aria-hidden />}
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-1 rounded border border-border bg-surface px-1 py-0.5" data-testid="mcp-add-confirm">
          {servers.map((s, i) => (
            <div key={`${s.name}:${i}`} className="flex min-w-0 flex-col gap-0.5 text-[10px] leading-4">
              <span className="truncate text-[11px] font-medium" title={s.name}>
                {s.name}
                {existing.includes(s.name) && <span className="ml-1 text-muted">(이미 있음)</span>}
              </span>
              <span className="break-all text-muted">{s.type === "stdio" ? s.command : s.url}</span>
              {!!s.args?.length && <span className="break-all text-muted">인자: {s.args.join(" ")}</span>}
              {(["env", "headers"] as const).flatMap((kind) =>
                Object.entries(s[kind] ?? {}).map(([k, v]) =>
                  isPlaceholder(v) ? (
                    <label key={`${kind}:${k}`} className="flex min-w-0 items-center gap-1">
                      <span className="shrink-0 text-muted">{k}</span>
                      <input
                        type="password"
                        value={values[fieldKey(i, kind, k)] ?? ""}
                        onChange={(e) => setValues((cur) => ({ ...cur, [fieldKey(i, kind, k)]: e.target.value }))}
                        placeholder={v || "값 입력"}
                        aria-label={`${s.name} ${k} 값`}
                        autoComplete="off"
                        className="min-w-0 flex-1 rounded border border-border bg-background px-1 text-[11px] leading-4 outline-none placeholder:text-muted"
                      />
                    </label>
                  ) : (
                    <span key={`${kind}:${k}`} className="truncate text-muted">
                      {k}: {"•".repeat(Math.min(v.length, 8))}
                    </span>
                  ),
                ),
              )}
            </div>
          ))}
          {askOverwrite && (
            <p className="text-[10px] leading-4 text-muted">이미 있는 이름({existing.join(", ")})입니다. 덮어쓸까요?</p>
          )}
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void save(askOverwrite)}
              disabled={busy}
              aria-label={askOverwrite ? "MCP 덮어쓰기" : "MCP 저장"}
              className="rounded bg-accent px-1 text-[10px] leading-4 text-white hover:opacity-90 disabled:opacity-40"
              data-testid="mcp-add-save"
            >
              {busy ? "저장 중…" : askOverwrite ? "덮어쓰기" : "저장"}
            </button>
            <button type="button" onClick={close} disabled={busy} aria-label="MCP 추가 취소" className="rounded px-1 text-[10px] leading-4 text-muted hover:text-foreground">
              취소
            </button>
          </div>
        </div>
      )}
      {error && (
        <p className="px-1 text-[10px] leading-4 text-red-600" data-testid="mcp-add-error">
          {error}
        </p>
      )}
    </div>
  );
}

/** 작업 흐름 맨 오른쪽 고정 칸: 지침 목록. 넘칠 때만 세로 스크롤 */
function SidePane({
  projectId,
  root,
  refreshKey,
  running,
  onOpenInstruction,
  width,
}: {
  projectId: string;
  root: string | null;
  refreshKey: number;
  running: boolean;
  onOpenInstruction?: (path: string | null) => void;
  width: number;
}) {
  return (
    <div className="thin-scroll flex min-h-0 shrink-0 flex-col overflow-y-auto px-1.5 pb-2 pt-1.5" style={{ width }} data-testid="flow-side">
      <InstructionList projectId={projectId} root={root} refreshKey={refreshKey} running={running} onOpen={(path) => onOpenInstruction?.(path)} />
    </div>
  );
}

/** 세로 끌기 손잡이: 끄는 동안은 임시 폭(onDrag)만 바꾸고 놓을 때 저장(onCommit). dir=1 왼쪽 열 기준, -1 오른쪽 열 기준 */
function ColResize({
  testId,
  title,
  value,
  min,
  max,
  dir,
  onCommit,
  onDrag,
  normalize,
}: {
  testId: string;
  title: string;
  value: number;
  min: number;
  max: number;
  dir: 1 | -1;
  onCommit: (w: number) => void;
  onDrag: (w: number | null) => void;
  normalize: (w: unknown) => number;
}) {
  const ref = useRef<{ x: number; w: number; cur: number } | null>(null);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      title={title}
      onPointerDown={(e) => {
        ref.current = { x: e.clientX, w: value, cur: value };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const d = ref.current;
        if (!d) return;
        d.cur = normalize(d.w + dir * (e.clientX - d.x));
        onDrag(d.cur);
      }}
      onPointerUp={() => {
        const d = ref.current;
        if (d && d.cur !== d.w) onCommit(d.cur);
        ref.current = null;
        onDrag(null);
      }}
      onPointerCancel={() => {
        ref.current = null;
        onDrag(null);
      }}
      className="w-1 shrink-0 cursor-col-resize border-l border-border hover:bg-accent/30"
      data-testid={testId}
    />
  );
}

export function FlowPanel({
  project,
  onModelChange,
  root = null,
  refreshKey = 0,
  onOpenInstruction,
}: {
  project: Project;
  onModelChange?: ModelChange;
  /** 프로젝트 root 문자열(로컬 경로 또는 ssh://…) — 지침 목록을 읽는다 */
  root?: string | null;
  /** 파일 감시·새로고침 신호: 바뀌면 지침 목록을 다시 읽는다 */
  refreshKey?: number;
  /** 지침 항목 클릭: 프로젝트 안 파일 경로, 앱 지침은 null */
  onOpenInstruction?: (path: string | null) => void;
}) {
  const { live, setTarget } = useTeam();
  const { flowCollapsed, toggleFlowCollapsed, flowHeight, setFlowHeight, flowTeamWidth, setFlowTeamWidth, flowSideWidth, setFlowSideWidth } = useUiState();
  const [dragH, setDragH] = useState<number | null>(null);
  const [dragTeam, setDragTeam] = useState<number | null>(null);
  const [dragSide, setDragSide] = useState<number | null>(null);
  const dragRef = useRef<{ y: number; h: number } | null>(null);
  const doingRef = useRef<HTMLLIElement | null>(null);

  const { zoom, setZoom, bind } = useZoom("flow");
  const [zoomOpen, setZoomOpen] = useState(false);
  const zoomBoxRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!zoomOpen) return;
    const onDownDoc = (e: MouseEvent) => {
      if (!zoomBoxRef.current?.contains(e.target as Node)) setZoomOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setZoomOpen(false);
    document.addEventListener("mousedown", onDownDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDownDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [zoomOpen]);

  // 팀원: 실행 중·방금 끝난 실제 팀원, 앱을 다시 켠 뒤에는 마지막 답변의 팀 요약
  const names = useMemo(() => (live.members.length ? numberRoles(live.members) : numberRoles(live.summary ?? [])), [live.members, live.summary]);
  const infos = useMemo<MemberInfo[]>(() => {
    if (live.members.length) {
      return live.members.map((m, i) => ({ id: m.id, name: names[i], title: m.title, state: m.state, model: m.model, startedAt: m.startedAt, endedAt: m.endedAt, who: m.of ?? m.id, replaces: m.replaces }));
    }
    return (live.summary ?? []).map((s, i) => ({
      id: `s${i}`,
      name: names[i],
      title: s.title,
      state: s.status === "error" ? "error" : s.status === "stopped" ? "stopped" : "done", // 저장된 답변은 끝난 실행이다 (멈춘 호출은 멈춘 채로)
      model: s.model,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      who: s.of,
    }));
  }, [live.members, live.summary, names]);
  const tasks = useMemo(
    () => buildFlowTasks(infos.map((m) => ({ id: m.id, name: m.name, title: m.title, state: taskStateOf(m.state), who: m.who, startedAt: m.startedAt, endedAt: m.endedAt, continues: m.replaces })), live.auto, live.running),
    [infos, live.auto, live.running],
  );
  const hasWork = live.running || infos.length > 0 || tasks.length > 0;
  const now = useNow(live.running);
  const doingKey = tasks.find((t) => t.state === "doing")?.key;

  // 진행 중 작업 박스가 가려지지 않게 따라간다
  useEffect(() => {
    if (doingKey !== undefined) doingRef.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [doingKey]);

  const leadStatus = !live.running ? (tasks.length > 0 ? "완료" : "대기") : "작업 중";
  const infoOf = (id: string) => infos.find((m) => m.id === id);

  const teamW = dragTeam ?? flowTeamWidth;
  const sideW = dragSide ?? flowSideWidth;
  const height = dragH ?? flowHeight;
  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = { y: e.clientY, h: flowHeight };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (d) setDragH(normalizeFlowHeight(d.h + e.clientY - d.y));
  };
  const onUp = () => {
    if (dragRef.current && dragH !== null) setFlowHeight(dragH);
    dragRef.current = null;
    setDragH(null);
  };

  const toggle = (
    <button
      type="button"
      onClick={toggleFlowCollapsed}
      title={flowCollapsed ? "작업 흐름 펴기" : "작업 흐름 접기"}
      aria-label={flowCollapsed ? "작업 흐름 펴기" : "작업 흐름 접기"}
      className="shrink-0 rounded p-0 text-muted hover:text-foreground"
      data-testid="flow-toggle"
    >
      {flowCollapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
    </button>
  );

  if (flowCollapsed) {
    const summary = !hasWork ? "대기 중" : `총괄 ${leadStatus}`;
    return (
      <div className="flex h-5 shrink-0 items-center gap-1 border-b border-border bg-surface px-4 text-[11px] leading-none" data-testid="flow-panel" data-collapsed="true">
        {toggle}
        <span className="font-medium">작업 흐름</span>
        <span className="min-w-0 truncate text-muted">· {summary}</span>
        <span className="ml-auto" />
        <OrgCompact project={project} />
      </div>
    );
  }

  return (
    <div ref={bind} className="relative flex shrink-0 flex-col border-b border-border bg-surface text-xs" style={{ height }} data-testid="flow-panel" data-finished={!live.running && tasks.length > 0 ? "true" : undefined}>
      <div className="flex h-5 shrink-0 items-center gap-1 px-4 text-[11px] leading-none">
        {toggle}
        <span className="font-medium">작업 흐름</span>
        {!hasWork && (
          <span className="truncate text-muted" data-testid="flow-empty">
            · 작업을 시키면 팀원 호출과 진행이 여기에 그려집니다
          </span>
        )}
        <span className="ml-auto" />
        <span ref={zoomBoxRef} className="relative shrink-0">
          <button
            type="button"
            onClick={() => setZoomOpen((v) => !v)}
            title="작업 흐름 확대·축소 (Ctrl+휠)"
            aria-label="작업 흐름 확대·축소"
            aria-expanded={zoomOpen}
            className="flex items-center gap-1 rounded px-1 py-0 text-muted hover:text-foreground"
            data-testid="flow-zoom-open"
          >
            <Search className="size-3"aria-hidden />
            <span className="tabular-nums">{Math.round(zoom)}%</span>
          </button>
          {zoomOpen && (
            <div className="absolute right-0 top-full z-20 mt-1 rounded-md border border-border bg-background p-2 shadow-md">
              <ZoomControl zoom={zoom} onChange={setZoom} label="작업 흐름 확대·축소" testId="flow-zoom" />
            </div>
          )}
        </span>
      </div>
      <div className="flex min-h-0 flex-1 border-t border-border">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="shrink-0 px-2 pb-1 pt-0.5">
        <LeadRow project={project} leadStatus={leadStatus} onModelChange={onModelChange} />
      </div>
      <div className="flex min-h-0 flex-1">
      <div className="thin-scroll flex min-h-0 shrink-0 flex-col overflow-y-auto px-1.5 pb-2 pt-1.5" style={{ width: teamW }} data-testid="flow-team">
        <OrgColumn project={project} onModelChange={onModelChange} />
      </div>
      <ColResize testId="flow-team-resize" title="끌어서 팀원 열 폭 조절" value={teamW} min={FLOW_TEAM_MIN} max={FLOW_TEAM_MAX} dir={1} onCommit={setFlowTeamWidth} onDrag={setDragTeam} normalize={normalizeFlowTeamWidth} />
      <div className="thin-scroll min-h-0 min-w-0 flex-1 overflow-auto px-4 pb-2.5 pt-1.5" data-testid="flow-scroll">
        <div data-zoom-content style={{ zoom: zoom / 100 }} className="w-max min-w-full">
          <FlowGraph
            tasks={tasks}
            doingKey={doingKey}
            doingRef={doingRef}
            renderMember={(id) => {
              const info = infoOf(id);
              return <MemberNode key={id} member={info} name={info?.name ?? id} now={now} onOpen={() => setTarget(info?.name ?? id)} />;
            }}
          />
        </div>
      </div>
      </div>
      </div>
      <ColResize testId="flow-side-resize" title="끌어서 지침 열 폭 조절" value={sideW} min={FLOW_SIDE_MIN} max={FLOW_SIDE_MAX} dir={-1} onCommit={setFlowSideWidth} onDrag={setDragSide} normalize={normalizeFlowSideWidth} />
      <SidePane projectId={project.id} root={root} refreshKey={refreshKey} running={live.running} onOpenInstruction={onOpenInstruction} width={sideW} />
      </div>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-valuemin={FLOW_MIN}
        aria-valuemax={FLOW_MAX}
        aria-valuenow={height}
        title="끌어서 높이 조절"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        className="absolute inset-x-0 -bottom-1 z-10 h-2 cursor-row-resize hover:bg-accent/30"
        data-testid="flow-resize"
      />
    </div>
  );
}
