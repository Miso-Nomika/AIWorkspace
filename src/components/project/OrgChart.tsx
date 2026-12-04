"use client";

// 작업 흐름 안의 조직도 세로 열: 총괄 + 팀원(+ 팀 명단의 쉬는 역할)을 칩으로 세로로 쌓는다.
// 지금 대화 상대인 칩을 강조하고, 칩을 누르면 그 상대로 전환한다. 모델 글자의 ▾로 모델을 바꾼다.

import { ChevronDown, UserRound, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LEAD_MODEL_CHOICES, MEMBER_MODEL_CHOICES, aliasLabel, modelLabel, pickLeadModel, pickMemberModel } from "@/lib/models";
import { useModelSeen, useTeamChat, useTeamRoster } from "@/lib/store";
import { teamStateLabel, uniqueTeammates, type TeamState } from "@/lib/team-status";
import { removeRoleThreads, unreadCount } from "@/lib/team-thread";
import type { Project } from "@/lib/types";
import { useTeam } from "./TeamContext";

const BULLET: Record<TeamState, string> = {
  idle: "bg-zinc-400",
  waking: "bg-sky-500 animate-pulse",
  working: "bg-green-500 animate-pulse",
  waiting: "bg-orange-500 animate-pulse",
  done: "bg-zinc-400",
  error: "bg-red-500",
  stopped: "rounded-sm! bg-zinc-400 dark:bg-zinc-500",
};

interface ModelPick {
  testId: string;
  value: string;
  choices: { id: string; hint: string }[];
  onChange: (id: string) => void;
}

/** 칩 둘째 줄의 모델 글자 버튼: 누르면 칩 아래에 선택 목록이 뜬다 (바깥 클릭·Esc로 닫힘). 열이 넘침을 숨기므로 fixed 위치로 띄운다 */
function ModelPicker({ testId, text, value, choices, onChange }: { testId: string; text: string; value: string; choices: ModelPick["choices"]; onChange: (id: string) => void }) {
  const seen = useModelSeen();
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  // 목록이 창 밖으로 나가면 보정: 오른쪽이 넘치면 버튼 오른쪽 끝에 맞추고, 아래가 넘치면 버튼 위로 띄운다
  useLayoutEffect(() => {
    const list = listRef.current;
    const btn = btnRef.current;
    if (!pos || !list || !btn) return;
    const l = list.getBoundingClientRect();
    const b = btn.getBoundingClientRect();
    if (l.right > window.innerWidth - 4) list.style.left = `${Math.max(4, b.right - l.width)}px`;
    if (l.bottom > window.innerHeight - 4) list.style.top = `${Math.max(4, b.top - 4 - l.height)}px`;
  }, [pos]);
  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t?.closest("[data-model-picker]")) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [pos]);
  const idOf = (id: string) => (seen[id] ? `${seen[id]} — ` : "");
  return (
    <span className="relative" data-model-picker data-no-close>
      <button
        ref={btnRef}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          if (pos) return setPos(null);
          const r = btnRef.current?.getBoundingClientRect();
          if (r) setPos({ left: r.left, top: r.bottom + 4 });
        }}
        aria-haspopup="listbox"
        aria-expanded={!!pos}
        title="모델 바꾸기"
        className="flex h-3.5 max-w-full items-center gap-0.5 text-[10px] leading-3.5 text-muted hover:text-foreground"
        data-testid={testId}
      >
        <span className="truncate">{text}</span>
        <ChevronDown className="size-2.5 shrink-0" aria-hidden />
      </button>
      {pos &&
        createPortal(
        <ul ref={listRef} role="listbox" data-model-picker className="fixed z-50 min-w-36 rounded-md border border-border bg-background p-1 text-xs shadow-md" style={{ left: pos.left, top: pos.top }}>
          {choices.map((c) => (
            <li key={c.id} role="option" aria-selected={c.id === value}>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setPos(null);
                  if (c.id !== value) onChange(c.id);
                }}
                title={`${idOf(c.id)}${c.hint}`}
                className={`block w-full rounded px-2 py-1 text-left hover:bg-surface ${c.id === value ? "font-medium text-accent" : ""}`}
                data-testid="org-model-option"
              >
                {aliasLabel(c.id, seen)}
              </button>
            </li>
          ))}
        </ul>,
        document.body,
      )}
    </span>
  );
}

