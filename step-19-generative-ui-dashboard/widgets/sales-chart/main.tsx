/**
 * SalesChart: the screen for get_sales_summary.
 *
 * A horizontal bar per group (month, product or customer), its length
 * proportional to revenue. Plain HTML bars, no chart library: a library would
 * add tens of kilobytes to every load of this widget for a picture this
 * simple, and HTML bars stay readable by screen readers and in any theme.
 *
 * Read-only: it shows the result and asks nothing of the user, so the model
 * can keep talking about the same numbers while it is on screen.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { useToolResult } from "../shared/useToolResult";
import { BarChart, money } from "../shared/components";
import "../shared/styles.css";

interface Row {
  group_key: string;
  orders: number;
  units: number;
  revenue: string;
}

interface Summary {
  by: "month" | "product" | "customer";
  rows: Row[];
}

function SalesChart() {
  const { data, error } = useToolResult<Summary>("Stockroom sales chart");

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading sales…</p>;

  // The server sends months newest first; a trend reads left to right in time,
  // so the chart shows them oldest first. Products and customers stay ranked.
  const rows = data.by === "month" ? [...data.rows].reverse() : data.rows;
  const total = rows.reduce((sum, r) => sum + Number(r.revenue), 0);

  return (
    <main>
      <h1>Sales by {data.by}</h1>
      <p className="muted">
        {rows.length} {data.by}
        {rows.length === 1 ? "" : "s"}, revenue {money.format(total)} in total
      </p>
      {/* Step 19: drawn by the shared library, the same bars the dashboard uses. */}
      <BarChart
        label={`Revenue by ${data.by}`}
        bars={rows.map((r) => ({ label: r.group_key, value: Number(r.revenue), detail: `${r.orders} orders` }))}
      />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
