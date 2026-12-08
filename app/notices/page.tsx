"use client";

/**
 * Every notice on the IMS board, in one list.
 *
 * The board is public data, so this page shows all of it: a title search, a
 * branch/department picker, and one row per circular that opens the original
 * PDF through the proxy. The picker's value lives in the shared notice store,
 * so it survives a reload like the read state does.
 */

import { useMemo, useState } from "react";
import { AlertTriangle, Bell, ExternalLink, Filter, RefreshCw, Search, SearchX } from "lucide-react";
import HubShell from "../app-shell";
import { OfflineBanner, Skeleton, useOnlineStatus } from "../ui";
import {
  exactNoticeDate,
  refreshNotices,
  relativeNoticeDate,
  setNoticeFilter,
  useNoticeStore,
  type Notice,
} from "../../lib/notices-client";

const IMS_BOARD = "https://www.imsnsit.org/imsnsit/notifications.php";

export default function NoticesPage() {
  return (
    <HubShell>
      <NoticesBody />
    </HubShell>
  );
}

function NoticesBody() {
  const store = useNoticeStore();
  const online = useOnlineStatus();
  const [query, setQuery] = useState("");
  const [retrying, setRetrying] = useState(false);

  const notices = store.payload?.notices ?? [];
  const branch = store.filter.department;

  // Branches come from the board itself; a saved branch that is no longer listed
  // stays selectable so the filter never silently resets.
  const branches = useMemo(() => {
    const found = new Set<string>();
    for (const notice of notices) if (notice.department) found.add(notice.department);
    return [...found].sort((a, b) => a.localeCompare(b));
  }, [notices]);
  const branchOptions = branch !== "All" && !branches.includes(branch) ? [branch, ...branches] : branches;

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return [...notices]
      .sort((a, b) => b.isoDate.localeCompare(a.isoDate))
      .filter((notice) => branch === "All" || notice.department === branch)
      .filter(
        (notice) =>
          !needle ||
          `${notice.title} ${notice.department} ${notice.publishedBy}`.toLowerCase().includes(needle),
      );
  }, [notices, query, branch]);

  const filtered = Boolean(query.trim()) || branch !== "All";

  async function retry() {
    if (retrying) return;
    setRetrying(true);
    try {
      await refreshNotices();
    } finally {
      setRetrying(false);
    }
  }

  function clearFilters() {
    setQuery("");
    setNoticeFilter({ department: "All" });
  }

  return (
    <div className="ntShell">
      <header className="ntHeader">
        <div>
          <small className="panelKicker">Circulars &amp; orders</small>
          <h1>Notices</h1>
          <p>Every circular on the IMS board. Search by title, or pick your branch to see only its notices.</p>
        </div>
        {store.payload && (
          <div className="ntHeaderSide">
            <span className="ntUpdated" title={new Date(store.payload.fetchedAt).toLocaleString("en-IN")}>
              Updated {relativeNoticeDate(new Date(store.payload.fetchedAt).toISOString().slice(0, 10))}
            </span>
          </div>
        )}
      </header>

      {(store.usingCache || !online) && store.payload && (
        <OfflineBanner lastSynced={store.payload.fetchedAt} onRetry={retry} retrying={retrying} />
      )}

      <div className="ntFilters">
        <label className="ntSearch">
          <Search size={17} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search notices"
            type="search"
            aria-label="Search notices by title, branch or publisher"
            enterKeyHint="search"
          />
          {query && (
            <button type="button" onClick={() => setQuery("")} aria-label="Clear search">
              ×
            </button>
          )}
        </label>

        <label className="ntSelect">
          <Filter size={16} aria-hidden="true" />
          <select
            value={branch}
            onChange={(event) => setNoticeFilter({ department: event.target.value })}
            aria-label="Show notices from one branch or department"
          >
            <option value="All">All branches</option>
            {branchOptions.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {store.error && !store.payload ? (
        <div className="ntState" role="alert">
          <AlertTriangle size={28} aria-hidden="true" />
          <h2>Could not load the notices</h2>
          <p>{store.error}</p>
          <button className="ntPrimary" type="button" onClick={retry} disabled={retrying}>
            <RefreshCw size={14} className={retrying ? "attSpinIcon" : ""} />
            {retrying ? "Retrying…" : "Try again"}
          </button>
        </div>
      ) : !store.payload ? (
        <div className="hubCard ntPanel">
          <Skeleton rows={6} />
        </div>
      ) : visible.length === 0 ? (
        <div className="ntState">
          {filtered ? <SearchX size={30} aria-hidden="true" /> : <Bell size={30} aria-hidden="true" />}
          <h2>{filtered ? "No notices match" : "No notices on the board"}</h2>
          <p>
            {filtered
              ? "Try a different word, another branch, or clear the filters."
              : "New circulars will appear here as soon as IMS publishes them."}
          </p>
          {filtered && (
            <button className="ntPrimary" type="button" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <div className="ntList">
          {visible.map((notice) => (
            <NoticeRow key={`${notice.isoDate}-${notice.title}`} notice={notice} />
          ))}
        </div>
      )}

      {visible.length > 0 && (
        <p className="ntFootNote">
          <Bell size={13} aria-hidden="true" />
          {filtered ? `${visible.length} of ${notices.length} notices` : `All ${notices.length} notices`}
          <span aria-hidden="true">·</span>
          <a href={IMS_BOARD} target="_blank" rel="noopener noreferrer">
            Full IMS board <ExternalLink size={12} aria-hidden="true" />
          </a>
        </p>
      )}
    </div>
  );
}

function NoticeRow({ notice }: { notice: Notice }) {
  return (
    <article className="ntRow">
      <a
        className="ntRowMain"
        href={notice.href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Open PDF: ${notice.title}`}
      >
        <span className="ntRowText">
          <span className="ntRowTop">
            <span className="ntTitle">{notice.title}</span>
          </span>
          <span className="ntRowMeta">
            {notice.department && <span className="ntDept">{notice.department}</span>}
            <time dateTime={notice.isoDate}>{exactNoticeDate(notice.isoDate)}</time>
          </span>
        </span>
        <ExternalLink size={16} className="ntChev" aria-hidden="true" />
      </a>
    </article>
  );
}
