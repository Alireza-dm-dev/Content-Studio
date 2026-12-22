"use client";

// Workspace section for Google Business Profile posts: upload form, a grid of
// the brand's GBP posts (fetched with ?platform=Google%20Business%20Profile only)
// and a dedicated detail modal. Same look as the Instagram section; none of its
// Instagram-only features (comments, collaboration, cover, adaptation).

import { useState, useEffect, useRef } from "react";
import { CheckCircle, Store } from "lucide-react";
import GoogleBusinessProfileUploadForm from "@/components/GoogleBusinessProfileUploadForm";
import GoogleBusinessProfilePostModal from "@/components/GoogleBusinessProfilePostModal";
import { SectionLabel } from "@/components/content-report/SectionLabel";
import { DeliveryModeBadge } from "@/components/DeliveryMode";
import { getSavedPostFooterState } from "@/lib/published-post-footer";
import { sortPublishedPosts } from "@/lib/published-post-order";
import { GBP_PLATFORM } from "@/lib/gbp-constants";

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

const LIST_URL = (brandId) =>
  `/api/brands/${brandId}/published-posts?platform=${encodeURIComponent(GBP_PLATFORM)}`;

/** The brand's GBP posts only. Throws with a readable message on failure. */
async function fetchGbpPosts(brandId) {
  const res = await fetch(LIST_URL(brandId));
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `Could not load posts (${res.status})`);
  // Defence in depth: this section only ever shows Google Business Profile posts.
  return sortPublishedPosts((Array.isArray(data) ? data : []).filter((p) => p.platform === GBP_PLATFORM));
}

function formatPostIdShort(postNumber) {
  if (postNumber == null) return null;
  return `P-${String(postNumber).padStart(3, "0")}`;
}

function MediaPlaceholder() {
  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "repeating-linear-gradient(45deg, var(--sketch-paper-raw) 0 6px, var(--sketch-paper-bright) 6px 12px)",
      }}
    >
      <span style={{ ...lbl, fontSize: 9 }}>No preview</span>
    </div>
  );
}

const STATUS_LABEL = { draft: "Draft", published: "Published", archived: "Archived" };

function GridCard({ post, onClick }) {
  const media = post.media?.[0];
  const postId = formatPostIdShort(post.postNumber);
  const footer = getSavedPostFooterState(post);
  const [failedSrc, setFailedSrc] = useState(null);
  const src = media?.mediaType === "IMAGE" ? media.url : null;
  const showImage = src && failedSrc !== src;
  const status = String(post.status || "draft").toLowerCase();

  return (
    <div
      role="button"
      tabIndex={0}
      data-testid="gbp-card"
      aria-label={`Open Google Business Profile post ${postId || ""}`}
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick(); } }}
      style={{
        border: "1px solid var(--sketch-line)",
        background: "var(--sketch-paper-bright)",
        cursor: "pointer",
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
      }}
    >
      <div style={{ position: "relative", width: "100%", aspectRatio: "4 / 3", overflow: "hidden", background: "var(--sketch-paper-raw)" }}>
        {showImage ? (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img
            src={src}
            alt={post.caption || "Google Business Profile post image"}
            onError={() => setFailedSrc(src)}
            style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
          />
        ) : (
          <MediaPlaceholder />
        )}

        <span
          data-testid="gbp-card-status"
          style={{
            ...lbl,
            fontSize: 8,
            position: "absolute",
            top: 6,
            left: 6,
            padding: "2px 6px",
            background: "var(--sketch-paper-bright)",
            border: "1px solid var(--sketch-line)",
            color: status === "published" ? "var(--sketch-ink)" : "var(--sketch-ink-soft)",
          }}
        >
          {STATUS_LABEL[status] || status}
        </span>
        <DeliveryModeBadge mode={post.deliveryMode} style={{ position: "absolute", top: 6, right: 6 }} />

        <div
          style={{
            position: "absolute",
            bottom: 0,
            left: 0,
            right: 0,
            background: "rgba(28,24,18,0.55)",
            padding: "4px 8px",
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          {postId && (
            <span style={{ fontFamily: "var(--font-mono-ink)", fontSize: 8, color: "var(--sketch-paper-bright)", flexShrink: 0 }}>{postId}</span>
          )}
          <span
            aria-label={footer.ariaLabel}
            data-testid="gbp-card-schedule"
            style={{
              fontFamily: "var(--font-mono-ink)",
              fontSize: 8,
              color: "var(--sketch-paper-bright)",
              opacity: 0.9,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              flex: "1 1 auto",
              minWidth: 0,
              display: "flex",
              alignItems: "center",
              gap: 3,
            }}
          >
            {footer.type === "posted" && <CheckCircle size={10} aria-hidden="true" />}
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{footer.label}</span>
          </span>
        </div>
      </div>

      <div
        data-testid="gbp-card-caption"
        dir="auto"
        style={{
          padding: "6px 8px",
          fontFamily: "var(--font-mono-ink)",
          fontSize: 10,
          lineHeight: 1.5,
          color: post.caption ? "var(--sketch-ink)" : "var(--sketch-ink-faint)",
          display: "-webkit-box",
          WebkitLineClamp: 2,
          WebkitBoxOrient: "vertical",
          overflow: "hidden",
          wordBreak: "break-word",
          minHeight: "3em",
        }}
      >
        {post.caption || "No caption"}
      </div>
    </div>
  );
}

