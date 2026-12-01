"use client";

// 팀원 대화 화면 조각: 팀원 스레드 본문, 총괄 답변 아래의 팀 요약·링크.

import { ChevronRight, FileText, Pencil, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { Markdown } from "./Markdown";
import { formatCost, formatRunStats, modelLabel, sessionPctTip } from "@/lib/models";
import { teamStateLabel, type TeamMember } from "@/lib/team-status";
import type { TeamMessage, TeamThread } from "@/lib/team-thread";
import type { TeamLink, TeamSummary } from "@/lib/types";

const STATUS_TEXT: Record<TeamSummary["status"], string> = { done: "완료", error: "문제", working: "작업 중", stopped: teamStateLabel("stopped") };

/** 긴 대화에서 처음 보여 주는 최근 메시지 수 (총괄 채팅·팀원 스레드 공통, 표시만 줄이고 저장 데이터는 그대로) */
export const VISIBLE_RECENT = 20;

/** 접힌 이전 메시지를 펼치는 버튼. 펼치면서 보고 있던 위치가 튀지 않도록 늘어난 높이만큼 스크롤을 보정한다 */
export function ShowOlderButton({ count, onExpand, testId }: { count: number; onExpand: () => void; testId: string }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        const scroller = e.currentTarget.closest<HTMLElement>("[data-testid=chat-scroll]");
        const before = scroller?.scrollHeight ?? 0;
        flushSync(onExpand);
        if (scroller) scroller.scrollTop += scroller.scrollHeight - before;
      }}
      className="mx-auto block rounded-md border border-border px-2.5 py-1 text-xs text-muted hover:bg-background hover:text-foreground"
      data-testid={testId}
    >
      이전 대화 {count}개 펼치기
    </button>
  );
}

/** 총괄 답변 아래: 팀 요약 한 줄씩 + 팀원 스레드로 가는 링크 (팀원의 도구 기록은 저장하지 않는다) */
export function TeamSummaryLines({ team, links, onOpen }: { team?: TeamSummary[]; links?: TeamLink[]; onOpen: (role: string, messageId?: string) => void }) {
  if (!team?.length && !links?.length) return null;
  return (
    <div className="mt-2 space-y-1 border-t border-border pt-2 text-xs text-muted" data-testid="team-summary">
      {team?.map((t) => (
        <p key={t.role} className="flex flex-wrap items-center gap-x-1.5" title={t.model}>
          {t.access === "reviewer" ? <Search className="size-3" aria-label="읽기 전용" /> : <Pencil className="size-3" aria-label="수정 가능" />}
          <span className="font-medium text-foreground">{t.role}</span>
          <span>{[t.title, STATUS_TEXT[t.status], t.model ? modelLabel(t.model) : "", `도구 ${t.toolCount}회`].filter(Boolean).join(" · ")}</span>
        </p>
      ))}
      {links?.map((l) => (
        <button key={l.messageId} type="button" onClick={() => onOpen(l.role, l.messageId)} className="flex items-center gap-0.5 text-left text-accent hover:underline" data-testid="team-link">
          {l.text}
          <ChevronRight className="size-3" aria-hidden />
        </button>
      ))}
    </div>
  );
}

function FileChips({ files, onOpen }: { files: string[]; onOpen?: (path: string) => void }) {
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {files.map((f) => (
        <button
          key={f}
          type="button"
          onClick={() => onOpen?.(f)}
          title={`${f} 열기`}
          className="inline-flex max-w-full items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[11px] hover:bg-background"
          data-testid="team-file"
        >
          <FileText className="size-3 shrink-0" aria-hidden />
          <span className="truncate">{f}</span>
        </button>
      ))}
    </div>
  );
}

