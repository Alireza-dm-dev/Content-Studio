"use client";

import { useState, useRef } from "react";
import { toast } from "sonner";
import PostThumbnailField, { checkThumbnailFile } from "@/components/PostThumbnailField";
import { postTypeSupportsCover } from "@/lib/published-post-cover";
import {
  brandTimezoneLabel,
  scheduledValueForSubmit,
} from "@/lib/timezone";
import { useServerSchedule, SCHEDULE_UNAVAILABLE_TEXT } from "@/components/useServerSchedule";
import TrialSendSection from "@/components/TrialSendSection";
import { DeliveryModeBadge, PromotionConfirm, needsPromotionConfirm, reportPromotion, reportEditDelivery } from "@/components/DeliveryMode";
import { useCanonicalPayload } from "@/components/useCanonicalPayload";
import CanonicalPayloadStatus from "@/components/CanonicalPayloadStatus";
import CrossPlatformPostModal from "@/components/CrossPlatformPostModal";
import CollaboratorBrandPicker, { CollaborationBadge } from "@/components/CollaboratorBrandPicker";
import CaptionCheckPanel from "@/components/CaptionCheckPanel";

const CLIENT_FETCH_TIMEOUT = 660000;

const lbl = {
  fontFamily: "var(--font-mono-ink)",
  fontSize: 10,
  letterSpacing: "0.12em",
  textTransform: "uppercase",
  color: "var(--sketch-ink-faint)",
};

function formatPostIdShort(postNumber) {
  if (postNumber == null) return null;
  return `P-${String(postNumber).padStart(3, "0")}`;
}

