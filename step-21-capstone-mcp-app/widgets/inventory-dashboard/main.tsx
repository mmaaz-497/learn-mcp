/**
 * InventoryDashboard: the screen for show_inventory_dashboard.
 *
 * KPI cards for the whole stockroom, units sold per week, the top sellers this
 * month and the lowest items, all from one tool result. Built from the shared
 * components, so it looks like every other Stockroom screen.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BarChart, type Column, DataTable, KpiCards, Panel, money } from "../shared/components";
import { useToolResult } from "../shared/useToolResult";
import "../shared/styles.css";

interface Dashboard {
  currency: string;
  kpis: {
    products: number;
    stockValue: number;
    lowStock: number;
    outOfStock: number;
    pendingApproval: number;
    awaitingDelivery: number;
    openOrderValue: number;
  };
  lowStock: { sku: string; name: string; onHand: number; reorderPoint: number }[];
  weeklySales: { week: string; units: number }[];
  topSellers: { sku: string; name: string; units: number }[];
}

type LowRow = Dashboard["lowStock"][number];

function InventoryDashboard() {
  const { data, error } = useToolResult<Dashboard>("Stockroom inventory dashboard");
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading the dashboard…</p>;

  const k = data.kpis;
  const lowColumns: Column<LowRow>[] = [
    { header: "SKU", cell: (r) => r.sku, mono: true },
    { header: "Product", cell: (r) => r.name },
    { header: "On hand", cell: (r) => r.onHand, numeric: true },
    { header: "Reorder at", cell: (r) => r.reorderPoint, numeric: true },
  ];

  return (
    <main className="dashboard">
      <h1>Stockroom overview</h1>
      <KpiCards
        items={[
          { label: `Stock value (${data.currency})`, value: money.format(k.stockValue), change: null },
          { label: "Low / out of stock", value: `${k.lowStock} / ${k.outOfStock}`, change: null },
          { label: "Waiting for approval", value: String(k.pendingApproval), change: null },
          { label: "Waiting for delivery", value: String(k.awaitingDelivery), change: null },
          { label: `Open orders (${data.currency})`, value: money.format(k.openOrderValue), change: null },
          { label: "Products", value: String(k.products), change: null },
        ]}
      />
      <Panel title="Units sold per week" note="Last 8 weeks, from recorded sales.">
        {data.weeklySales.length > 0 ? (
          <BarChart label="Units sold per week" bars={data.weeklySales.map((w) => ({ label: w.week, value: w.units }))} />
        ) : (
          <p className="muted">No sales recorded in the last 8 weeks.</p>
        )}
      </Panel>
      <Panel title="Top sellers, last 30 days">
        {data.topSellers.length > 0 ? (
          <BarChart label="Top sellers" bars={data.topSellers.map((t) => ({ label: t.name, value: t.units, detail: t.sku }))} />
        ) : (
          <p className="muted">No sales in the last 30 days.</p>
        )}
      </Panel>
      <Panel title="Needs reordering">
        {data.lowStock.length > 0 ? (
          <DataTable columns={lowColumns} rows={data.lowStock} rowKey={(r) => r.sku} />
        ) : (
          <p className="success">Nothing is at or below its reorder point.</p>
        )}
      </Panel>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <InventoryDashboard />
  </StrictMode>,
);
