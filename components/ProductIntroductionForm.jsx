"use client";

// Inputs and evidence report for the "Product introduction" regeneration mode.
// Shared by the saved-post (CalendarDetailClient) and unsaved-post
// (StepCalendarOutput) regenerate panels. Product images and documents are
// uploaded through the panel's post-specific ReferenceFileUpload.

import { CheckCircle2, XCircle, MinusCircle, AlertTriangle, Package } from "lucide-react";

export const PRODUCT_INTRODUCTION_OPTION = {
  value: "product_introduction",
  label: "Product introduction",
  desc: "Rewrite this post to introduce one product, using its product page and uploaded product images or documents",
};

export function ProductIntroductionForm({ productUrl, onProductUrlChange, productInstruction, onProductInstructionChange, disabled }) {
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <label htmlFor="product-intro-url" className="text-xs font-medium text-muted-foreground block">
          Product page URL
        </label>
        <input
          id="product-intro-url"
          type="url"
          inputMode="url"
          disabled={disabled}
          value={productUrl}
          onChange={(e) => onProductUrlChange(e.target.value)}
          placeholder="https://example.com/products/your-product"
          className="flex h-8 w-full rounded-md border border-input bg-transparent px-3 text-xs shadow-sm placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-60"
        />
        <p className="text-xs text-muted-foreground/70">
          The page is read once, as reference data. Facts that are not on the page or in your files are left out, never invented.
        </p>
      </div>
      <div className="space-y-1.5">
        <label htmlFor="product-intro-instruction" className="text-xs font-medium text-muted-foreground block">
          Additional instructions <span className="font-normal">(optional)</span>
        </label>
        <textarea
          id="product-intro-instruction"
          rows={3}
          disabled={disabled}
          value={productInstruction}
          onChange={(e) => onProductInstructionChange(e.target.value)}
          maxLength={2000}
          placeholder="Example: Focus on the professional installer audience and highlight the quick-mount bracket."
          className="flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-xs resize-none shadow-sm placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-60"
        />
      </div>
      <p className="text-xs text-muted-foreground/70">
        Add product photos (JPG, PNG, WebP) or documents below as post-specific reference files. You need a readable product page, or a file that shows the product&apos;s name.
      </p>
    </div>
  );
}

const PAGE_STATUS = {
  analysed: { label: "Product page analysed", Icon: CheckCircle2, className: "text-emerald-600" },
  failed: { label: "Product page could not be analysed", Icon: XCircle, className: "text-destructive" },
  skipped: { label: "Product page skipped", Icon: MinusCircle, className: "text-muted-foreground" },
};

export function ProductAnalysisReport({ analysis, sourceChoice = "", onChooseSource }) {
  if (!analysis) return null;
  const page = analysis.page;
  const status = page ? PAGE_STATUS[page.status] ?? PAGE_STATUS.failed : null;
  const references = Array.isArray(analysis.references) ? analysis.references : [];
  return (
    <div className="rounded-md border border-border p-3 space-y-2 text-xs" role="status" aria-live="polite">
      <p className="font-semibold flex items-center gap-1.5">
        <Package className="w-3.5 h-3.5 text-primary" />Product information used
      </p>
      {page ? (
        <div className="space-y-1">
          <p className={`flex items-start gap-1.5 ${status.className}`}>
            <status.Icon className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <span>
              {status.label}
              {page.title ? <> — <span className="text-foreground">{page.title}</span></> : null}
              {page.reason ? <span className="text-muted-foreground"> ({page.reason})</span> : null}
            </span>
          </p>
          <p className="text-muted-foreground break-all">{page.url}</p>
        </div>
      ) : (
        <p className="text-muted-foreground">No product page URL was given.</p>
      )}
      {analysis.mismatch && (
        <fieldset className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2 space-y-1.5">
          <legend className="px-1 font-semibold text-amber-600">Different products?</legend>
          <p>{analysis.mismatch.message}</p>
          {onChooseSource && analysis.mismatch.options.map((o) => (
            <label key={o.value} className="flex items-start gap-1.5 cursor-pointer">
              <input type="radio" name="product-source" value={o.value} checked={sourceChoice === o.value} onChange={() => onChooseSource(o.value)} />
              <span>{o.label}</span>
            </label>
          ))}
          <p className="text-muted-foreground">Then run Introduce Product again. Information from the other product is left out.</p>
        </fieldset>
      )}
      {!analysis.mismatch && analysis.level === "limited" && (
        <p className="text-amber-600 flex items-start gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>Limited information: only a short introduction without further claims was requested.</span>
        </p>
      )}
      {!analysis.mismatch && (analysis.warnings || []).map((w) => (
        <p key={w} className="text-amber-600 flex items-start gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" /><span>{w}</span>
        </p>
      ))}
      {analysis.confirmed?.length > 0 && (
        <details>
          <summary className="cursor-pointer font-medium">Confirmed facts ({analysis.confirmed.length})</summary>
          <ul className="mt-1 space-y-1">
            {analysis.confirmed.map((c, i) => (
              <li key={`${c.label}-${i}`} className="break-words">
                <span className="font-medium">{c.label}:</span> &ldquo;{c.quote}&rdquo; <span className="text-muted-foreground">— {c.source}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {analysis.visual?.length > 0 && (
        <details>
          <summary className="cursor-pointer font-medium">Seen in images — appearance only ({analysis.visual.length})</summary>
          <ul className="mt-1 space-y-1">
            {analysis.visual.map((v, i) => (
              <li key={i} className="break-words">{v.value} <span className="text-muted-foreground">— {v.source}</span></li>
            ))}
          </ul>
        </details>
      )}
      {analysis.unavailable?.length > 0 && (
        <p><span className="font-medium">Not available (left out):</span> <span className="text-muted-foreground">{analysis.unavailable.join(", ")}</span></p>
      )}
      <p>
        <span className="font-medium">Post reference files:</span>{" "}
        {references.length ? references.map((r) => `${r.fileName}${r.documentType ? ` (${r.documentType})` : ""}`).join(", ") : "none"}
      </p>
      {Array.isArray(analysis.referenceProducts) && analysis.referenceProducts.length > 0 && (
        <p><span className="font-medium">Product named in your files:</span> {analysis.referenceProducts.join(", ")}</p>
      )}
    </div>
  );
}
