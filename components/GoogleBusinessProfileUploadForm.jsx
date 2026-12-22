"use client";

// Google Business Profile post upload: ONE landscape image (16:9 or 4:3), a
// caption, an optional schedule and the usual delivery mode. No title, post
// type, cover, collaborators or Instagram caption check. The browser checks the
// image early; the server (lib/gbp-image-validation.js) stays authoritative.

import { useState, useRef, useEffect } from "react";
import { toast } from "sonner";
import { brandTimezoneLabel } from "@/lib/timezone";
import { GBP_PLATFORM } from "@/lib/gbp-constants";
import {
  GBP_ACCEPT,
  classifyGbpFiles,
  judgeGbpDimensions,
  readImageDimensions,
} from "@/lib/gbp-client-image";
import { usePublishingMode, PublishingModeSelector, modeSubmitLabel } from "@/components/PublishingMode";
import { handleModeResult, appendPublishingMode } from "@/components/publishing-mode-submit";

const CLIENT_TIMEOUT = 660000;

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

/** multipart POST with upload progress (fetch cannot report it). */
function postWithProgress(url, body, { onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, text: xhr.responseText });
    xhr.onerror = () => reject(new Error("Network error. Check your connection and try again."));
    xhr.onabort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    signal?.addEventListener("abort", () => xhr.abort());
    xhr.send(body);
  });
}

