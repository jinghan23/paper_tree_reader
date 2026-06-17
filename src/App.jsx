import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import "katex/dist/katex.min.css";

const EMPTY_STORE = { version: 1, sessions: [], activeSessionId: null };
const CARD_W = 270;
const CARD_H = 154;
const COLUMN_GAP = 330;
const ROW_GAP = 245;
const CANVAS_PAD_X = 42;
const CANVAS_PAD_Y = 36;
const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

export default function App() {
  const [store, setStore] = useState(EMPTY_STORE);
  const storeRef = useRef(EMPTY_STORE);
  const [config, setConfig] = useState(null);
  const [activeSessionId, setActiveSessionId] = useState(null);
  const [selectedNodeId, setSelectedNodeId] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [queueing, setQueueing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [pendingFollowupJobId, setPendingFollowupJobId] = useState(null);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState({
    title: "",
    paperSource: "",
    paperText: "",
  });
  const [batchSources, setBatchSources] = useState("");
  const [question, setQuestion] = useState("");

  const applyStore = useCallback((nextStore, options = {}) => {
    const normalized = normalizeStore(nextStore);
    const previousStore = storeRef.current || EMPTY_STORE;
    const shouldKeepPrevious =
      options.rejectEmptyRegression && previousStore.sessions.length > 0 && normalized.sessions.length === 0;
    const effectiveStore = shouldKeepPrevious ? previousStore : normalized;

    storeRef.current = effectiveStore;
    setStore(effectiveStore);
    setActiveSessionId((previous) => {
      if (options.preserveActive && effectiveStore.sessions.some((session) => session.id === previous)) {
        return previous;
      }

      if (effectiveStore.sessions.some((session) => session.id === effectiveStore.activeSessionId)) {
        return effectiveStore.activeSessionId;
      }

      return effectiveStore.sessions[0]?.id || null;
    });
  }, []);

  const refreshSessions = useCallback(
    async (options = {}) => {
      const loadedStore = await fetchJson(apiUrl("api/sessions"));
      applyStore(loadedStore, options);
      return loadedStore;
    },
    [applyStore],
  );

  const selectCompletedFollowup = useCallback(
    (nextJobs) => {
      if (!pendingFollowupJobId) return;

      const completedJob = nextJobs.find((job) => job.id === pendingFollowupJobId && job.status === "done" && job.nodeId);

      if (!completedJob) return;

      setActiveSessionId(completedJob.sessionId);
      setSelectedNodeId(completedJob.nodeId);
      setPendingFollowupJobId(null);
    },
    [pendingFollowupJobId],
  );

  useEffect(() => {
    let cancelled = false;

    Promise.all([fetchJson(apiUrl("api/sessions")), fetchJson(apiUrl("api/config")), fetchJson(apiUrl("api/jobs"))])
      .then(([loadedStore, loadedConfig, loadedJobs]) => {
        if (cancelled) return;
        applyStore(loadedStore);
        setConfig(loadedConfig);
        setJobs(loadedJobs.jobs || []);
      })
      .catch((loadError) => {
        if (!cancelled) {
          setError(loadError.message);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [applyStore]);

  useEffect(() => {
    const hasActiveJobs = jobs.some((job) => job.status === "queued" || job.status === "running");

    if (!hasActiveJobs) return undefined;

    const timer = setInterval(() => {
      Promise.all([fetchJson(apiUrl("api/sessions")), fetchJson(apiUrl("api/jobs"))])
        .then(([loadedStore, loadedJobs]) => {
          applyStore(loadedStore, { preserveActive: true, rejectEmptyRegression: true });
          const nextJobs = loadedJobs.jobs || [];
          setJobs(nextJobs);
          selectCompletedFollowup(nextJobs);
        })
        .catch((pollError) => {
          setError(pollError.message);
        });
    }, 2500);

    return () => clearInterval(timer);
  }, [applyStore, jobs, selectCompletedFollowup]);

  useEffect(() => {
    if (loading || store.sessions.length > 0) return undefined;

    const timer = setTimeout(() => {
      refreshSessions().catch((refreshError) => {
        setError(refreshError.message);
      });
    }, 350);

    return () => clearTimeout(timer);
  }, [loading, refreshSessions, store.sessions.length]);

  const activeSession = useMemo(() => {
    return store.sessions.find((session) => session.id === activeSessionId) || store.sessions[0] || null;
  }, [activeSessionId, store.sessions]);

  const resolvedSelectedNodeId = activeSession?.nodes[selectedNodeId]
    ? selectedNodeId
    : activeSession?.rootId || null;
  const selectedNode = activeSession?.nodes[resolvedSelectedNodeId] || null;
  const selectedPath = useMemo(() => {
    if (!activeSession || !selectedNode) return [];

    return getPathToNode(activeSession, selectedNode.id);
  }, [activeSession, selectedNode]);

  async function handleQueueSession(event) {
    event.preventDefault();
    setError("");
    setQueueing(true);

    try {
      const payload = await postJson(apiUrl("api/imports"), draft);
      setJobs(payload.jobs || []);
      await refreshSessions({ preserveActive: true, rejectEmptyRegression: true });
      setDraft({ title: "", paperSource: "", paperText: "" });
      setQuestion("");
    } catch (createError) {
      setError(createError.message);
    } finally {
      setQueueing(false);
    }
  }

  async function handleQueueBatch(event) {
    event.preventDefault();
    setError("");

    const items = batchSources
      .split(/\r?\n/)
      .map(parseBatchLine)
      .filter((item) => item.paperSource);

    if (items.length === 0) {
      setError("Add at least one source, arXiv id, URL, or title query.");
      return;
    }

    setQueueing(true);

    try {
      const payload = await postJson(apiUrl("api/imports"), { items });
      setJobs(payload.jobs || []);
      await refreshSessions({ preserveActive: true, rejectEmptyRegression: true });
      setBatchSources("");
    } catch (batchError) {
      setError(batchError.message);
    } finally {
      setQueueing(false);
    }
  }

  async function handleAsk(event) {
    event.preventDefault();

    if (!activeSession || !selectedNode) return;

    setError("");
    setAsking(true);

    try {
      const payload = await postJson(apiUrl(`api/sessions/${encodeURIComponent(activeSession.id)}/followups`), {
        parentId: selectedNode.id,
        question,
      });
      applyStore(payload.store, { preserveActive: true, rejectEmptyRegression: true });
      if (payload.jobs) setJobs(payload.jobs);
      if (payload.selectedNodeId) setSelectedNodeId(payload.selectedNodeId);
      if (payload.job?.type === "followup") setPendingFollowupJobId(payload.job.id);
      setQuestion("");
    } catch (askError) {
      setError(askError.message);
    } finally {
      setAsking(false);
    }
  }

  async function handleDeleteSession(sessionId) {
    if (!window.confirm("删除这个本地 session？")) return;

    setError("");

    try {
      const payload = await deleteJson(apiUrl(`api/sessions/${encodeURIComponent(sessionId)}`));
      applyStore(payload.store);
      setSelectedNodeId(payload.store.sessions[0]?.rootId || null);
    } catch (deleteError) {
      setError(deleteError.message);
    }
  }

  async function handleRenameSession(session) {
    const title = window.prompt("Session title", session.title || "");

    if (!title || title.trim() === session.title) return;

    setError("");

    try {
      const payload = await patchJson(apiUrl(`api/sessions/${encodeURIComponent(session.id)}`), { title });
      applyStore(payload.store, { preserveActive: true });
    } catch (renameError) {
      setError(renameError.message);
    }
  }

  if (loading) {
    return <div className="loading-screen">Loading paper tree reader...</div>;
  }

  return (
    <div className="app-shell">
      <aside className="session-panel">
        <div className="brand-block">
          <div>
            <h1>Paper Tree Reader</h1>
            <p>file-backed branch chat</p>
          </div>
          <ConfigPill config={config} />
        </div>

        <form className="new-session-form" onSubmit={handleQueueSession}>
          <div className="form-title">New Session</div>
          <label>
            <span>Title</span>
            <input
              value={draft.title}
              onChange={(event) => setDraft((previous) => ({ ...previous, title: event.target.value }))}
              placeholder="optional"
            />
          </label>
          <label>
            <span>Source or search</span>
            <input
              value={draft.paperSource}
              onChange={(event) => setDraft((previous) => ({ ...previous, paperSource: event.target.value }))}
              placeholder="/path/to/paper.pdf, https://..., arXiv id, or title search"
            />
          </label>
          <label>
            <span>Paper text</span>
            <textarea
              value={draft.paperText}
              onChange={(event) => setDraft((previous) => ({ ...previous, paperText: event.target.value }))}
              rows={7}
              placeholder="Paste abstract/full text here. If this is filled, it wins over path/URL."
            />
          </label>
          <button className="primary-button" disabled={queueing || (!draft.paperText.trim() && !draft.paperSource.trim())}>
            {queueing ? "Queueing..." : "Queue root job"}
          </button>
        </form>

        <form className="new-session-form" onSubmit={handleQueueBatch}>
          <div className="form-title">Batch Queue</div>
          <label>
            <span>One paper per line</span>
            <textarea
              value={batchSources}
              onChange={(event) => setBatchSources(event.target.value)}
              rows={5}
              placeholder={"arXiv id, URL, title query\nOptional: Title | source"}
            />
          </label>
          <button className="primary-button" disabled={queueing || !batchSources.trim()}>
            {queueing ? "Queueing..." : "Queue batch"}
          </button>
          <div className="hint-text">Search currently uses arXiv, not the GPT API.</div>
        </form>

        {error && <div className="error-box">{error}</div>}

        <JobList jobs={jobs} />

        <SessionList
          sessions={store.sessions}
          activeSessionId={activeSession?.id}
          onRefresh={() => refreshSessions({ preserveActive: true })}
          onSelect={(id) => {
            setActiveSessionId(id);
            setSelectedNodeId(store.sessions.find((session) => session.id === id)?.rootId || null);
          }}
          onDelete={handleDeleteSession}
          onRename={handleRenameSession}
        />
      </aside>

      <TreeCanvas session={activeSession} selectedNodeId={resolvedSelectedNodeId} onSelectNode={setSelectedNodeId} />

      <DetailPanel
        session={activeSession}
        node={selectedNode}
        path={selectedPath}
        question={question}
        asking={asking}
        onQuestionChange={setQuestion}
        onAsk={handleAsk}
        onRenameSession={handleRenameSession}
        onSelectNode={setSelectedNodeId}
      />
    </div>
  );
}

function ConfigPill({ config }) {
  if (!config) return <div className="config-pill muted">config...</div>;

  return (
    <div className={config.hasApiKey ? "config-pill" : "config-pill warning"} title={config.endpoint}>
      <span>{config.hasApiKey ? "API ready" : "No API key"}</span>
      <strong>{config.model}</strong>
    </div>
  );
}

function JobList({ jobs }) {
  const activeJobs = jobs.filter((job) => job.status === "queued" || job.status === "running" || job.status === "failed");

  if (activeJobs.length === 0) return null;

  return (
    <div className="job-list">
      <div className="list-header">
        <span>Work Queue</span>
        <strong>{activeJobs.length}</strong>
      </div>
      {activeJobs.slice(0, 8).map((job) => (
        <div key={job.id} className={`job-item ${job.status}`}>
          <span className="job-status">{job.status}</span>
          <span className="job-message">{job.error || job.message}</span>
        </div>
      ))}
    </div>
  );
}

function SessionList({ sessions, activeSessionId, onSelect, onDelete, onRename, onRefresh }) {
  return (
    <div className="session-list">
      <div className="list-header">
        <span>Sessions</span>
        <span className="list-header-actions">
          <button type="button" className="refresh-sessions" onClick={onRefresh} title="Refresh sessions">
            refresh
          </button>
          <strong>{sessions.length}</strong>
        </span>
      </div>

      {sessions.length === 0 && (
      <div className="empty-state">Create a session with pasted paper text, a local path, URL, arXiv id, or title search.</div>
      )}

      {sessions.map((session) => {
        const nodeCount = Object.keys(session.nodes || {}).length;

        return (
          <button
            key={session.id}
            className={session.id === activeSessionId ? "session-item active" : "session-item"}
            onClick={() => onSelect(session.id)}
          >
            <span className="session-title">{session.title}</span>
            <span className="session-meta">
              {nodeCount} nodes · {formatDate(session.updatedAt || session.createdAt)}
            </span>
            <span className="session-source">{session.sourceLabel || "local"}</span>
            <span
              className="rename-session"
              onClick={(event) => {
                event.stopPropagation();
                onRename(session);
              }}
              role="button"
              tabIndex={0}
              title="Rename session"
            >
              edit
            </span>
            <span
              className="delete-session"
              onClick={(event) => {
                event.stopPropagation();
                onDelete(session.id);
              }}
              role="button"
              tabIndex={0}
              title="Delete session"
            >
              x
            </span>
          </button>
        );
      })}
    </div>
  );
}

function TreeCanvas({ session, selectedNodeId, onSelectNode }) {
  const layout = useMemo(() => (session ? buildTreeLayout(session) : null), [session]);

  if (!session || !layout) {
    return (
      <main className="tree-pane blank">
        <div className="blank-copy">
          <h2>No paper yet</h2>
          <p>Start a local session from the left panel.</p>
        </div>
      </main>
    );
  }

  return (
    <main className="tree-pane">
      <div className="tree-toolbar">
        <div>
          <strong>{session.title}</strong>
          <span>{session.sourceLabel}</span>
        </div>
        <div>
          {Object.keys(session.nodes).length} nodes · saved locally in <code>data/paper-reader.json</code>
        </div>
      </div>

      <div className="tree-scroll">
        <div className="tree-canvas" style={{ width: layout.width, height: layout.height }}>
          <svg className="edge-layer" width={layout.width} height={layout.height}>
            {layout.edges.map((edge) => (
              <path key={edge.id} d={edge.path} className="tree-edge" />
            ))}
          </svg>

          {layout.items.map(({ node, x, y, childCount }) => (
            <button
              key={node.id}
              className={[
                "tree-node",
                node.kind === "root" ? "root" : "",
                node.id === selectedNodeId ? "selected" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              style={{ left: x, top: y }}
              onClick={() => onSelectNode(node.id)}
            >
              <span className="node-kind">{node.kind === "root" ? "Root" : "Branch"}</span>
              <strong>{node.label}</strong>
              <span className="node-question">{node.kind === "root" ? "paper summary" : node.question}</span>
              <span className="node-footer">
                {childCount} replies · {formatDate(node.createdAt)}
              </span>
            </button>
          ))}
        </div>
      </div>
    </main>
  );
}

function DetailPanel({ session, node, path, question, asking, onQuestionChange, onAsk, onRenameSession, onSelectNode }) {
  if (!session || !node) {
    return (
      <aside className="detail-panel">
        <div className="empty-state">Select or create a node.</div>
      </aside>
    );
  }

  return (
    <aside className="detail-panel">
      <div className="detail-heading">
        <span>{node.kind === "root" ? "Root Node" : "Branch Node"}</span>
        <div className="session-heading-line">
          <strong>{session.title}</strong>
          <button onClick={() => onRenameSession(session)}>Rename</button>
        </div>
        <h2>{node.label}</h2>
        <p>{formatDate(node.createdAt)} · {node.model}</p>
      </div>

      <div className="trail">
        {path.map((pathNode, index) => (
          <button key={pathNode.id} onClick={() => onSelectNode(pathNode.id)}>
            {index + 1}. {pathNode.kind === "root" ? "Root" : truncate(pathNode.question, 24)}
          </button>
        ))}
      </div>

      <div className="answer-block">
        {node.kind !== "root" && (
          <div className="question-block">
            <span>Question</span>
            <p>{node.question}</p>
          </div>
        )}
        <span>Answer</span>
        <MarkdownBlock>{node.answer}</MarkdownBlock>
      </div>

      {session.paperStats && (
        <div className="paper-stats">
          paper chars: {session.paperStats.storedChars.toLocaleString()} stored /{" "}
          {session.paperStats.promptChars.toLocaleString()} sent
        </div>
      )}

      <form className="ask-form" onSubmit={onAsk}>
        <label>
          <span>Ask from this node</span>
          <textarea
            value={question}
            onChange={(event) => onQuestionChange(event.target.value)}
            rows={4}
            placeholder={
              node.kind === "root"
                ? "A question here becomes a new horizontal branch under root."
                : "A question here continues only this branch history."
            }
          />
        </label>
        <button className="primary-button" disabled={asking || !question.trim()}>
          {asking ? "Queueing..." : "Add branch reply"}
        </button>
      </form>
    </aside>
  );
}

function MarkdownBlock({ children }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}>
        {normalizeMathDelimiters(children)}
      </ReactMarkdown>
    </div>
  );
}

function buildTreeLayout(session) {
  const nodes = session.nodes || {};
  const root = nodes[session.rootId];

  if (!root) return null;

  const children = {};

  Object.values(nodes).forEach((node) => {
    if (!children[node.id]) children[node.id] = [];
    if (node.parentId && nodes[node.parentId]) {
      if (!children[node.parentId]) children[node.parentId] = [];
      children[node.parentId].push(node.id);
    }
  });

  Object.values(children).forEach((ids) => {
    ids.sort((a, b) => String(nodes[a].createdAt).localeCompare(String(nodes[b].createdAt)));
  });

  const positions = {};
  let leafCursor = 0;
  let maxDepth = 0;

  function walk(id, depth) {
    const childIds = children[id] || [];
    maxDepth = Math.max(maxDepth, depth);

    if (childIds.length === 0) {
      const x = leafCursor * COLUMN_GAP;
      positions[id] = { x, y: depth * ROW_GAP, depth };
      leafCursor += 1;
      return x;
    }

    const childXs = childIds.map((childId) => walk(childId, depth + 1));
    const x = (childXs[0] + childXs[childXs.length - 1]) / 2;
    positions[id] = { x, y: depth * ROW_GAP, depth };
    return x;
  }

  walk(root.id, 0);

  const items = Object.values(nodes).map((node) => ({
    node,
    x: positions[node.id].x + CANVAS_PAD_X,
    y: positions[node.id].y + CANVAS_PAD_Y,
    childCount: (children[node.id] || []).length,
  }));
  const edges = Object.values(nodes)
    .filter((node) => node.parentId && positions[node.parentId])
    .map((node) => {
      const from = positions[node.parentId];
      const to = positions[node.id];
      const sx = from.x + CANVAS_PAD_X + CARD_W / 2;
      const sy = from.y + CANVAS_PAD_Y + CARD_H;
      const ex = to.x + CANVAS_PAD_X + CARD_W / 2;
      const ey = to.y + CANVAS_PAD_Y;
      const midY = sy + (ey - sy) / 2;

      return {
        id: `${node.parentId}-${node.id}`,
        path: `M ${sx} ${sy} C ${sx} ${midY}, ${ex} ${midY}, ${ex} ${ey}`,
      };
    });

  return {
    items,
    edges,
    width: Math.max(980, Math.max(1, leafCursor) * COLUMN_GAP + CARD_W + CANVAS_PAD_X * 2),
    height: Math.max(720, (maxDepth + 1) * ROW_GAP + CARD_H + CANVAS_PAD_Y * 2),
  };
}

function getPathToNode(session, nodeId) {
  const nodes = session.nodes || {};
  const path = [];
  const seen = new Set();
  let cursor = nodes[nodeId];

  while (cursor && !seen.has(cursor.id)) {
    path.unshift(cursor);
    seen.add(cursor.id);
    cursor = cursor.parentId ? nodes[cursor.parentId] : null;
  }

  return path;
}

async function fetchJson(url) {
  const response = await fetch(url);

  return parseResponse(response);
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  return parseResponse(response);
}

async function patchJson(url, body) {
  const response = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  return parseResponse(response);
}

async function deleteJson(url) {
  const response = await fetch(url, { method: "DELETE" });

  return parseResponse(response);
}

async function parseResponse(response) {
  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(payload.error || `Request failed with ${response.status}`);
  }

  return payload;
}

function formatDate(value) {
  if (!value) return "unknown";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return value;

  return dateFormatter.format(date);
}

function truncate(value, maxLength) {
  const text = String(value || "").replace(/\s+/g, " ").trim();

  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function parseBatchLine(line) {
  const trimmed = line.trim();

  if (!trimmed) return { title: "", paperSource: "" };

  const pipeIndex = trimmed.indexOf("|");

  if (pipeIndex > 0) {
    return {
      title: trimmed.slice(0, pipeIndex).trim(),
      paperSource: trimmed.slice(pipeIndex + 1).trim(),
    };
  }

  return { title: "", paperSource: trimmed };
}

function normalizeStore(store) {
  if (!store || !Array.isArray(store.sessions)) return EMPTY_STORE;

  return {
    ...store,
    sessions: store.sessions,
    activeSessionId: store.activeSessionId || null,
  };
}

function apiUrl(path) {
  return new URL(String(path).replace(/^\/+/, ""), window.location.href).toString();
}

function normalizeMathDelimiters(value) {
  return String(value || "")
    .replace(/\\\[/g, "$$")
    .replace(/\\\]/g, "$$")
    .replace(/\\\(/g, "$")
    .replace(/\\\)/g, "$");
}
