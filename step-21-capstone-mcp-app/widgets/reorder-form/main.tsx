/**
 * ReorderForm: the screen for open_reorder_form.
 *
 * One card per supplier with its low products and a suggested quantity the
 * user can change (0 leaves a product out). "Raise purchase order" calls
 * create_purchase_order back through the host, with the user's own token, so
 * the server checks everything again (SKUs, supplier, role, plan, rate limit).
 * The form sends no company id and could not choose one if it tried.
 *
 * Each supplier's button is disabled while it saves and after it succeeds, so
 * a double click cannot raise the same order twice.
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { money2 } from "../shared/components";
import { textOf, useToolResult } from "../shared/useToolResult";
import "../shared/styles.css";

interface Line {
  sku: string;
  name: string;
  unit: string;
  onHand: number;
  reorderPoint: number;
  unitCost: number;
  suggestedQty: number;
}

interface FormData {
  currency: string;
  autoApproveLimit: number;
  groups: { supplier: string; lines: Line[] }[];
}

interface Raised {
  poRef: string;
  status: string;
  total: number;
}

function SupplierCard({ app, supplier, lines, currency }: { app: App | null; supplier: string; lines: Line[]; currency: string }) {
  const [qty, setQty] = useState<Record<string, number>>(() => Object.fromEntries(lines.map((l) => [l.sku, l.suggestedQty])));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [raised, setRaised] = useState<Raised | null>(null);

  const chosen = lines.filter((l) => (qty[l.sku] ?? 0) > 0);
  const total = chosen.reduce((sum, l) => sum + (qty[l.sku] ?? 0) * l.unitCost, 0);

  async function raise() {
    if (!app || saving || raised || chosen.length === 0) return;
    setSaving(true);
    setError(null);
    try {
      const result = await app.callServerTool({
        name: "create_purchase_order",
        arguments: { supplier, lines: chosen.map((l) => ({ sku: l.sku, quantity: qty[l.sku] })) },
      });
      if (result.isError) {
        setError(textOf(result) || "The purchase order was not raised.");
        return;
      }
      const po = result.structuredContent as unknown as Raised;
      setRaised(po);
      await app
        .updateModelContext({
          content: [{ type: "text", text: `The user raised ${po.poRef} to ${supplier} from the reorder form: status ${po.status}, total ${po.total}.` }],
        })
        .catch(() => undefined);
    } catch {
      setError("Could not reach the server. Nothing was raised; try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="panel" aria-label={supplier}>
      <h2>{supplier}</h2>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col" className="num">On hand</th>
              <th scope="col" className="num">Order</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.sku}>
                <td>
                  {l.name} <span className="muted mono">{l.sku}</span>
                </td>
                <td className="num">
                  {l.onHand} / {l.reorderPoint}
                </td>
                <td className="num">
                  <input
                    aria-label={`Quantity of ${l.name}`}
                    type="number"
                    min={0}
                    max={100000}
                    value={qty[l.sku] ?? 0}
                    disabled={raised !== null}
                    onChange={(e) => setQty((q) => ({ ...q, [l.sku]: Math.max(0, Math.floor(Number(e.target.value) || 0)) }))}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {raised ? (
        <p className="success" role="status">
          Raised {raised.poRef} ({raised.status === "approved" ? "approved" : "waiting for a manager"}), total {currency} {money2.format(raised.total)}
        </p>
      ) : (
        <div className="actions">
          <span className="muted">
            {chosen.length} line{chosen.length === 1 ? "" : "s"} · about {currency} {money2.format(total)}
          </span>
          <button className="primary" onClick={raise} disabled={saving || chosen.length === 0}>
            {saving ? "Raising…" : "Raise purchase order"}
          </button>
        </div>
      )}
    </section>
  );
}

function ReorderForm() {
  // ONE connection to the host for the whole form; the cards share it.
  const { app, data, error } = useToolResult<FormData>("Stockroom reorder form");
  const [groups, setGroups] = useState<FormData["groups"]>([]);
  useEffect(() => setGroups(data?.groups ?? []), [data]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p className="muted">Loading the reorder form…</p>;

  return (
    <main className="dashboard">
      <h1>Reorder</h1>
      <p className="muted">
        {data.autoApproveLimit > 0
          ? `Orders up to ${data.currency} ${money2.format(data.autoApproveLimit)} are approved at once; larger ones wait for a manager.`
          : "Every purchase order waits for a manager to approve it."}
      </p>
      {groups.map((g) => (
        <SupplierCard key={g.supplier} app={app} supplier={g.supplier} lines={g.lines} currency={data.currency} />
      ))}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReorderForm />
  </StrictMode>,
);