function Chip({
  name,
  state,
  statusText,
  model,
  detail,
  modelId,
  onRemove,
  onSelect,
  active,
  unread,
  testId,
  modelPick,
}: {
  name: string;
  state: TeamState;
  /** 이름 옆 상태 글자 (총괄) */
  statusText?: string;
  /** 칩에 보이는 모델명 */
  model?: string;
  /** 마우스 오버에만 쓰는 활동 또는 지침 */
  detail?: string;
  modelId?: string;
  onRemove?: () => void;
  /** 칩을 눌러 이 상대와 대화 */
  onSelect?: () => void;
  active?: boolean;
  /** 열어 보지 않은 새 답변 수 */
  unread?: number;
  testId: string;
  /** 있으면 모델 글자를 눌러 고르는 목록을 연다 */
  modelPick?: ModelPick;
}) {
  const waiting = state === "waiting";
  return (
    <div
      className={`relative flex h-6 w-full shrink-0 items-center gap-1 rounded-md border px-1.5 text-xs ${active ? "border-accent bg-accent/10 ring-1 ring-accent" : waiting ? "border-orange-500 bg-surface" : "border-border bg-surface"}`}
      title={[teamStateLabel(state), detail, modelId].filter(Boolean).join(" · ")}
      data-testid={testId}
      data-state={state}
      data-active={active ? "true" : undefined}
    >
      <button type="button" onClick={onSelect} className="flex min-w-0 flex-1 items-center gap-1 text-left" aria-label={`${name}와 대화`} aria-pressed={!!active} data-testid={`${testId}-select`}>
        <span className={`inline-block size-2 shrink-0 rounded-full ${BULLET[state]}`} aria-hidden />
        <span className={`min-w-0 truncate text-xs font-medium ${active ? "text-accent" : ""}`}>{name}</span>
        {statusText && <span className="shrink-0 text-[10px] text-muted">{statusText}</span>}
      </button>
      {modelPick ? (
        <span className="shrink-0">
          <ModelPicker testId={modelPick.testId} text={model ?? ""} value={modelPick.value} choices={modelPick.choices} onChange={modelPick.onChange} />
        </span>
      ) : (
        model && <span className="shrink-0 text-[10px] leading-3.5 text-muted">{model}</span>
      )}
      {!!unread && (
        <span className="shrink-0 rounded-full bg-accent px-1 text-[10px] leading-4 font-medium text-white dark:text-zinc-950" title="새 답변" data-testid={`${testId}-unread`}>
          {unread}
        </span>
      )}
      {onRemove && (
        <button onClick={onRemove} title="이 역할 지우기" aria-label="이 역할 지우기" className="shrink-0 rounded p-0 text-muted hover:text-red-600" data-testid={`${testId}-remove`}>
          <X className="size-3" />
        </button>
      )}
    </div>
  );
}

