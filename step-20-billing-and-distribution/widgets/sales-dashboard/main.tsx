/**
 * SalesDashboard: the screen for show_sales_dashboard (step 19).
 *
 * The model chose WHICH panels and in what order; the server filled them for
 * the caller's company. This widget only draws what arrived, panel by panel,
 * with the shared library (../shared/components.tsx). A panel kind it does not
 * know is skipped, so an older widget never breaks on a newer server.
 *
 * Two buttons call tools back through the host (app.callServerTool), as the
 * signed-in user and with that user's token (book lesson 20.4): "Open all
 * orders" asks for list_orders, and "Refresh" asks for the same dashboard
 * again. Neither sends a company id; the widget has none to send.
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { textOf, useToolResult } from "../shared/useToolResult";
import { BarChart, type Column, DataTable, KpiCards, Panel, StatusPanel, money, money2 } from "../shared/components";
import "../shared/styles.css";

interface Order { order_ref: string; order_date: string; customer: string; city: string; lines: number; total: string }

type PanelData =
  | { kind: "kpis"; items: { label: string; value: number; change: number | null }[]; comparedWith: string }
  | { kind: "trend"; months: { month: string; revenue: number; orders: number }[]; forecast: { month: string; revenue: number }[] }
  | { kind: "top_products" | "top_customers"; rows: { name: string; orders: number; revenue: number }[] }
  | { kind: "recent_orders"; orders: Order[] }
  | { kind: "draft"; draft: { customer: string | null; lines: { product: string; quantity: number }[]; updatedAt: string } | null }
  | { kind: "imports"; latest: { importId: string; status: string; totalRows: number; rowsSaved: number; rowsFailed: number } | null }
  | { kind: "reports"; latest: { reportId: string; from: string; to: string; status: string; currentStep: string; ordersRead: number; orderCount: number | null } | null };

interface Dashboard {
  title: string;
  period: { label: string; from: string; to: string };
  coverage: { first: string | null; last: string | null };
  panels: PanelData[];
}

const ORDER_COLUMNS: Column<Order>[] = [
  { header: "Order", cell: (o) => o.order_ref, mono: true },
  { header: "Date", cell: (o) => o.order_date },
  { header: "Customer", cell: (o) => o.customer },
  { header: "Total", cell: (o) => money2.format(Number(o.total)), numeric: true },
];

function PanelView({ p }: { p: PanelData }) {
  switch (p.kind) {
    case "kpis":
      return (
        <Panel title="Key numbers" note={`Change against ${p.comparedWith}`}>
          <KpiCards
            items={p.items.map((k) => ({
              label: k.label,
              value: k.label === "Revenue" || k.label === "Average order" ? money.format(k.value) : String(k.value),
              change: k.change,
            }))}
          />
        </Panel>
      );
    case "trend":
      return (
        <Panel
          title="Revenue by month"
          note={p.forecast.length ? "Hatched bars are a straight-line estimate, not a promise." : "Too few full months for a forecast."}
        >
          <BarChart
            label="Revenue by month, with forecast"
            bars={[
              ...p.months.map((m) => ({ label: m.month, value: m.revenue, detail: `${m.orders} orders` })),
              ...p.forecast.map((f) => ({ label: f.month, value: f.revenue, estimate: true })),
            ]}
          />
        </Panel>
      );
    case "top_products":
    case "top_customers":
      return (
        <Panel title={p.kind === "top_products" ? "Top products" : "Top customers"}>
          {p.rows.length ? (
            <BarChart label={p.kind} bars={p.rows.map((r) => ({ label: r.name, value: r.revenue, detail: `${r.orders} orders` }))} />
          ) : (
            <p className="muted">No sales in this period.</p>
          )}
        </Panel>
      );
    case "recent_orders":
      return (
        <Panel title="Recent orders">
          {p.orders.length ? (
            <DataTable columns={ORDER_COLUMNS} rows={p.orders} rowKey={(o) => o.order_ref} />
          ) : (
            <p className="muted">No orders in this period.</p>
          )}
        </Panel>
      );
    case "draft":
      return (
        <Panel title="Your draft order">
          {p.draft ? (
            <>
              <p>Customer: {p.draft.customer ?? <span className="muted">not chosen yet</span>}</p>
              <DataTable
                columns={[
                  { header: "Product", cell: (l: { product: string; quantity: number }) => l.product },
                  { header: "Qty", cell: (l: { product: string; quantity: number }) => l.quantity, numeric: true },
                ]}
                rows={p.draft.lines}
                rowKey={(l) => l.product}
              />
            </>
          ) : (
            <p className="muted">No draft order.</p>
          )}
        </Panel>
      );
    case "imports":
      return (
        <Panel title="Latest import">
          {p.latest ? (
            <StatusPanel
              status={p.latest.status}
              done={p.latest.rowsSaved + p.latest.rowsFailed}
              total={p.latest.totalRows}
              lines={[`${p.latest.rowsSaved} saved, ${p.latest.rowsFailed} failed`]}
            />
          ) : (
            <p className="muted">No imports yet.</p>
          )}
        </Panel>
      );
    case "reports":
      return (
        <Panel title="Latest sales report">
          {p.latest ? (
            <StatusPanel
              status={p.latest.status}
              done={p.latest.ordersRead}
              total={p.latest.orderCount}
              lines={[`${p.latest.from} to ${p.latest.to}`, `Step: ${p.latest.currentStep}`]}
            />
          ) : (
            <p className="muted">No sales reports yet.</p>
          )}
        </Panel>
      );
    default:
      return null;
  }
}

function SalesDashboard() {
  const { app, input, data, error } = useToolResult<Dashboard>("Stockroom sales dashboard");
  const [shown, setShown] = useState<Dashboard | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (data) setShown(data);
  }, [data]);

  async function refresh() {
    if (!app || !input) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await app.callServerTool({ name: "show_sales_dashboard", arguments: input });
      if (result.isError) setActionError(textOf(result) || "Could not refresh.");
      else setShown(result.structuredContent as unknown as Dashboard);
    } catch {
      setActionError("Could not reach the server. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }

  async function openOrders() {
    if (!app || !shown) return;
    // Hands the request back to the model as a user message, so it calls
    // list_orders (and its table widget) in the conversation, where the user
    // can see what happened and ask follow-ups.
    setActionError(null);
    try {
      const result = await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: `List the orders from ${shown.period.from} to ${shown.period.to}.` }],
      });
      if (result.isError) setActionError("This chat app did not accept the request. Ask for the orders in the chat instead.");
    } catch {
      setActionError("Could not reach the chat. Ask for the orders in the chat instead.");
    }
  }

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!shown) return <p className="muted">Building your dashboard…</p>;

  return (
    <main className="dashboard">
      <header>
        <h1>{shown.title}</h1>
        <p className="muted">
          {shown.period.label}: {shown.period.from} to {shown.period.to}
        </p>
        {!shown.coverage.first && <p className="muted" role="status">Your company has no orders yet.</p>}
        {shown.coverage.first && (shown.coverage.last! < shown.period.from || shown.coverage.first > shown.period.to) && (
          <p className="error" role="status">
            No orders in this period. Your orders run from {shown.coverage.first} to {shown.coverage.last}.
          </p>
        )}
      </header>
      {shown.panels.map((p) => (
        <PanelView key={p.kind} p={p} />
      ))}
      {actionError && <p className="error" role="alert">{actionError}</p>}
      <p className="actions">
        <button onClick={openOrders}>Open all orders</button>
        <button onClick={refresh} disabled={busy}>{busy ? "Refreshing…" : "Refresh"}</button>
      </p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesDashboard />
  </StrictMode>,
);
