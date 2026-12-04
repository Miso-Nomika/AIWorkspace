"use client";

import { AgentsCard } from "./AgentsCard";
import { SyncPanel } from "@/components/memory/SyncPanel";
import { HostManager } from "@/components/remote/HostManager";
import { PageHeader } from "@/components/ui/PageHeader";
import { useHydrated } from "@/lib/storage";
import { useProjects } from "@/lib/store";

export function Dashboard() {
  const hydrated = useHydrated();
  const { projects } = useProjects();

  return (
    <div className="mx-auto max-w-5xl p-4 md:p-8">
      <PageHeader
        title="대시보드"
        description="Claude Code·Codex 상태를 확인하고, 공통 메모리 동기화(Drive)와 원격 접속(SSH)을 관리합니다."
      />

      <div className="mb-4 grid grid-cols-1 gap-3">
        <Stat label="프로젝트" value={hydrated ? projects.length : "–"} />
      </div>

      <div className="space-y-6">
        <AgentsCard />

        <section aria-label="메모리 동기화">
          <SyncPanel />
        </section>

        <section className="rounded-xl border border-border bg-surface p-4" aria-label="원격 접속" data-testid="remote-hosts">
          <h2 className="text-sm font-semibold">원격 접속 (SSH)</h2>
          <p className="mt-1 mb-3 text-xs text-muted">
            SSH로 다른 PC(Linux·Mac)의 폴더를 프로젝트로 열어 이 PC와 같은 방식으로 작업합니다. 새 프로젝트에서 “원격(SSH)”을 고르면 여기 등록한 PC를 쓸 수 있습니다. 키 인증만 지원하며, 원격 PC에는 Claude Code가
            설치되어 있고 로그인되어 있어야 합니다. 공통 메모리는 항상 이 PC의 것을 씁니다.
          </p>
          <HostManager />
        </section>
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-xl border border-border bg-surface p-4">
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
    </div>
  );
}