/** 작업 흐름을 접었을 때 보이는 이름만 있는 작은 가로 칩들 (대화 상대 강조, 클릭=전환, 안 읽은 배지) */
export function OrgCompact({ project }: { project: Project }) {
  const { live, target, setTarget, leadUnread } = useTeam();
  const { data: chat } = useTeamChat(project.id);
  const { roster } = useTeamRoster(project.id);
  const teammates = uniqueTeammates(live.members); // 다시 부른 호출은 한 팀원으로
  // 이미 칩으로 보이는 팀원: 번호 붙은 이름("역할 2")까지 넣어야 명단의 같은 이름이 쉬는 칩으로 한 번 더 나오지 않는다
  const used = new Set([...live.members.map((m) => m.role), ...teammates.map((t) => t.name)]);
  const entries: { name: string | null; label: string; state: TeamState; unread: number }[] = [
    { name: null, label: "총괄", state: live.leadWaiting ? "waiting" : live.running ? "working" : "idle", unread: leadUnread },
    ...teammates.map(({ member: m, name }) => ({ name, label: name, state: m.state, unread: unreadCount(chat.threads[name]) })),
    ...roster.filter((r) => !used.has(r.name)).map((r) => ({ name: r.name, label: r.name, state: "idle" as TeamState, unread: unreadCount(chat.threads[r.name]) })),
  ];
  return (
    <div className="flex min-w-0 items-center gap-1 overflow-x-auto pr-1" data-testid="org-compact">
      {entries.map((e) => {
        const active = target === e.name;
        return (
          <button
            key={e.name ?? "__lead"}
            type="button"
            onClick={() => setTarget(e.name)}
            aria-pressed={active}
            aria-label={`${e.label}와 대화`}
            title={`${e.label} · ${teamStateLabel(e.state)}`}
            className={`relative inline-flex h-3 shrink-0 items-center gap-1 rounded border px-1 text-[10px] leading-none ${active ? "border-accent bg-accent/10 font-medium text-accent" : "border-border text-muted hover:text-foreground"}`}
            data-testid="org-compact-chip"
            data-active={active ? "true" : undefined}
          >
            <span className={`inline-block size-1.5 shrink-0 rounded-full ${BULLET[e.state]}`} aria-hidden />
            {e.label}
            {!active && e.unread > 0 && <span className="rounded-full bg-accent px-1 text-[10px] leading-none text-white dark:text-zinc-950">{e.unread}</span>}
          </button>
        );
      })}
    </div>
  );
}

/**
 * 작업 흐름 우측 상단의 총괄 한 줄: 이름 = 총괄과 대화(현재 상대면 강조), ▾ = 총괄 모델 선택, 상태 글자.
 * leadStatus: 대기/계획 세우는 중/작업 중/확인 대기/완료
 */
export function LeadRow({ project, leadStatus, onModelChange }: { project: Project; leadStatus: string; onModelChange?: (model: Pick<Project, "leadModel">) => void }) {
  const { live, target, setTarget, leadUnread } = useTeam();
  const seen = useModelSeen();
  const leadAlias = pickLeadModel(project.leadModel);
  const leadState: TeamState = live.leadWaiting ? "waiting" : live.running ? "working" : "idle";
  const leadModelText = live.leadModel ? modelLabel(live.leadModel) : aliasLabel(leadAlias, seen);
  const active = target === null;
  return (
    <div
      onClick={() => setTarget(null)}
      className={`relative flex h-7 w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs ${active ? "border-accent bg-accent/10 ring-1 ring-accent" : leadState === "waiting" ? "border-orange-500 bg-surface hover:bg-accent/5" : "border-border bg-surface hover:bg-accent/5"}`}
      title={[teamStateLabel(leadState), live.leadModel ?? seen[leadAlias]].filter(Boolean).join(" · ")}
      data-testid="flow-lead-row"
      data-state={leadStatus}
      data-active={active ? "true" : undefined}
    >
      <button type="button" onClick={() => setTarget(null)} className="flex min-w-0 items-center gap-1.5 text-left" aria-label="총괄과 대화" aria-pressed={active} data-testid="org-lead-select">
        <UserRound className="size-3.5 shrink-0 text-muted" aria-hidden />
        <span className={`inline-block size-2 shrink-0 rounded-full ${BULLET[leadState]}`} aria-hidden />
        <span className={`font-medium ${active ? "text-accent" : ""}`}>총괄</span>
      </button>
      {onModelChange ? (
        <span className="flex min-w-0 cursor-default items-center" onClick={(e) => e.stopPropagation()}>
          <ModelPicker testId="org-model-lead" text={leadModelText} value={leadAlias} choices={LEAD_MODEL_CHOICES} onChange={(id) => onModelChange({ leadModel: pickLeadModel(id) })} />
        </span>
      ) : (
        <span className="text-[10px] text-muted">{leadModelText}</span>
      )}
      <span className="ml-auto shrink-0 text-[10px] text-muted" data-testid="flow-lead">
        {leadStatus}
      </span>
      {!!leadUnread && !active && (
        <span className="absolute -right-1.5 -top-1.5 rounded-full bg-accent px-1.5 text-[10px] leading-4 font-medium text-white dark:text-zinc-950" title="새 답변" data-testid="org-lead-unread">
          {leadUnread}
        </span>
      )}
    </div>
  );
}