export default function GoogleBusinessProfileSection({ brand }) {
  const [posts, setPosts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  // Trial result of a Trial-mode upload, shown once in that post's detail modal.
  const [trialHandoff, setTrialHandoff] = useState(null);
  const reqSeq = useRef(0);

  // Initial load (state is only set in the promise callbacks).
  useEffect(() => {
    const seq = ++reqSeq.current;
    fetchGbpPosts(brand.id)
      .then((list) => { if (seq === reqSeq.current) { setPosts(list); setLoadError(null); } })
      .catch((err) => { if (seq === reqSeq.current) setLoadError(err.message || "Could not load posts."); })
      .finally(() => { if (seq === reqSeq.current) setLoading(false); });
  }, [brand.id]);

  // Refresh from the server after an upload, an edit, a send or a delete.
  function reload() {
    const seq = ++reqSeq.current;
    fetchGbpPosts(brand.id)
      .then((list) => { if (seq === reqSeq.current) { setPosts(list); setLoadError(null); } })
      .catch((err) => { if (seq === reqSeq.current) setLoadError(err.message || "Could not load posts."); });
  }

  const selectedPost = posts.find((p) => p.id === selectedId) || null;

  function handleCreated(newPost, extra) {
    setPosts((prev) => sortPublishedPosts([newPost, ...prev.filter((p) => p.id !== newPost.id)]));
    setShowForm(false);
    if (extra?.publishingMode === "trial") {
      setTrialHandoff({ postId: newPost.id, trial: extra.trial ?? null });
      setSelectedId(newPost.id);
    }
    reload(); // refresh from the server
  }

  function handleUpdated(updated) {
    setPosts((prev) => sortPublishedPosts(prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p))));
    setTrialHandoff(null); // an edit or send makes the upload's trial result stale
    reload();
  }

  function handleDeleted(deletedId) {
    setPosts((prev) => prev.filter((p) => p.id !== deletedId));
    setSelectedId(null);
    reload();
  }

  return (
    <section style={{ marginTop: 36 }} data-testid="gbp-section">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <Store size={22} strokeWidth={1.5} aria-hidden="true" style={{ flexShrink: 0, color: "var(--sketch-ink)" }} />
          <SectionLabel meta={`${posts.length} total`}>Google Business Profile</SectionLabel>
        </div>
        {!showForm && (
          <button
            onClick={() => setShowForm(true)}
            data-testid="gbp-open-form"
            style={{ ...inkBtn, borderColor: "var(--sketch-vermilion)", background: "var(--sketch-vermilion)", color: "var(--sketch-paper-bright)" }}
          >
            + Upload Post
          </button>
        )}
      </div>

      <div style={{ ...lbl, marginBottom: 16, lineHeight: 1.5 }}>
        One landscape image (16:9 or 4:3) with a caption, for Google Business Profile.
      </div>

      {showForm && (
        <GoogleBusinessProfileUploadForm
          brandId={brand.id}
          brandTimezone={brand.timezone}
          onCreated={handleCreated}
          onCancel={() => setShowForm(false)}
        />
      )}

      {loading && <div style={{ padding: "24px 0", textAlign: "center", ...lbl }}>Loading posts{"\u2026"}</div>}

      {!loading && loadError && (
        <div role="alert" style={{ ...lbl, color: "var(--sketch-vermilion)", marginBottom: 12, display: "flex", gap: 10, alignItems: "center" }}>
          {loadError}
          <button type="button" onClick={reload} style={inkBtn}>Retry</button>
        </div>
      )}

      {!loading && !loadError && posts.length === 0 && !showForm && (
        <div style={{ border: "2px dashed var(--sketch-line)", padding: "40px 0", textAlign: "center" }} data-testid="gbp-empty">
          <div style={{ fontFamily: "var(--font-mono-ink)", fontSize: 12, fontWeight: 500, color: "var(--sketch-ink-faint)", marginBottom: 6 }}>
            No Google Business Profile posts yet
          </div>
          <div style={{ fontFamily: "var(--font-serif)", fontStyle: "italic", fontSize: 13, color: "var(--sketch-ink-faint)", marginBottom: 16 }}>
            Upload a 16:9 or 4:3 image with a caption.
          </div>
          <button onClick={() => setShowForm(true)} style={{ ...inkBtn, borderColor: "var(--sketch-vermilion)", color: "var(--sketch-vermilion)" }}>
            Upload First Post
          </button>
        </div>
      )}

      {posts.length > 0 && (
        <div
          data-testid="gbp-grid"
          style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 6 }}
        >
          {posts.map((post) => (
            <GridCard
              key={post.id}
              post={post}
              onClick={() => { setTrialHandoff(null); setSelectedId(post.id); }}
            />
          ))}
        </div>
      )}

      {selectedPost && (
        <GoogleBusinessProfilePostModal
          post={selectedPost}
          brandId={brand.id}
          brandTimezone={brand.timezone}
          initialTrial={trialHandoff?.postId === selectedPost.id ? trialHandoff.trial : null}
          onClose={() => { setSelectedId(null); setTrialHandoff(null); }}
          onUpdated={handleUpdated}
          onDeleted={handleDeleted}
        />
      )}
    </section>
  );
}