function MemberBubble({ m, userText, onOpenFile, onHandOver }: { m: TeamMessage; userText?: string; onOpenFile?: (path: string) => void; onHandOver: (text: string) => void }) {
  return (
    <div className="flex justify-start" id={`team-msg-${m.id}`}>
      <div className={`max-w-[92%] rounded-2xl px-3.5 py-2 text-sm ${m.status === "error" ? "border border-red-500/50 bg-red-500/10" : "bg-background"}`} data-testid="team-member-message">
        {m.via === "respawn" && (
          <p className="mb-1 text-[11px] text-muted" data-testid="team-respawn-note">
            이전 대화를 이어갈 수 없어 같은 역할로 새로 불렀습니다(최근 대화를 함께 넘김)
          </p>
        )}
        <Markdown text={m.content} />
        {m.files && <FileChips files={m.files} onOpen={onOpenFile} />}
        {m.status === "error" && userText && (
          <button type="button" onClick={() => onHandOver(userText)} className="mt-1.5 rounded border border-border px-2 py-0.5 text-xs hover:bg-surface" data-testid="team-handover">
            총괄에게 맡기기
          </button>
        )}
        {(m.model || m.durationMs !== undefined || m.costUsd !== undefined || m.sessionPct !== undefined) && (
          <p
            className="mt-1.5 text-[11px] text-muted"
            title={[m.model, m.costUsd !== undefined ? `약 ${formatCost(m.costUsd)} (API 요금 기준 추정, 구독이면 실제 청구액이 아닙니다)` : "", m.sessionPct !== undefined ? sessionPctTip(m.costUsd) : ""].filter(Boolean).join(" · ")}
          >
            {[m.model ? modelLabel(m.model) : "", formatRunStats({ durationMs: m.durationMs, costUsd: m.costUsd, sessionPct: m.sessionPct })].filter(Boolean).join(" · ")}
          </p>
        )}
      </div>
    </div>
  );
}

/** 팀원 스레드 본문. 총괄이 맡긴 임무는 접어 두고, 사용자가 이 팀원에게 보낸 말은 오른쪽에 보인다 */
export function TeamThreadView({
  role,
  thread,
  live,
  focusMessage,
  onOpenFile,
  onHandOver,
}: {
  role: string;
  thread: TeamThread | undefined;
  live?: TeamMember;
  focusMessage: string | null;
  onOpenFile?: (path: string) => void;
  onHandOver: (text: string) => void;
}) {
  useEffect(() => {
    if (!focusMessage) return;
    document.getElementById(`team-msg-${focusMessage}`)?.scrollIntoView({ block: "center" });
  }, [focusMessage, thread?.messages.length]);

  const messages = thread?.messages ?? [];
  // 20개를 넘으면 최근 것만 보이고 위에서 펼친다. 숨겨진 메시지로 이동해야 하면 자동으로 펼친다(역할을 바꾸면 다시 접힘)
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const hiddenCount = Math.max(0, messages.length - VISIBLE_RECENT);
  const focusIndex = focusMessage ? messages.findIndex((m) => m.id === focusMessage) : -1;
  if (openedFor !== role && focusIndex >= 0 && focusIndex < hiddenCount) setOpenedFor(role);
  const start = openedFor === role ? 0 : hiddenCount;
  const shown = start > 0 ? messages.slice(start) : messages;
  return (
    <>
      <p className="text-center text-[11px] text-muted" data-testid="team-share-note">
        총괄에게도 공유됩니다
      </p>
      {messages.length === 0 && !live && <p className="pt-6 text-center text-sm text-muted">{role}에게 말해 보세요. 아직 나눈 대화가 없습니다.</p>}
      {start > 0 && <ShowOlderButton count={start} onExpand={() => setOpenedFor(role)} testId="team-show-older" />}
      {shown.map((m, j) => {
        const i = start + j;
        return m.from === "user" ? (
          <div key={m.id} className="flex justify-end" id={`team-msg-${m.id}`}>
            <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl bg-accent px-3.5 py-2 text-sm text-white dark:text-zinc-950">{m.content}</div>
          </div>
        ) : m.from === "lead" ? (
          <details key={m.id} id={`team-msg-${m.id}`} className="rounded-md border border-border px-2 py-1 text-xs text-muted">
            <summary className="cursor-pointer">총괄이 맡긴 임무</summary>
            <p className="mt-1 whitespace-pre-wrap">{m.content}</p>
          </details>
        ) : (
          <MemberBubble key={m.id} m={m} userText={messages[i - 1]?.from === "user" ? messages[i - 1].content : undefined} onOpenFile={onOpenFile} onHandOver={onHandOver} />
        );
      })}
      {live && (live.state === "working" || live.state === "waiting" || live.state === "waking") && (
        <p className="text-xs text-muted" data-testid="team-live-line">
          {teamStateLabel(live.state)}
          {live.activity ? ` · ${live.activity}` : ""}
        </p>
      )}
    </>
  );
}