/** 팀원 칩 세로 열(팀원 탭). onModelChange가 있으면(로컬 프로젝트) 명단 팀원 칩의 모델을 칩에서 고를 수 있다. 총괄은 LeadRow */
export function OrgColumn({ project, onModelChange }: { project: Project; onModelChange?: (model: Pick<Project, "leadModel">) => void }) {
  const { live, target, setTarget }= useTeam();
  const { data: chat, update: updateChat } = useTeamChat(project.id);
  const { roster, deleteRole, setModel } = useTeamRoster(project.id);
  const seen = useModelSeen();

  const teammates = uniqueTeammates(live.members); // 다시 부른 호출은 한 팀원으로
  // 이미 칩으로 보이는 팀원: 번호 붙은 이름("역할 2")까지 넣어야 명단의 같은 이름이 쉬는 칩으로 한 번 더 나오지 않는다
  const used = new Set([...live.members.map((m) => m.role), ...teammates.map((t) => t.name)]);
  const idleRoles = roster.filter((r) => !used.has(r.name));
  /** 팀 명단에 있는 역할(번호 "역할 2"는 "역할"로 본다) */
  const rosterRole = (role: string) => roster.find((r) => r.name === role || r.name === role.replace(/ \d+$/, ""));
  const memberPick = (role: string): ModelPick | undefined => {
    const found = rosterRole(role);
    if (!onModelChange || !found) return undefined;
    return {
      testId: `org-model-${role}`,
      value: pickMemberModel(found.model),
      choices: MEMBER_MODEL_CHOICES,
      onChange: (id) => setModel(found.name, pickMemberModel(id)),
    };
  };
  /** 칩에 보일 모델 글자: 실제로 쓴 모델이 있으면 그것, 없으면 명단 설정값 */
  const memberText = (role: string, actual?: string) => {
    const found = rosterRole(role);
    return actual ? modelLabel(actual) : found ? aliasLabel(pickMemberModel(found.model), seen) : undefined;
  };

  return (
    <div className="flex flex-col gap-1" data-testid="org-column">
      {teammates.map(({ member: m, name }) => (
        <Chip
          key={`m-${name}`}
          testId="org-member"
          name={name}
          state={m.state}
          model={memberText(name, m.model)}
          modelPick={memberPick(name)}
          detail={m.activity ?? m.title}
          modelId={m.model}
          onSelect={() => setTarget(name)}
          active={target === name}
          unread={target === name ? 0 : unreadCount(chat.threads[name])}
        />
      ))}
      {idleRoles.map((r) => (
        <Chip
          key={`r-${r.name}`}
          testId="org-idle"
          name={r.name}
          state="idle"
          model={memberText(r.name, chat.threads[r.name]?.lastModel)}
          modelPick={memberPick(r.name)}
          detail={r.guide}
          modelId={chat.threads[r.name]?.lastModel}
          onRemove={() => {
            deleteRole(r.name);
            updateChat((d) => removeRoleThreads(d, r.name));
            if (target === r.name) setTarget(null);
          }}
          onSelect={() => setTarget(r.name)}
          active={target === r.name}
          unread={target === r.name ? 0 : unreadCount(chat.threads[r.name])}
        />
      ))}
    </div>
  );
}
