"use client";

import { Bot, CheckCircle2, Circle, RefreshCw } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { useAgentStatuses } from "@/lib/agent-status";
import { useCodexStatus } from "@/lib/codex-status";
import { AGENTS } from "@/lib/agents";

/** 이 PC의 에이전트 CLI 상태: Claude Code(설치)와 Codex(설치·로그인 — 이미지 생성·ChatGPT 채팅에 필요) */
export function AgentsCard({ className }: { className?: string }) {
  const agents = useAgentStatuses();
  const codex = useCodexStatus();
  const cs = codex.status;
  const codexState = !cs || codex.loading ? "checking" : codex.ready ? "ready" : cs.installed ? "login" : "missing";
  const refresh = () => {
    agents.refresh();
    codex.recheck();
  };

  return (
    <Card
      title="에이전트"
      icon={<Bot className="size-4 text-accent" aria-hidden />}
      className={className}
      action={
        <button
          onClick={refresh}
          disabled={agents.loading || codex.loading}
          aria-label="에이전트 다시 확인"
          title="다시 확인"
          className="rounded p-1 text-muted hover:text-foreground disabled:opacity-40"
        >
          <RefreshCw className={`size-3.5 ${agents.loading || codex.loading ? "animate-spin" : ""}`} />
        </button>
      }
    >
      <ul className="flex flex-col gap-2">
        {AGENTS.map((a) => {
          const s = agents.find(a.id);
          const state = !s ? "checking" : s.installed ? "ready" : "missing";
          return (
            <li key={a.id} className="flex items-center gap-3 rounded-lg border border-border p-3" data-agent={a.id}>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{a.name}</div>
                <div className="truncate text-xs text-muted" title={s?.path ?? undefined}>
                  {s?.installed ? (s.version ?? "버전 확인 불가") : a.vendor}
                </div>
              </div>
              <span
                className={`inline-flex shrink-0 items-center gap-1 text-xs ${
                  state === "ready" ? "text-green-700 dark:text-green-400" : "text-muted"
                }`}
              >
                {state === "ready" ? <CheckCircle2 className="size-3.5" aria-hidden /> : <Circle className="size-3.5" aria-hidden />}
                {state === "ready" ? "연결됨" : state === "missing" ? "미설치" : "확인 중"}
              </span>
            </li>
          );
        })}
        <li className="flex items-center gap-3 rounded-lg border border-border p-3" data-agent="codex">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">Codex</div>
            <div className="truncate text-xs text-muted">
              {cs?.installed ? (cs.version ?? "버전 확인 불가") : "OpenAI"}
              {codexState === "login" && " · codex login 필요"}
              {codexState === "missing" && " · npm install -g @openai/codex"}
            </div>
          </div>
          <span
            className={`inline-flex shrink-0 items-center gap-1 text-xs ${codexState === "ready" ? "text-green-700 dark:text-green-400" : "text-muted"}`}
            data-testid="dashboard-codex-state"
          >
            {codexState === "ready" ? <CheckCircle2 className="size-3.5" aria-hidden /> : <Circle className="size-3.5" aria-hidden />}
            {codexState === "ready" ? "연결됨" : codexState === "login" ? "로그인 필요" : codexState === "missing" ? "미설치" : "확인 중"}
          </span>
        </li>
      </ul>
    </Card>
  );
}
