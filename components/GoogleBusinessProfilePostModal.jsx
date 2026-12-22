"use client";

// Detail view for a Google Business Profile post. Deliberately NOT the Instagram
// PostDetailModal (editable platform, collaborators, cover, adaptation, caption
// check, title and callback ID would all have to be hidden). Same visual
// language and the same delivery/payload building blocks, with only what a GBP
// post supports: image, caption, schedule, status, JSON preview, send, trial and
// local deletion.

import { useState, useRef } from "react";
import { toast } from "sonner";
import { brandTimezoneLabel, scheduledValueForSubmit } from "@/lib/timezone";
import { useServerSchedule, SCHEDULE_UNAVAILABLE_TEXT } from "@/components/useServerSchedule";
import TrialSendSection from "@/components/TrialSendSection";
import { isNonProductionDeliveryMode } from "@/lib/publishing-mode";
import { DeliveryModeBadge, PromotionConfirm, needsPromotionConfirm, reportPromotion, reportEditDelivery } from "@/components/DeliveryMode";
import { useCanonicalPayload } from "@/components/useCanonicalPayload";
import CanonicalPayloadStatus from "@/components/CanonicalPayloadStatus";

const CLIENT_FETCH_TIMEOUT = 660000;

const lbl = {
  fontFamily: "var(--font-mono-ink)",
  fontSize: 10,
  letterSpacing: "0.12em",
  textTransform: "uppercase",
  color: "var(--sketch-ink-faint)",
};

const inkBtn = {
  fontFamily: "var(--font-mono-ink)",
  fontSize: 10,
  letterSpacing: "0.08em",
  textTransform: "uppercase",
  padding: "4px 10px",
  border: "1px solid var(--sketch-ink)",
  background: "transparent",
  color: "var(--sketch-ink-soft)",
  cursor: "pointer",
  textDecoration: "none",
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
};

const fieldStyle = {
  width: "100%",
  padding: "6px 10px",
  fontFamily: "var(--font-mono-ink)",
  fontSize: 11,
  color: "var(--sketch-ink)",
  background: "var(--sketch-paper-bright)",
  border: "1px solid var(--sketch-line)",
  borderRadius: 0,
  outline: "none",
  boxSizing: "border-box",
};

function formatPostIdShort(postNumber) {
  if (postNumber == null) return null;
  return `P-${String(postNumber).padStart(3, "0")}`;
}

function InfoField({ label, value, verbatim = false, testId }) {
  if (value == null) return null;
  return (
    <div>
      <div style={{ ...lbl, marginBottom: 2 }}>{label}</div>
      <div
        data-testid={testId}
        style={{
          fontFamily: "var(--font-mono-ink)", fontSize: 11, color: "var(--sketch-ink)",
          ...(verbatim ? { textTransform: "none", wordBreak: "break-all", userSelect: "all" } : { textTransform: "capitalize" }),
        }}
      >
        {String(value)}
      </div>
    </div>
  );
}

function EditField({ label, children }) {
  return (
    <div>
      <div style={{ ...lbl, marginBottom: 4 }}>{label}</div>
      {children}
    </div>
  );
}

