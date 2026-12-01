"use client";

// Shows which links from the user's inputs were actually read before AI
// generation (analysed / failed / skipped, and whether only part of a page was
// used). Renders nothing when no links were found.

import { useState } from "react";
import { CheckCircle2, XCircle, MinusCircle, Globe, ChevronDown, ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";

const STATUS = {
  analysed: { label: "Analysed", Icon: CheckCircle2, className: "text-emerald-600" },
  failed: { label: "Failed", Icon: XCircle, className: "text-destructive" },
  skipped: { label: "Skipped", Icon: MinusCircle, className: "text-muted-foreground" },
};

export function summarizeUrlAnalysis(results) {
  const list = Array.isArray(results) ? results : [];
  return {
    total: list.length,
    analysed: list.filter((r) => r.status === "analysed").length,
    failed: list.filter((r) => r.status === "failed").length,
    skipped: list.filter((r) => r.status === "skipped").length,
    truncated: list.filter((r) => r.truncated).length,
  };
}

export function UrlAnalysisReport({ results, title = "Web pages used as references" }) {
  const list = Array.isArray(results) ? results : [];
  const counts = summarizeUrlAnalysis(list);
  const [open, setOpen] = useState(counts.failed + counts.skipped > 0);
  if (!list.length) return null;

  const parts = [
    `${counts.analysed} analysed`,
    counts.failed ? `${counts.failed} failed` : null,
    counts.skipped ? `${counts.skipped} skipped` : null,
    counts.truncated ? `${counts.truncated} partial` : null,
  ].filter(Boolean);

  return (
    <div className="rounded-lg border border-border bg-muted/30 text-sm" data-testid="url-analysis-report">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        {open ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
        <Globe className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="font-medium">{title}</span>
        <span className="text-xs text-muted-foreground">{parts.join(" · ")}</span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-border px-3 py-2">
          {counts.failed + counts.skipped > 0 && (
            <p className="text-xs text-muted-foreground">
              Links that could not be analysed were not read. The AI was told not to describe them and used your other information instead.
            </p>
          )}
          <ul className="space-y-2">
            {list.map((r, i) => {
              const s = STATUS[r.status] ?? STATUS.skipped;
              return (
                <li key={`${r.url}-${i}`} className="flex items-start gap-2">
                  <s.Icon className={`mt-0.5 h-4 w-4 shrink-0 ${s.className}`} aria-label={s.label} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="break-all font-mono text-xs">{r.url}</span>
                      <Badge variant={r.status === "failed" ? "destructive" : "outline"}>{s.label}</Badge>
                      {r.truncated && <Badge variant="secondary">Partial</Badge>}
                    </div>
                    {r.title && <p className="text-xs">{r.title}</p>}
                    {Array.isArray(r.fields) && r.fields.length > 0 && (
                      <p className="text-xs text-muted-foreground">From: {r.fields.join(", ")}</p>
                    )}
                    {r.reason && <p className="text-xs text-muted-foreground">{r.reason}</p>}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
