/**
 * PlanUsage: the screen for get_my_plan (step 20).
 *
 * It shows the company's plan, this month's units used and left, and the
 * plans on offer, built from the shared library.
 *
 * What it deliberately does NOT have: a checkout, a card form, or even a link
 * to Stripe (book lesson 20.15: no screen holds a checkout). The upgrade
 * button only sends a message in the chat ("Upgrade us to Pro"), so the model
 * calls upgrade_plan in the open, the server checks the caller is an owner or
 * admin, and payment happens on Stripe's own page.
 */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { useToolResult } from "../shared/useToolResult";
import { type Column, DataTable, KpiCards, Panel, money } from "../shared/components";
import "../shared/styles.css";

interface PlanRow { id: string; name: string; priceUsd: number; monthlyUnits: number; current: boolean }

interface PlanUsage {
  plan: string;
  planName: string;
  status: string;
  period: string;
  used: number;
  limit: number;
  remaining: number;
  resetsAt: string;
  canUpgrade: boolean;
  plans: PlanRow[];
}

const PLAN_COLUMNS: Column<PlanRow>[] = [
  { header: "Plan", cell: (p) => (p.current ? `${p.name} (yours)` : p.name) },
  { header: "Units a month", cell: (p) => money.format(p.monthlyUnits), numeric: true },
  { header: "Price", cell: (p) => (p.priceUsd === 0 ? "Free" : `$${p.priceUsd} / month`), numeric: true },
];

function PlanUsageView() {
  const { app, data, error } = useToolResult<PlanUsage>("Stockroom plan and usage");
  const [note, setNote] = useState<string | null>(null);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading your plan…</p>;

  const share = data.limit === 0 ? 0 : Math.min(100, Math.round((data.used / data.limit) * 100));
  const next = data.plans.find((p) => p.monthlyUnits > data.limit);

  async function askToUpgrade() {
    if (!app || !next) return;
    setNote(null);
    try {
      const result = await app.sendMessage({ role: "user", content: [{ type: "text", text: `Upgrade our Stockroom plan to ${next.name}.` }] });
      if (result.isError) setNote(`Ask in the chat: "Upgrade our plan to ${next.name}".`);
    } catch {
      setNote(`Ask in the chat: "Upgrade our plan to ${next.name}".`);
    }
  }

  return (
    <main className="dashboard">
      <header>
        <h1>
          {data.planName} plan <span className="pill">{data.status}</span>
        </h1>
        <p className="muted">
          {data.period}: the count restarts on {data.resetsAt.slice(0, 10)}
        </p>
      </header>
      <Panel title="This month's usage">
        <KpiCards
          items={[
            { label: "Units used", value: money.format(data.used), change: null },
            { label: "Units left", value: money.format(data.remaining), change: null },
            { label: "Monthly allowance", value: money.format(data.limit), change: null },
          ]}
        />
        <div className="progress" role="progressbar" aria-valuenow={share} aria-valuemin={0} aria-valuemax={100} aria-label="Share of this month's units used">
          <span style={{ width: `${share}%` }} />
        </div>
        {data.remaining === 0 && <p className="error" role="status">This month's units are used up. Tools will refuse until an upgrade or the restart date.</p>}
      </Panel>
      <Panel title="Plans" note="Payment happens on Stripe's own page, never in the chat.">
        <DataTable columns={PLAN_COLUMNS} rows={data.plans} rowKey={(p) => p.id} />
      </Panel>
      {note && <p className="muted" role="status">{note}</p>}
      {next && (
        <p className="actions">
          {data.canUpgrade ? (
            <button onClick={askToUpgrade}>Upgrade to {next.name}</button>
          ) : (
            <span className="muted">Only a company owner or admin can change the plan.</span>
          )}
        </p>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanUsageView />
  </StrictMode>,
);
