"use client";

// 프로젝트별 메모: 나와 AI가 함께 고치는 일반 텍스트 한 장 (앱 데이터 폴더의 파일).
// 채팅 머리줄의 "메모" 버튼(MemoButton)이 뷰어를 메모 보기(MemoView)로 바꾼다 — 글자를 끌어 선택해 복사할 수 있다.

import { NotebookPen } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { desktop, isDesktop } from "@/lib/desktop";
import { useTeamLive } from "./TeamContext";

const SAVE_DELAY_MS = 500;

/** 머리줄 버튼: 누르면 뷰어에 메모를 보이고, 메모가 보이는 중에 다시 누르면 원래 파일로 돌아간다 */
export function MemoButton({ active, onToggle }: { active: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={active}
      aria-label="메모"
      title="메모 (나와 AI가 함께 고치는 메모)"
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-1.5 py-1.5 text-xs hover:bg-background @[320px]:px-2 ${active ? "border-accent text-accent" : "border-border"}`}
      data-testid="memo-toggle"
    >
      <NotebookPen className="size-3.5" aria-hidden />
      <span className="hidden @[320px]:inline">메모</span>
    </button>
  );
}

/**
 * 뷰어 자리에 보이는 메모: 파일 뷰어와 같은 높이의 머리줄(제목 "메모" + 패널 버튼) 아래에 글상자 하나.
 * 열 때와 총괄 실행이 끝났을 때·창에 돌아왔을 때 파일을 다시 읽고(고치던 글이 있으면 건너뜀), 타이핑이 멈추면 저장한다.
 */
export function MemoView({ projectId, action }: { projectId: string; action?: React.ReactNode }) {
  const [text, setText] = useState("");
  const [loaded, setLoaded] = useState(false);
  const textRef = useRef("");
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idRef = useRef(projectId);

  const save = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (!dirty.current || !isDesktop()) return;
    dirty.current = false;
    desktop.memoWrite(idRef.current, textRef.current).catch((error) => {
      dirty.current = true;
      console.error("[memo] 메모를 저장하지 못했습니다", error);
    });
  }, []);

  const reload = useCallback(() => {
    if (!isDesktop() || dirty.current) return;
    desktop
      .memoRead(idRef.current)
      .then((content) => {
        if (dirty.current) return;
        textRef.current = content;
        setText(content);
        setLoaded(true);
      })
      .catch((error) => console.error("[memo] 메모를 읽지 못했습니다", error));
  }, []);

  // 열 때 읽고, 창에 돌아오면 다시 읽는다. 닫을 때(다른 보기로 바꿀 때) 남은 글을 저장한다
  useEffect(() => {
    idRef.current = projectId;
    reload();
    window.addEventListener("focus", reload);
    return () => {
      window.removeEventListener("focus", reload);
      save();
    };
  }, [projectId, reload, save]);

  // 총괄 실행이 끝나면 다시 읽는다 (AI가 고친 내용 반영)
  const { running } = useTeamLive();
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) reload();
    wasRunning.current = running;
  }, [running, reload]);

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="memo-view">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium">메모</span>
        {action}
      </div>
      <textarea
        value={text}
        disabled={!loaded}
        onChange={(e) => {
          const next = e.target.value;
          textRef.current = next;
          dirty.current = true;
          setText(next);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(save, SAVE_DELAY_MS);
        }}
        onBlur={save}
        spellCheck={false}
        aria-label="메모"
        className="thin-scroll min-h-0 flex-1 resize-none bg-transparent p-4 font-mono text-[13px] leading-6 text-foreground outline-none"
        data-testid="memo-editor"
      />
    </div>
  );
}