export default function GoogleBusinessProfileUploadForm({ brandId, brandTimezone, onCreated, onCancel }) {
  const [caption, setCaption] = useState("");
  const [scheduledDate, setScheduledDate] = useState("");
  const [uploading, setUploading] = useState(false);
  // null until the file transfer actually starts (not while a Trial confirmation is open).
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState(null);

  // The chosen image: { file, url, status: "checking" | "valid" | "invalid", width, height, label, message }
  const [image, setImage] = useState(null);
  // A rejected pick (several files, wrong type) that never became `image`.
  const [pickError, setPickError] = useState(null);
  const [dragging, setDragging] = useState(false);

  const pm = usePublishingMode(brandId);
  const submittingRef = useRef(false);
  const inputRef = useRef(null);
  const urlRef = useRef(null);
  const pickSeq = useRef(0);

  useEffect(() => () => { if (urlRef.current) URL.revokeObjectURL(urlRef.current); }, []);

  function clearImage() {
    pickSeq.current += 1;
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
    setImage(null);
    if (inputRef.current) inputRef.current.value = "";
  }

  async function choose(files) {
    setError(null);
    const picked = classifyGbpFiles(files);
    if (picked.empty) return;
    if (picked.error) {
      // Keep any image that is already chosen; just explain the refusal.
      setPickError(picked.error);
      if (inputRef.current) inputRef.current.value = "";
      return;
    }
    setPickError(null);

    // Replacing: release the previous preview first.
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    const url = URL.createObjectURL(picked.file);
    urlRef.current = url;
    const seq = ++pickSeq.current;
    setImage({ file: picked.file, url, status: "checking" });

    try {
      const { width, height } = await readImageDimensions(url);
      if (seq !== pickSeq.current) return; // replaced or removed meanwhile
      const verdict = judgeGbpDimensions(width, height);
      setImage({
        file: picked.file, url, width, height,
        status: verdict.ok ? "valid" : "invalid",
        label: verdict.label,
        message: verdict.ok ? null : verdict.error,
      });
    } catch (err) {
      if (seq !== pickSeq.current) return;
      setImage({ file: picked.file, url, status: "invalid", message: err.message });
    }
  }

  function onDrop(e) {
    e.preventDefault();
    setDragging(false);
    if (uploading) return;
    choose(e.dataTransfer?.files);
  }

  const canSubmit = Boolean(image && image.status === "valid" && !uploading);

  async function handleSubmit(e) {
    e.preventDefault();
    if (submittingRef.current) return;
    setError(null);
    if (!brandId) { setError("Cannot upload because the Brand ID is missing."); return; }
    if (!image || image.status !== "valid") {
      setError(image?.message || "Choose a 16:9 or 4:3 image first.");
      return;
    }

    submittingRef.current = true;
    setUploading(true);
    setProgress(null);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CLIENT_TIMEOUT);

    try {
      const fd = new FormData();
      fd.append("files", image.file);
      fd.append("platform", GBP_PLATFORM);
      fd.append("postType", "static");
      fd.append("caption", caption);
      if (scheduledDate) fd.append("scheduledDate", scheduledDate); // wall-clock; the server uses the brand timezone

      const proceed = await appendPublishingMode(fd, pm, {
        brandId,
        summary: {
          platform: GBP_PLATFORM,
          postType: "Single image",
          schedule: scheduledDate ? `${scheduledDate.replace("T", " ")} · ${brandTimezoneLabel(brandTimezone)}` : "",
        },
      });
      if (!proceed.ok) {
        if (proceed.error) setError(proceed.error);
        return;
      }

      const res = await postWithProgress(`/api/brands/${brandId}/published-posts`, fd, {
        onProgress: setProgress,
        signal: controller.signal,
      });

      let data;
      try {
        data = JSON.parse(res.text);
      } catch {
        throw new Error(res.text
          ? `Upload failed (${res.status}): ${res.text.trim().startsWith("<") ? "the server returned an error page" : res.text.slice(0, 200)}`
          : `Upload failed (${res.status}): Empty response`);
      }
      if (!res.ok) {
        const failures = (data?.failures || []).map((f) => f.message);
        throw new Error([data?.error || `Upload failed (${res.status})`, ...failures].join(" "));
      }

      const createdPost = data.post || data;
      if (handleModeResult(data, { setError, onCreated, createdPost })) return;

      const webhookResult = data.webhookResult;
      const remoteResult = data.remoteResult;
      const remoteFailed = remoteResult == null || (remoteResult && remoteResult.success === false && !remoteResult.skipped);
      if (webhookResult?.success) {
        toast.success(remoteFailed ? "Post uploaded and sent to n8n, but remote media upload failed." : "Post uploaded and sent to n8n.");
      } else if (webhookResult?.success === false) {
        toast.success("Post uploaded, but n8n sending failed.");
        if (webhookResult.error) setError(webhookResult.error);
      } else if (remoteFailed) {
        toast.success("Post uploaded, but remote media upload failed.");
        setError(remoteResult?.error ? `Remote upload failed: ${remoteResult.error}` : "Remote media upload failed.");
      } else {
        toast.success("Post uploaded successfully.");
      }
      onCreated(createdPost);
    } catch (err) {
      if (err.name === "AbortError") {
        setError("Request timed out. The post may still be processing.");
        toast.error("Upload timed out.");
      } else {
        setError(err.message);
        toast.error(err.message);
      }
    } finally {
      clearTimeout(timeoutId);
      submittingRef.current = false;
      setUploading(false);
    }
  }

  const dropBorder = dragging ? "var(--sketch-ink)" : image?.status === "invalid" ? "var(--sketch-vermilion)" : "var(--sketch-line)";

  return (
    <form
      onSubmit={handleSubmit}
      data-testid="gbp-upload-form"
      style={{
        border: "1px solid var(--sketch-line)",
        background: "var(--sketch-paper-bright)",
        boxShadow: "2px 2px 0 rgba(28,24,18,0.10)",
        padding: "18px 20px",
        marginBottom: 16,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {/* Image */}
        <div>
          <div style={{ ...lbl, marginBottom: 4 }}>Image *</div>
          <input
            ref={inputRef}
            type="file"
            accept={GBP_ACCEPT}
            multiple
            hidden
            data-testid="gbp-file-input"
            onChange={(e) => choose(e.target.files)}
          />

          {!image ? (
            <div
              role="button"
              tabIndex={0}
              aria-label="Choose an image or drop it here"
              data-testid="gbp-dropzone"
              onClick={() => !uploading && inputRef.current?.click()}
              onKeyDown={(e) => {
                if ((e.key === "Enter" || e.key === " ") && !uploading) { e.preventDefault(); inputRef.current?.click(); }
              }}
              onDragEnter={(e) => { e.preventDefault(); setDragging(true); }}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              style={{
                border: `2px dashed ${dropBorder}`,
                background: dragging ? "var(--sketch-paper-raw)" : "transparent",
                padding: "28px 12px",
                textAlign: "center",
                cursor: "pointer",
              }}
            >
              <div style={{ fontFamily: "var(--font-mono-ink)", fontSize: 12, color: "var(--sketch-ink)", marginBottom: 6 }}>
                Drop one image here, or click to choose
              </div>
              <div style={{ ...lbl, fontSize: 9, textTransform: "none", letterSpacing: "0.04em" }}>
                JPEG, PNG or WebP · landscape 16:9 or 4:3 · one image only
              </div>
            </div>
          ) : (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={onDrop}
              style={{ border: `1px solid ${dropBorder}`, padding: 10, display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ background: "var(--sketch-paper-raw)", display: "flex", justifyContent: "center" }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={image.url}
                  alt="Selected image preview"
                  data-testid="gbp-preview"
                  style={{ maxWidth: "100%", maxHeight: 280, objectFit: "contain", display: "block" }}
                />
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontFamily: "var(--font-mono-ink)", fontSize: 11, color: "var(--sketch-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {image.file.name}
                  </div>
                  <div data-testid="gbp-dimensions" style={{ ...lbl, fontSize: 9, marginTop: 2 }}>
                    {image.status === "checking"
                      ? "Checking image\u2026"
                      : image.width
                        ? `${image.width} \u00D7 ${image.height}${image.status === "valid" ? ` \u00B7 ${image.label} \u2713` : ""}`
                        : null}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" onClick={() => inputRef.current?.click()} disabled={uploading} style={{ ...inkBtn, opacity: uploading ? 0.5 : 1 }}>
                    Replace
                  </button>
                  <button type="button" onClick={clearImage} disabled={uploading} style={{ ...inkBtn, opacity: uploading ? 0.5 : 1 }}>
                    Remove
                  </button>
                </div>
              </div>
            </div>
          )}

          {image?.status === "invalid" && (
            <div role="alert" data-testid="gbp-image-error" style={{ ...lbl, color: "var(--sketch-vermilion)", textTransform: "none", letterSpacing: "0.02em", marginTop: 6 }}>
              {image.message}
            </div>
          )}
          {pickError && (
            <div role="alert" data-testid="gbp-pick-error" style={{ ...lbl, color: "var(--sketch-vermilion)", textTransform: "none", letterSpacing: "0.02em", marginTop: 6 }}>
              {pickError}
            </div>
          )}
        </div>

        {/* Caption */}
        <div>
          <div style={{ ...lbl, marginBottom: 4 }}>Caption</div>
          <textarea
            value={caption}
            onChange={(e) => setCaption(e.target.value)}
            rows={5}
            dir="auto"
            data-testid="gbp-caption"
            style={{ ...fieldStyle, resize: "vertical" }}
          />
        </div>

        {/* Scheduled date */}
        <div>
          <div style={{ ...lbl, marginBottom: 4 }}>Scheduled Date (optional) · {brandTimezoneLabel(brandTimezone)}</div>
          <input
            type="datetime-local"
            value={scheduledDate}
            onChange={(e) => setScheduledDate(e.target.value)}
            data-testid="gbp-scheduled"
            style={fieldStyle}
          />
        </div>

        {/* Publishing mode (this post only) */}
        <PublishingModeSelector pm={pm} disabled={uploading} />

        {/* Progress */}
        {uploading && progress !== null && (
          <div data-testid="gbp-progress" role="status" aria-live="polite">
            <div style={{ height: 4, background: "var(--sketch-paper-raw)", border: "1px solid var(--sketch-line)" }}>
              <div style={{ height: "100%", width: `${progress}%`, background: "var(--sketch-ink)", transition: "width 120ms linear" }} />
            </div>
            <div style={{ ...lbl, fontSize: 9, marginTop: 4 }}>
              {progress < 100 ? `Uploading\u2026 ${progress}%` : "Uploaded \u00B7 processing media and delivery\u2026"}
            </div>
          </div>
        )}

        {/* Error */}
        {error && (
          <div role="alert" data-testid="gbp-form-error" style={{ ...lbl, color: "var(--sketch-vermilion)", fontSize: 10 }}>
            {error}
          </div>
        )}

        {/* Actions */}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button type="button" onClick={onCancel} disabled={uploading} style={{ ...inkBtn, opacity: uploading ? 0.5 : 1 }}>
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            data-testid="gbp-submit"
            style={{
              ...inkBtn,
              borderColor: "var(--sketch-vermilion)",
              background: "var(--sketch-vermilion)",
              color: "var(--sketch-paper-bright)",
              opacity: canSubmit ? 1 : 0.5,
              cursor: canSubmit ? "pointer" : "not-allowed",
            }}
          >
            {uploading ? "Uploading\u2026" : modeSubmitLabel(pm.mode, { production: "Upload Post", trial: "Upload & Run Trial", save_only: "Save Post" })}
          </button>
        </div>
      </div>
      {pm.dialog}
    </form>
  );
}