export default function GoogleBusinessProfilePostModal({ post, brandId, brandTimezone, onClose, onUpdated, onDeleted, initialTrial = null }) {
  const [copied, setCopied] = useState(false);
  const [showJson, setShowJson] = useState(Boolean(initialTrial));
  const [jsonOpenSeq, setJsonOpenSeq] = useState(0);
  const [promotionOpen, setPromotionOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const closedRef = useRef(false);

  const sched = useServerSchedule(post, brandId);
  const scheduleUnavailable = sched.state === "loading" || sched.state === "unavailable";
  const initialScheduledLocal = sched.schedule ? sched.schedule.datetimeLocal : "";
  const [editCaption, setEditCaption] = useState(post.caption || "");
  const [editScheduledDate, setEditScheduledDate] = useState(initialScheduledLocal);
  const [editStatus, setEditStatus] = useState(post.status || "draft");

  const canonical = useCanonicalPayload({
    brandId,
    postId: post.id,
    version: `${post.updatedAt ?? ""}|${post.scheduledDate ?? ""}|${jsonOpenSeq}`,
    enabled: showJson,
  });
  const payloadStr = canonical.status === "ready" ? canonical.text : "";

  const image = [...(post.media || [])].sort((a, b) => a.order - b.order).find((m) => m.mediaType === "IMAGE") || null;
  const postIdShort = formatPostIdShort(post.postNumber);
  const uploadDate = post.createdAt
    ? new Date(post.createdAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })
    : null;
  const scheduledDateStr = sched.state === "unscheduled"
    ? null
    : sched.schedule ? sched.schedule.date : sched.state === "loading" ? "Loading\u2026" : SCHEDULE_UNAVAILABLE_TEXT;

  function handleClose() {
    closedRef.current = true;
    onClose();
  }

  async function handleCopyJson() {
    if (!payloadStr) return;
    try {
      await navigator.clipboard.writeText(payloadStr);
      setCopied(true);
      toast.success("JSON payload copied!");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Failed to copy to clipboard.");
    }
  }

  function handleDownloadJson() {
    if (!payloadStr) return;
    const blob = new Blob([payloadStr], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `published-post-${post.postNumber ? `POST-${String(post.postNumber).padStart(4, "0")}` : post.id}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  // confirmed: the user accepted the Trial / Save Only → Production warning.
  async function handleSendToN8n(confirmed = false) {
    if (confirmed !== true && needsPromotionConfirm(post)) {
      setPromotionOpen(true);
      return;
    }
    setPromotionOpen(false);
    setSending(true);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CLIENT_FETCH_TIMEOUT);
    try {
      const res = await fetch(`/api/brands/${brandId}/published-posts/${post.id}/send-webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmPromotion: confirmed === true }),
        signal: controller.signal,
      });
      let data;
      try {
        const text = await res.text();
        if (!text) throw new Error("empty");
        data = JSON.parse(text);
      } catch {
        throw new Error(`Send failed with status ${res.status}`);
      }
      if (closedRef.current) return;

      if (res.ok || (data.post && data.webhookResult?.success === false)) {
        if (data.post) {
          onUpdated?.(data.post);
        } else {
          const refreshRes = await fetch(`/api/brands/${brandId}/published-posts/${post.id}`);
          if (refreshRes.ok && !closedRef.current) onUpdated?.(await refreshRes.json());
        }
        if (data.webhookResult?.success) {
          toast.success("Sent to n8n.");
        } else if (data.webhookResult?.success === false) {
          const wr = data.webhookResult;
          const reason = wr.details || wr.detailCode || (wr.webhookStatus ? `HTTP ${wr.webhookStatus}` : wr.code);
          toast.warning(reason ? `${wr.error || "Sent to n8n with warnings."} (${reason})` : wr.error || "Sent to n8n with warnings.");
        }
        reportPromotion(data);
      } else {
        throw new Error(data?.error || `Send failed with status ${res.status}`);
      }
    } catch (err) {
      toast.error(err.name === "AbortError" ? "Request timed out. The post may still be processing." : err.message);
    } finally {
      clearTimeout(timeoutId);
      setSending(false);
    }
  }

  function handleEdit() {
    setEditCaption(post.caption || "");
    setEditScheduledDate(initialScheduledLocal);
    setEditStatus(post.status || "draft");
    setEditing(true);
  }

  async function handleSave() {
    setSaving(true);
    try {
      // Unchanged → original instant (no drift); changed → wall-clock string that
      // the server interprets in the brand timezone.
      const scheduledDate = scheduleUnavailable
        ? new Date(post.scheduledDate).toISOString()
        : scheduledValueForSubmit(editScheduledDate, initialScheduledLocal, post.scheduledDate) || null;
      const res = await fetch(`/api/brands/${brandId}/published-posts/${post.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ caption: editCaption, scheduledDate, status: editStatus }),
      });
      let data;
      try {
        const text = await res.text();
        if (!text) throw new Error("empty");
        data = JSON.parse(text);
      } catch {
        throw new Error(`Save failed with status ${res.status}`);
      }
      if (!res.ok) throw new Error(data?.error || `Save failed with status ${res.status}`);
      toast.success("Post updated.");
      reportEditDelivery(data);
      setEditing(false);
      onUpdated?.(data);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  // A post that was never sent to production cannot exist externally, so the
  // server deletes it locally without calling n8n (same rule as Instagram).
  const neverSentToProduction = isNonProductionDeliveryMode(post.deliveryMode) && !post.productionDeliveryAttemptedAt;

  async function handleDelete() {
    if (deleting) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/brands/${brandId}/published-posts/${post.id}`, { method: "DELETE" });
      if (!res.ok) {
        const text = await res.text();
        let msg;
        try { msg = JSON.parse(text).error; } catch { msg = `Delete failed with status ${res.status}`; }
        throw new Error(msg);
      }
      let result = null;
      try { result = await res.json(); } catch { /* empty body */ }
      toast.success(
        result?.externalDelete === "skipped_never_sent_to_production"
          ? "Post deleted from Content Studio. It was never sent, so no external deletion was requested."
          : "n8n confirmed the deletion request. Post deleted from Content Studio.",
      );
      closedRef.current = true;
      onDeleted?.(post.id);
    } catch (err) {
      toast.error(err.message);
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Google Business Profile post"
      data-testid="gbp-modal"
      style={{ position: "fixed", inset: 0, zIndex: 50, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
      onClick={(e) => { if (e.target === e.currentTarget) handleClose(); }}
    >
      <div onClick={handleClose} style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,0.60)", backdropFilter: "blur(4px)" }} />

      <div
        style={{
          position: "relative",
          width: "100%",
          maxWidth: 640,
          maxHeight: "90vh",
          overflowY: "auto",
          background: "var(--sketch-paper-bright)",
          border: "1px solid var(--sketch-line)",
          boxShadow: "2px 2px 0 rgba(28,24,18,0.10)",
        }}
      >
        {/* Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "12px 18px", borderBottom: "1px solid var(--sketch-line)", gap: 8, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontFamily: "var(--font-display)", fontSize: 16, fontWeight: 700, textTransform: "uppercase", color: "var(--sketch-ink)", lineHeight: 1 }}>
              Google Business Profile Post
            </span>
            {postIdShort && <span style={{ ...lbl, fontSize: 9, color: "var(--sketch-vermilion)" }}>{postIdShort}</span>}
          </div>
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            {!editing && (
              <>
                <button type="button" onClick={handleEdit} data-testid="gbp-edit" style={inkBtn}>Edit</button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  disabled={deleting || confirmDelete}
                  data-testid="gbp-delete"
                  style={{ ...inkBtn, color: "var(--sketch-vermilion)", borderColor: "var(--sketch-vermilion)" }}
                >
                  Delete
                </button>
              </>
            )}
            <button type="button" onClick={handleClose} aria-label="Close" style={{ ...inkBtn, border: "none", fontSize: 14, padding: "2px 8px", lineHeight: 1 }}>
              &times;
            </button>
          </div>
        </div>

        {/* Delete confirmation: states plainly what is and is not removed */}
        {confirmDelete && (
          <div role="alertdialog" aria-label="Confirm delete" data-testid="gbp-delete-confirm" style={{ padding: "12px 18px", borderBottom: "1px solid var(--sketch-vermilion)", background: "var(--sketch-paper-raw)" }}>
            <div style={{ fontFamily: "var(--font-mono-ink)", fontSize: 11, color: "var(--sketch-ink)", lineHeight: 1.6, marginBottom: 10 }}>
              {neverSentToProduction ? (
                <>
                  Delete this post from Content Studio? It was never sent to production, so this removes the saved post
                  and its image from this app only. No deletion request is sent to n8n.
                </>
              ) : (
                <>
                  Delete this post? Content Studio first asks n8n to delete it from Google Business Profile, and only
                  removes the saved post and its image here if n8n confirms. If n8n does not confirm or cannot be
                  reached, the post is kept so you can retry. Content Studio cannot check Google itself: n8n&apos;s
                  confirmation is the only evidence the Google post is gone.
                </>
              )}
            </div>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button type="button" onClick={() => setConfirmDelete(false)} disabled={deleting} style={inkBtn}>Cancel</button>
              <button
                type="button"
                onClick={handleDelete}
                disabled={deleting}
                data-testid="gbp-delete-confirm-button"
                style={{ ...inkBtn, borderColor: "var(--sketch-vermilion)", background: "var(--sketch-vermilion)", color: "var(--sketch-paper-bright)" }}
              >
                {deleting ? "Deleting\u2026" : neverSentToProduction ? "Delete from Content Studio" : "Delete post"}
              </button>
            </div>
          </div>
        )}

        {/* Image */}
        <div style={{ background: "var(--sketch-paper-raw)", display: "flex", alignItems: "center", justifyContent: "center", minHeight: 200, maxHeight: 440, overflow: "hidden" }}>
          {image ? (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img src={image.url} alt={post.caption || "Post image"} data-testid="gbp-modal-image" style={{ width: "100%", maxHeight: 440, objectFit: "contain", display: "block" }} />
          ) : (
            <div style={{ padding: 40, textAlign: "center", ...lbl }}>No image available</div>
          )}
        </div>

        {/* Info */}
        <div style={{ padding: "14px 18px", display: "flex", flexDirection: "column", gap: 14 }}>
          {editing ? (
            <>
              <EditField label="Caption">
                <textarea value={editCaption} onChange={(e) => setEditCaption(e.target.value)} rows={5} dir="auto" data-testid="gbp-edit-caption" style={fieldStyle} />
              </EditField>
              <EditField label={`Scheduled Date \u00B7 ${brandTimezoneLabel(brandTimezone)}`}>
                <input
                  type="datetime-local"
                  value={editScheduledDate}
                  onChange={(e) => setEditScheduledDate(e.target.value)}
                  disabled={scheduleUnavailable}
                  data-testid="gbp-edit-scheduled"
                  style={fieldStyle}
                />
                {scheduleUnavailable && (
                  <div role="status" style={{ ...lbl, fontSize: 9, marginTop: 4, textTransform: "none" }}>
                    {SCHEDULE_UNAVAILABLE_TEXT} {"\u2014"} the saved time is kept. Reload to change it.
                  </div>
                )}
              </EditField>
              <EditField label="Status">
                <select value={editStatus} onChange={(e) => setEditStatus(e.target.value)} data-testid="gbp-edit-status" style={fieldStyle}>
                  <option value="draft">Draft</option>
                  <option value="published">Published</option>
                  <option value="archived">Archived</option>
                </select>
              </EditField>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button type="button" onClick={() => setEditing(false)} disabled={saving} style={{ ...inkBtn, opacity: saving ? 0.5 : 1 }}>Cancel</button>
                <button
                  type="button"
                  onClick={handleSave}
                  disabled={saving}
                  data-testid="gbp-save"
                  style={{ ...inkBtn, borderColor: "var(--sketch-vermilion)", background: "var(--sketch-vermilion)", color: "var(--sketch-paper-bright)", opacity: saving ? 0.5 : 1 }}
                >
                  {saving ? "Saving\u2026" : "Save"}
                </button>
              </div>
            </>
          ) : (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <InfoField label="Platform" value={post.platform} />
                <InfoField label="Uploaded" value={uploadDate} />
                {scheduledDateStr && <InfoField label="Scheduled" value={scheduledDateStr} />}
                {post.status && <InfoField label="Status" value={post.status} />}
                {post.deliveryMode && (
                  <div>
                    <div style={{ ...lbl, marginBottom: 2 }}>Delivery mode</div>
                    <DeliveryModeBadge mode={post.deliveryMode} />
                  </div>
                )}
                {post.notes && <InfoField label="Notes" value={post.notes} />}
                {/* Reported by n8n after publication. Display only: there is no input and no edit path. */}
                {post.callback_post_id && (
                  <div style={{ gridColumn: "1 / -1" }}>
                    <InfoField label="Google Business Profile Post ID" value={post.callback_post_id} verbatim testId="gbp-callback-post-id" />
                  </div>
                )}
              </div>
              {post.caption && (
                <div>
                  <div style={{ ...lbl, marginBottom: 4 }}>Caption</div>
                  <div data-testid="gbp-modal-caption" dir="auto" style={{ fontFamily: "var(--font-mono-ink)", fontSize: 11, color: "var(--sketch-ink)", lineHeight: 1.6, whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 160, overflowY: "auto" }}>
                    {post.caption}
                  </div>
                </div>
              )}
            </>
          )}

          {/* n8n JSON payload */}
          <div style={{ borderTop: "1px solid var(--sketch-line)", paddingTop: 12 }}>
            <button
              type="button"
              onClick={() => {
                if (!showJson) setJsonOpenSeq((n) => n + 1);
                setShowJson((v) => !v);
              }}
              aria-expanded={showJson}
              aria-label="Toggle n8n JSON payload"
              data-testid="gbp-json-toggle"
              style={{ ...inkBtn, border: "none", width: "100%", justifyContent: "space-between", padding: 0 }}
            >
              <span>Canonical webhook payload</span>
              <span>{showJson ? "\u25B2" : "\u25BC"}</span>
            </button>

            {showJson && (
              <div style={{ marginTop: 10 }}>
                <div style={{ ...lbl, fontSize: 9, color: "var(--sketch-ink-soft)", marginBottom: 8, lineHeight: 1.5 }}>
                  Current canonical payload for this saved post, generated by the server now. It is a preview, not a record of an earlier delivery.
                </div>
                <CanonicalPayloadStatus canonical={canonical} />
                {canonical.status === "ready" && (
                  <pre
                    data-testid="canonical-payload"
                    style={{
                      fontFamily: "var(--font-mono-ink)",
                      fontSize: 10,
                      lineHeight: 1.5,
                      color: "var(--sketch-ink)",
                      background: "var(--sketch-paper-raw)",
                      border: "1px solid var(--sketch-line)",
                      padding: 10,
                      maxHeight: 360,
                      overflow: "auto",
                      whiteSpace: "pre",
                      margin: 0,
                    }}
                  >
                    {payloadStr}
                  </pre>
                )}
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                  <button type="button" onClick={handleCopyJson} disabled={!payloadStr} style={{ ...inkBtn, borderColor: "var(--sketch-vermilion)", color: "var(--sketch-vermilion)" }}>
                    {copied ? "Copied!" : "Copy JSON"}
                  </button>
                  <button type="button" onClick={handleDownloadJson} disabled={!payloadStr} style={inkBtn}>Download JSON</button>
                  <button type="button" onClick={() => handleSendToN8n(false)} disabled={sending} data-testid="gbp-send" style={inkBtn}>
                    {sending ? "Sending\u2026" : "Send to n8n"}
                  </button>
                </div>
                {promotionOpen && <PromotionConfirm onCancel={() => setPromotionOpen(false)} onConfirm={() => handleSendToN8n(true)} />}
                <TrialSendSection key={`${post.id}|${post.scheduledDate ?? ""}|${post.updatedAt ?? ""}`} brandId={brandId} postId={post.id} initialTrial={initialTrial} />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
