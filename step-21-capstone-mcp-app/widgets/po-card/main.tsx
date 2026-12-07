/**
 * PoCard: the screen for show_purchase_order.
 *
 * A read-only card: supplier, status, lines, total and who decided. It has no
 * Approve or Cancel button on purpose. Those spend or cancel money, so they go
 * through the model and the server's confirmation (the manager types the PO
 * number), never through one click inside a widget.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { type Column, DataTable, money2 } from "../shared/components";
import { useToolResult } from "../shared/useToolResult";
import "../shared/styles.css";

interface Line {
  sku: string;
  name: string;
  quantity: number;
  unitCost: number;
  lineTotal: number;
}

interface Po {
  poRef: string;
  supplier: string;
  supplierEmail: string;
  status: "pending_approval" | "approved" | "received" | "cancelled";
  note: string | null;
  createdAt: string;
  decidedAt: string | null;
  receivedAt: string | null;
  lines: Line[];
  total: number;
  currency: string;
  canDecide: boolean;
}

const STATUS: Record<Po["status"], { label: string; good: boolean }> = {
  pending_approval: { label: "Waiting for approval", good: false },
  approved: { label: "Approved · waiting for delivery", good: true },
  received: { label: "Received", good: true },
  cancelled: { label: "Cancelled", good: false },
};

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "—");

function PoCard() {
  const { data, error } = useToolResult<Po>("Stockroom purchase order");
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading the purchase order…</p>;

  const status = STATUS[data.status];
  const columns: Column<Line>[] = [
    { header: "SKU", cell: (l) => l.sku, mono: true },
    { header: "Product", cell: (l) => l.name },
    { header: "Qty", cell: (l) => l.quantity, numeric: true },
    { header: "Unit cost", cell: (l) => money2.format(l.unitCost), numeric: true },
    { header: "Line total", cell: (l) => money2.format(l.lineTotal), numeric: true },
  ];

  return (
    <main>
      <h1>
        {data.poRef} · {data.supplier}
      </h1>
      <p>
        <span className={`pill ${status.good ? "success" : "error"}`}>{status.label}</span>
        <span className="muted"> Raised {day(data.createdAt)} · decided {day(data.decidedAt)} · received {day(data.receivedAt)}</span>
      </p>
      <DataTable columns={columns} rows={data.lines} rowKey={(l) => l.sku} />
      <div className="actions">
        <span className="muted">{data.supplierEmail}</span>
        <strong>
          Total {data.currency} {money2.format(data.total)}
        </strong>
      </div>
      {data.note && <p className="muted">Note: {data.note}</p>}
      {data.status === "pending_approval" && (
        <p className="muted">
          {data.canDecide ? `To approve, ask: "approve ${data.poRef}". You will be asked to confirm.` : "A manager approves this order."}
        </p>
      )}
      {data.status === "approved" && <p className="muted">When the goods arrive, ask: "we received {data.poRef}".</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PoCard />
  </StrictMode>,
);
