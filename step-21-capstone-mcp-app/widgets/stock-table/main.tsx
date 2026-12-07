/**
 * StockTable: the screen for show_stock.
 *
 * Shows each product's stock on hand against its reorder point, with a status
 * pill. "Show more" calls show_stock again through the host with the same
 * filters and the nextCursor, so the next page is fetched with the user's own
 * token and the same row-level security as any other call.
 *
 * Product and supplier names are text people typed: they are rendered as React
 * text, which is escaped, never as HTML.
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { type Column, DataTable, money2 } from "../shared/components";
import { textOf, useToolResult } from "../shared/useToolResult";
import "../shared/styles.css";

interface Row {
  sku: string;
  name: string;
  unit: string;
  onHand: number;
  reorderPoint: number;
  reorderQty: number;
  unitCost: number;
  supplier: string;
  status: "ok" | "low" | "out";
}

interface Page {
  items: Row[];
  nextCursor: string | null;
  currency: string;
}

const LABEL: Record<Row["status"], string> = { ok: "OK", low: "Low", out: "Out" };

function StockTable() {
  const { app, input, data, error } = useToolResult<Page>("Stockroom stock table");
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  useEffect(() => {
    if (!data) return;
    setRows(data.items);
    setCursor(data.nextCursor);
  }, [data]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading stock…</p>;

  async function showMore() {
    if (!app || !cursor || loading) return;
    setLoading(true);
    setMoreError(null);
    try {
      const result = await app.callServerTool({ name: "show_stock", arguments: { ...(input ?? {}), cursor } });
      if (result.isError) {
        setMoreError(textOf(result) || "Could not load more.");
        return;
      }
      const page = result.structuredContent as unknown as Page;
      setRows((all) => [...all, ...page.items]);
      setCursor(page.nextCursor);
    } catch {
      setMoreError("Could not reach the server. Try again.");
    } finally {
      setLoading(false);
    }
  }

  const columns: Column<Row>[] = [
    { header: "SKU", cell: (r) => r.sku, mono: true },
    { header: "Product", cell: (r) => r.name },
    { header: "On hand", cell: (r) => `${r.onHand} ${r.unit}`, numeric: true },
    { header: "Reorder at", cell: (r) => r.reorderPoint, numeric: true },
    { header: "Status", cell: (r) => <span className={`pill ${r.status === "ok" ? "success" : "error"}`}>{LABEL[r.status]}</span> },
    { header: `Cost (${data.currency})`, cell: (r) => money2.format(r.unitCost), numeric: true },
    { header: "Supplier", cell: (r) => r.supplier },
  ];
  const low = rows.filter((r) => r.status !== "ok").length;

  return (
    <main>
      <h1>Stock levels</h1>
      <p className="muted">
        {rows.length} product{rows.length === 1 ? "" : "s"} shown · {low} low or out
      </p>
      <DataTable columns={columns} rows={rows} rowKey={(r) => r.sku} />
      {moreError && <p className="error" role="alert">{moreError}</p>}
      {cursor && (
        <div className="actions">
          <button onClick={showMore} disabled={loading}>
            {loading ? "Loading…" : "Show more"}
          </button>
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StockTable />
  </StrictMode>,
);