// `brandId` is the brand whose API URL this modal calls. For a collaboration
// post that is the OWNING brand when the viewer may manage it. `readOnly` is
// set when the viewer only has access through a collaborator brand: every
// manage action is hidden (the server would refuse them anyway).
export default function PostDetailModal({ post, brandId, brandTimezone, readOnly = false, onClose, onUpdated, onDeleted, onCrossPlatformCreated, initialTrial = null }) {
  const [copied, setCopied] = useState(false);
  // A Trial-mode upload opens straight onto its trial result.
  const [showJson, setShowJson] = useState(Boolean(initialTrial));
  const [promotionOpen, setPromotionOpen] = useState(false);
  const [carouselIdx, setCarouselIdx] = useState(0);
  const [sending, setSending] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showAdapt, setShowAdapt] = useState(false);
  const [thumbBusy, setThumbBusy] = useState(false);
  const [managingCollab, setManagingCollab] = useState(false);
  const [collabDraft, setCollabDraft] = useState([]);
  const [collabSaving, setCollabSaving] = useState(false);
  const closedRef = useRef(false);

  const isInstagramPost = (post.platform || "Instagram") === "Instagram";
  const collaboratorBrands = post.collaboratorBrands || [];

  // Edit form state
  const [editCaption, setEditCaption] = useState(post.caption || "");
  const [editTitle, setEditTitle] = useState(post.title || "");
  const [editPlatform, setEditPlatform] = useState(post.platform || "Instagram");
  const [editPostType, setEditPostType] = useState(post.postType || "static");
  // Server-built Brand-local schedule only (refetched if missing) — never a
  // browser timezone conversion of a saved post.
  const sched = useServerSchedule(post, brandId);
  const scheduleUnavailable = sched.state === "loading" || sched.state === "unavailable";
  const initialScheduledLocal = sched.schedule ? sched.schedule.datetimeLocal : "";
  const [editScheduledDate, setEditScheduledDate] = useState(initialScheduledLocal);
  const [editNotes, setEditNotes] = useState(post.notes || "");
  const [editStatus, setEditStatus] = useState(post.status || "draft");

  // Preview/copy/download: the SERVER's canonical payload (same builder as the
  // n8n send), refetched on every panel open and whenever the saved post changes.
  const [jsonOpenSeq, setJsonOpenSeq] = useState(0);
  const canonical = useCanonicalPayload({
    brandId,
    postId: post.id,
    version: `${post.updatedAt ?? ""}|${post.scheduledDate ?? ""}|${jsonOpenSeq}`,
    enabled: showJson,
  });
  const payloadStr = canonical.status === "ready" ? canonical.text : "";

  const orderedMedia = [...(post.media || [])].sort((a, b) => a.order - b.order);
  const isCarousel = post.postType === "carousel" || orderedMedia.length > 1;
  const currentMedia = orderedMedia[carouselIdx] || null;

  const postIdShort = formatPostIdShort(post.postNumber);

  const uploadDate = post.createdAt
    ? new Date(post.createdAt).toLocaleDateString("en-US", {
        year: "numeric", month: "short", day: "numeric",
      })
    : null;

  // Same "Scheduled" field as before; the Brand-local calendar date now comes
  // from the server, so it is right even when the UTC date differs.
  const scheduledDateStr = sched.state === "unscheduled"
    ? null
    : sched.schedule
      ? sched.schedule.date
      : sched.state === "loading" ? "Loading…" : SCHEDULE_UNAVAILABLE_TEXT;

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

  // confirmed: the user accepted the Trial / Save Only → Production warning.
  async function handleSendToN8n(confirmed = false) {
    if (!brandId) {
      toast.error("Missing brand ID for sending to n8n.");
      return;
    }
    if (confirmed !== true && needsPromotionConfirm(post)) {
      setPromotionOpen(true);
      return;
    }
    setPromotionOpen(false);
    setSending(true);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CLIENT_FETCH_TIMEOUT);
    try {
      console.log("[SendToN8n] sending", { brandId, postId: post.id });
      const res = await fetch(`/api/brands/${brandId}/published-posts/${post.id}/send-webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmPromotion: confirmed === true }),
        signal: controller.signal,
      });
      let data;
      try {
        const text = await res.text();
        if (!text) {
          throw new Error(`Send failed with status ${res.status}`);
        }
        data = JSON.parse(text);
      } catch {
        throw new Error(`Send failed with status ${res.status}`);
      }

      if (closedRef.current) return;

      if (res.ok || (data.post && data.webhookResult?.success === false)) {
        if (data.post && onUpdated) {
          onUpdated(data.post);
        } else if (onUpdated) {
          const refreshRes = await fetch(`/api/brands/${brandId}/published-posts/${post.id}`);
          if (refreshRes.ok) {
            const refreshed = await refreshRes.json();
            if (!closedRef.current) onUpdated(refreshed);
          }
        }
        if (data.webhookResult?.success) {
          console.log("[SendToN8n] success", { postId: post.id });
          toast.success("Sent to n8n.");
        } else if (data.webhookResult?.success === false) {
          const wr = data.webhookResult;
          console.error("[SendToN8n] failed", {
            httpStatus: res.status,
            code: wr.code || null,
            detailCode: wr.detailCode || null,
            details: wr.details || null,
            skipped: wr.skipped || false,
            webhookStatus: wr.webhookStatus ?? null,
            error: wr.error || null,
          });
          const reason =
            wr.details || wr.detailCode || (wr.webhookStatus ? `HTTP ${wr.webhookStatus}` : wr.code);
          toast.warning(
            reason
              ? `${wr.error || "Sent to n8n with warnings."} (${reason})`
              : wr.error || "Sent to n8n with warnings.",
          );
        }
        reportPromotion(data);
      } else {
        throw new Error(data?.error || `Send failed with status ${res.status}`);
      }
    } catch (err) {
      if (err.name === "AbortError") {
        toast.error("Request timed out. The post may still be processing.");
      } else {
        toast.error(err.message);
      }
    } finally {
      clearTimeout(timeoutId);
      setSending(false);
    }
  }

  function handleDownloadJson() {
    if (!payloadStr) return;
    const blob = new Blob([payloadStr], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const postNumber = post.postNumber ? `POST-${String(post.postNumber).padStart(4, "0")}` : post.id;
    a.href = url;
    a.download = `published-post-${postNumber}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function handleEdit() {
    setEditCaption(post.caption || "");
    setEditTitle(post.title || "");
    setEditPlatform(post.platform || "Instagram");
    setEditPostType(post.postType || "static");
    setEditScheduledDate(initialScheduledLocal);
    setEditNotes(post.notes || "");
    setEditStatus(post.status || "draft");
    setEditing(true);
  }

  function handleCancelEdit() {
    setEditing(false);
  }

  async function handleSave() {
    setSaving(true);
    try {
      // Unchanged → original instant (no drift); changed → wall-clock string that
      // the server interprets in the brand timezone.
      const scheduledDateIso =
        scheduleUnavailable
          ? new Date(post.scheduledDate).toISOString() // display data missing: keep the saved instant
          : scheduledValueForSubmit(editScheduledDate, initialScheduledLocal, post.scheduledDate) || null;

      const body = {
        caption: editCaption,
        platform: editPlatform,
        postType: editPostType,
        scheduledDate: scheduledDateIso,
        notes: editNotes,
        status: editStatus,
      };
      if (String(editPlatform || "").trim().toLowerCase() === "instagram") {
        body.title = editTitle;
      }
      const res = await fetch(`/api/brands/${brandId}/published-posts/${post.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      let data;
      try {
        const text = await res.text();
        if (!text) throw new Error(`Save failed with status ${res.status}`);
        data = JSON.parse(text);
      } catch {
        throw new Error(`Save failed with status ${res.status}`);
      }
      if (!res.ok) {
        const failures = (data?.failures || []).map((f) => f.message);
        throw new Error([data?.error || `Save failed with status ${res.status}`, ...failures].join(" "));
      }
      if (data.linkedInRetention?.currentPostRemoved) {
        // Moved to LinkedIn outside the five kept history posts: retention
        // removed it, so this card goes away like a delete.
        toast.info(data.message || "This post was not kept by LinkedIn retention.");
        setEditing(false);
        if (onDeleted) onDeleted(post.id, data.linkedInRetention);
        closedRef.current = true;
        onClose();
        return;
      }
      toast.success("Post updated.");
      reportEditDelivery(data);
      setEditing(false);
      if (onUpdated) onUpdated(data);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  // Collaborators: saved immediately and independently of Edit, like the
  // thumbnail. Display-only in Content Studio: nothing is sent to n8n.
  function handleManageCollab() {
    setCollabDraft(collaboratorBrands.map((b) => b.id));
    setManagingCollab(true);
  }

  async function handleSaveCollab() {
    setCollabSaving(true);
    try {
      const res = await fetch(`/api/brands/${brandId}/published-posts/${post.id}/collaborators`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ brandIds: collabDraft }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `Collaborator update failed (${res.status})`);
      toast.success(collabDraft.length ? "Collaborators updated." : "Collaborator removed.");
      setManagingCollab(false);
      if (onUpdated && data?.post) onUpdated(data.post);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setCollabSaving(false);
    }
  }

  // Thumbnail / cover: applied immediately and independent of the main media.
  async function handleThumbnail(file) {
    if (file) {
      const problem = checkThumbnailFile(file);
      if (problem) { toast.error(problem); return; }
    }
    setThumbBusy(true);
    try {
      const url = `/api/brands/${brandId}/published-posts/${post.id}/thumbnail`;
      let res;
      if (file) {
        const fd = new FormData();
        fd.append("thumbnail", file);
        res = await fetch(url, { method: "PUT", body: fd });
      } else {
        res = await fetch(url, { method: "DELETE" });
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `Thumbnail update failed (${res.status})`);
      if (closedRef.current) return;
      toast.success(file ? "Cover image saved." : "Cover image removed.");
      if (onUpdated && data.post) onUpdated(data.post);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setThumbBusy(false);
    }
  }

  async function handleDelete() {
    // A delete may now wait on the external n8n deletion, so a second click
    // must never start a second request.
    if (deleting) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setDeleting(true);
    try {
      const res = await fetch(`/api/brands/${brandId}/published-posts/${post.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const text = await res.text();
        let msg;
        try { msg = JSON.parse(text).error; } catch { msg = `Delete failed with status ${res.status}`; }
        throw new Error(msg);
      }
      toast.success("Post deleted.");
      if (onDeleted) onDeleted(post.id);
      handleClose();
    } catch (err) {
      toast.error(err.message);
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  }

  function handlePrev() {
    setCarouselIdx((prev) => (prev > 0 ? prev - 1 : orderedMedia.length - 1));
  }

  function handleNext() {
    setCarouselIdx((prev) => (prev < orderedMedia.length - 1 ? prev + 1 : 0));
  }

  function handleAdaptCreated(createdPost, linkedInRetention, extra) {
    if (onCrossPlatformCreated) onCrossPlatformCreated(createdPost, linkedInRetention, extra);
    setShowAdapt(false);
    closedRef.current = true;
    onClose();
  }

  function handleClose() {
    closedRef.current = true;
    onClose();
  }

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

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 50,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
      onClick={(e) => { if (e.target === e.currentTarget) handleClose(); }}
    >
      {/* Backdrop */}
      <div
        onClick={onClose}
        style={{
          position: "absolute",
          inset: 0,
          background: "rgba(0,0,0,0.60)",
          backdropFilter: "blur(4px)",
        }}
      />

      {/* Modal card */}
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
        {/* ── Header ── */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: "12px 18px",
            borderBottom: "1px solid var(--sketch-line)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{
              fontFamily: "var(--font-display)",
              fontSize: 16,
              fontWeight: 700,
              textTransform: "uppercase",
              color: "var(--sketch-ink)",
              lineHeight: 1,
            }}>
              Published Post
            </span>
            {postIdShort && (
              <span style={{
                ...lbl,
                fontSize: 9,
                color: "var(--sketch-vermilion)",
              }}>
                {postIdShort}
              </span>
            )}
          </div>
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            {readOnly && (
              <span style={{ ...lbl, fontSize: 9 }}>View only</span>
            )}
            {!editing && !readOnly && (
              <>
                <button
                  type="button"
                  onClick={() => setShowAdapt(true)}
                  style={{
                    ...inkBtn,
                    borderColor: "#0A66C2",
                    color: "#0A66C2",
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ display: "inline-block", flexShrink: 0 }}>
                    <rect width="24" height="24" rx="4" fill="#0A66C2" />
                    <path d="M6.94 8.2H4.3V18h2.64V8.2zM5.62 4.3a1.53 1.53 0 1 0 0 3.06 1.53 1.53 0 0 0 0-3.06zM19.7 18v-5.36c0-2.86-1.53-4.19-3.57-4.19-1.64 0-2.37.9-2.78 1.54V8.2H10.7c.04.94 0 9.8 0 9.8h2.64v-5.47c0-.29.02-.58.1-.79.23-.58.76-1.18 1.65-1.18.16 0 1.13 0 1.13 1.18V18h2.48z" fill="#fff"/>
                  </svg>
                  Adapt for LinkedIn
                </button>
                <button
                  type="button"
                  onClick={handleEdit}
                  style={inkBtn}
                >
                  Edit
                </button>
                <button
                  type="button"
                  onClick={handleDelete}
                  disabled={deleting}
                  style={{
                    ...inkBtn,
                    color: "var(--sketch-vermilion)",
                    borderColor: "var(--sketch-vermilion)",
                  }}
                >
                  {deleting ? "Deleting\u2026" : confirmDelete ? "Confirm Delete" : "Delete"}
                </button>
              </>
            )}
            <button
              type="button"
        onClick={handleClose}
              style={{
                ...inkBtn,
                border: "none",
                fontSize: 14,
                padding: "2px 8px",
                lineHeight: 1,
              }}
            >
              &times;
            </button>
          </div>
        </div>

        {/* ── Media ── */}
        <div
          style={{
            position: "relative",
            background: "var(--sketch-paper-raw)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            minHeight: 280,
            maxHeight: 440,
            overflow: "hidden",
          }}
        >
          {currentMedia && currentMedia.mediaType === "VIDEO" ? (
            <video
              src={currentMedia.url}
              controls
              style={{
                width: "100%",
                height: "100%",
                maxHeight: 440,
                objectFit: "contain",
                display: "block",
              }}
            />
          ) : currentMedia ? (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src={currentMedia.url}
              alt={post.caption || "Post media"}
              style={{
                width: "100%",
                height: "100%",
                maxHeight: 440,
                objectFit: "contain",
                display: "block",
              }}
            />
          ) : (
            <div style={{ padding: 40, textAlign: "center", ...lbl }}>
              No media available
            </div>
          )}

          {/* Carousel navigation */}
          {isCarousel && orderedMedia.length > 1 && (
            <>
              <button
                type="button"
                onClick={handlePrev}
                style={{
                  position: "absolute",
                  left: 8,
                  top: "50%",
                  transform: "translateY(-50%)",
                  ...inkBtn,
                  border: "1px solid var(--sketch-line)",
                  background: "var(--sketch-paper-bright)",
                  padding: "4px 10px",
                  fontSize: 16,
                  lineHeight: 1,
                  opacity: 0.8,
                }}
              >
                &#8249;
              </button>
              <button
                type="button"
                onClick={handleNext}
                style={{
                  position: "absolute",
                  right: 8,
                  top: "50%",
                  transform: "translateY(-50%)",
                  ...inkBtn,
                  border: "1px solid var(--sketch-line)",
                  background: "var(--sketch-paper-bright)",
                  padding: "4px 10px",
                  fontSize: 16,
                  lineHeight: 1,
                  opacity: 0.8,
                }}
              >
                &#8250;
              </button>
              <div
                style={{
                  position: "absolute",
                  bottom: 8,
                  left: "50%",
                  transform: "translateX(-50%)",
                  display: "flex",
                  gap: 6,
                  ...lbl,
                  fontSize: 9,
                  color: "var(--sketch-ink)",
                  background: "var(--sketch-paper-bright)",
                  padding: "3px 10px",
                  border: "1px solid var(--sketch-line)",
                  opacity: 0.85,
                }}
              >
                {orderedMedia.map((_, i) => (
                  <button
                    key={i}
                    type="button"
                    onClick={() => setCarouselIdx(i)}
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: "50%",
                      border: "none",
                      background: i === carouselIdx ? "var(--sketch-ink)" : "var(--sketch-line)",
                      cursor: "pointer",
                      padding: 0,
                    }}
                  />
                ))}
              </div>
            </>
          )}
        </div>

        {/* ── Thumbnail / Cover (Instagram Reel / Video only; shown separately, never replaces the media).
             Static / Carousel use their first image as the preview; a legacy cover stored on one
             is left untouched in the data but not offered for editing here. ── */}
        {post.platform !== "LinkedIn" && !readOnly && postTypeSupportsCover(post.postType) && (
          <div style={{ padding: "12px 18px", borderBottom: "1px solid var(--sketch-line)" }}>
            <PostThumbnailField
              previewUrl={post.thumbnailUrl || null}
              caption={post.caption}
              recommended
              busy={thumbBusy}
              hint="JPG, PNG or WebP, up to 10 MB. Saved immediately; use Send to n8n to update an already-sent post."
              onPick={(file) => handleThumbnail(file)}
              onRemove={() => handleThumbnail(null)}
            />
          </div>
        )}

        {/* ── Info ── */}
        <div style={{ padding: "14px 18px", display: "flex", flexDirection: "column", gap: 14 }}>
          {editing ? (
            <>
              {String(editPlatform || "").trim().toLowerCase() === "instagram" && (
                <EditField label="Title (Optional)">
                  <input
                    type="text"
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    maxLength={200}
                    dir="auto"
                    style={fieldStyle}
                  />
                </EditField>
              )}
              <EditField label="Caption">
                <textarea
                  value={editCaption}
                  onChange={(e) => setEditCaption(e.target.value)}
                  rows={String(editPlatform || "").trim().toLowerCase() === "instagram" ? 8 : 3}
                  dir="auto"
                  style={fieldStyle}
                />
              </EditField>
              {String(editPlatform || "").trim().toLowerCase() === "instagram" && (
                <CaptionCheckPanel
                  brandId={brandId}
                  postId={post.id}
                  caption={editCaption}
                  onApply={setEditCaption}
                  disabled={saving}
                />
              )}
              <EditField label="Platform">
                <input
                  type="text"
                  value={editPlatform}
                  onChange={(e) => setEditPlatform(e.target.value)}
                  style={fieldStyle}
                />
              </EditField>
              <EditField label="Post Type">
                <select
                  value={editPostType}
                  onChange={(e) => setEditPostType(e.target.value)}
                  style={fieldStyle}
                >
                  <option value="static">Static</option>
                  <option value="carousel">Carousel</option>
                  <option value="reel">Reel / Video</option>
                </select>
              </EditField>
              <EditField label={`Scheduled Date · ${brandTimezoneLabel(brandTimezone)}`}>
                <input
                  type="datetime-local"
                  value={editScheduledDate}
                  onChange={(e) => setEditScheduledDate(e.target.value)}
                  disabled={scheduleUnavailable}
                  style={fieldStyle}
                />
                {scheduleUnavailable && (
                  <div role="status" style={{ ...lbl, fontSize: 9, marginTop: 4, textTransform: "none" }}>
                    {SCHEDULE_UNAVAILABLE_TEXT} — the saved time is kept. Reload to change it.
                  </div>
                )}
              </EditField>
              <EditField label="Notes">
                <textarea
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  rows={2}
                  style={fieldStyle}
                />
              </EditField>
              <EditField label="Status">
                <select
                  value={editStatus}
                  onChange={(e) => setEditStatus(e.target.value)}
                  style={fieldStyle}
                >
                  <option value="draft">Draft</option>
                  <option value="published">Published</option>
                  <option value="archived">Archived</option>
                </select>
              </EditField>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button
                  type="button"
                  onClick={handleCancelEdit}
                  disabled={saving}
                  style={{ ...inkBtn, opacity: saving ? 0.5 : 1 }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSave}
                  disabled={saving}
                  style={{
                    ...inkBtn,
                    borderColor: "var(--sketch-vermilion)",
                    background: "var(--sketch-vermilion)",
                    color: "var(--sketch-paper-bright)",
                    opacity: saving ? 0.5 : 1,
                  }}
                >
                  {saving ? "Saving\u2026" : "Save"}
                </button>
              </div>
            </>
          ) : (
            <>
              {/* Collaboration (Instagram only) */}
              {isInstagramPost && (post.isCollaboration || !readOnly) && (
                <div style={{ border: "1px solid var(--sketch-line)", padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    {post.isCollaboration ? (
                      <CollaborationBadge />
                    ) : (
                      <span style={lbl}>Collaboration</span>
                    )}
                    {!readOnly && !managingCollab && (
                      <button type="button" onClick={handleManageCollab} style={inkBtn}>
                        {post.isCollaboration ? "Change collaborator" : "Add collaborator brand"}
                      </button>
                    )}
                  </div>
                  {post.isCollaboration && (
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                      <PlainInfoField label="Primary Brand" value={post.primaryBrand?.name || "—"} />
                      <PlainInfoField
                        label={collaboratorBrands.length > 1 ? "Collaborating Brands" : "Collaborating Brand"}
                        value={collaboratorBrands.map((b) => b.name).join(", ")}
                      />
                    </div>
                  )}
                  {post.isCollaboration && (
                    <div style={{ ...lbl, fontSize: 9, textTransform: "none", letterSpacing: "0.02em", color: "var(--sketch-ink-soft)" }}>
                      Shown in every listed brand&apos;s Instagram grid. The Instagram collab invite itself is not automated.
                    </div>
                  )}
                  {managingCollab && (
                    <>
                      <CollaboratorBrandPicker
                        currentBrandId={post.brandId}
                        value={collabDraft}
                        onChange={setCollabDraft}
                        disabled={collabSaving}
                        knownBrands={collaboratorBrands}
                      />
                      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                        <button type="button" onClick={() => setManagingCollab(false)} disabled={collabSaving} style={inkBtn}>
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={handleSaveCollab}
                          disabled={collabSaving}
                          style={{ ...inkBtn, borderColor: "var(--sketch-vermilion)", color: "var(--sketch-vermilion)" }}
                        >
                          {collabSaving ? "Saving\u2026" : "Save collaborators"}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* Metadata rows */}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <InfoField label="Post Type" value={post.postType} />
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
              </div>

              {/* Title (Instagram, optional) */}
              {isInstagramPost && post.title && (
                <div>
                  <div style={{ ...lbl, marginBottom: 4 }}>Title</div>
                  <div dir="auto" style={{ fontSize: 14, fontWeight: 600 }}>{post.title}</div>
                </div>
              )}

              {/* Instagram post ID reported by n8n (read-only) */}
              {isInstagramPost && post.callback_post_id && (
                <div>
                  <div style={{ ...lbl, marginBottom: 4 }}>Instagram Post ID</div>
                  <div style={{ fontSize: 13, fontFamily: "monospace", wordBreak: "break-all" }}>
                    {post.callback_post_id}
                  </div>
                </div>
              )}

              {/* Caption */}
              {post.caption && (
                <div>
                  <div style={{ ...lbl, marginBottom: 4 }}>Caption</div>
                  <div style={{
                    fontFamily: "var(--font-mono-ink)",
                    fontSize: 11,
                    color: "var(--sketch-ink)",
                    lineHeight: 1.6,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    maxHeight: 120,
                    overflowY: "auto",
                  }}>
                    {post.caption}
                  </div>
                </div>
              )}
            </>
          )}

          {/* ── n8n JSON Payload ── */}
          <div style={{ borderTop: "1px solid var(--sketch-line)", paddingTop: 12 }}>
            <button
              type="button"
              onClick={() => {
                if (!showJson) setJsonOpenSeq((n) => n + 1);
                setShowJson((v) => !v);
              }}
              aria-expanded={showJson}
              aria-label="Toggle n8n JSON payload"
              style={{
                ...inkBtn,
                border: "none",
                width: "100%",
                justifyContent: "space-between",
                padding: 0,
              }}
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
                    wordBreak: "normal",
                    margin: 0,
                  }}
                >
                  {payloadStr}
                </pre>
                )}
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 10 }}>
                  <button
                    type="button"
                    onClick={handleCopyJson}
                    disabled={!payloadStr}
                    style={{
                      ...inkBtn,
                      borderColor: "var(--sketch-vermilion)",
                      color: "var(--sketch-vermilion)",
                    }}
                  >
                    {copied ? "Copied!" : "Copy JSON"}
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadJson}
                    disabled={!payloadStr}
                    style={inkBtn}
                  >
                    Download JSON
                  </button>
                  {!readOnly && (
                  <button
                    type="button"
                    onClick={() => handleSendToN8n(false)}
                    disabled={sending}
                    style={{
                      ...inkBtn,
                      borderColor: sending ? "var(--sketch-ink-soft)" : "var(--sketch-ink)",
                      color: sending ? "var(--sketch-ink-soft)" : "var(--sketch-ink-soft)",
                    }}
                  >
                    {sending ? "Sending\u2026" : "Send to n8n"}
                  </button>
                  )}
                </div>
                {!readOnly && promotionOpen && (
                  <PromotionConfirm onCancel={() => setPromotionOpen(false)} onConfirm={() => handleSendToN8n(true)} />
                )}
                {/* Collaborator-only (read-only) viewers never get Trial Send. */}
                {!readOnly && <TrialSendSection key={`${post.id}|${post.scheduledDate ?? ""}|${post.updatedAt ?? ""}`} brandId={brandId} postId={post.id} initialTrial={initialTrial} />}
              </div>
            )}
          </div>
        </div>
      </div>

      {showAdapt && (
        <CrossPlatformPostModal
          sourcePost={sched.schedule ? { ...post, schedule: sched.schedule } : post}
          sourcePlatform="Instagram"
          targetPlatform="LinkedIn"
          brandId={brandId}
          brandTimezone={brandTimezone}
          onCreated={handleAdaptCreated}
          onClose={() => setShowAdapt(false)}
        />
      )}
    </div>
  );
}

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

function InfoField({ label, value }) {
  if (value == null) return null;
  return (
    <div>
      <div style={{ ...lbl, marginBottom: 2 }}>{label}</div>
      <div style={{
        fontFamily: "var(--font-mono-ink)",
        fontSize: 11,
        color: "var(--sketch-ink)",
        textTransform: "capitalize",
      }}>
        {String(value)}
      </div>
    </div>
  );
}

// Like InfoField but without capitalisation (brand names keep their casing).
function PlainInfoField({ label, value }) {
  return (
    <div>
      <div style={{ ...lbl, marginBottom: 2 }}>{label}</div>
      <div style={{ fontFamily: "var(--font-mono-ink)", fontSize: 11, color: "var(--sketch-ink)" }}>
        {value}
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
