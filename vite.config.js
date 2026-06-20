import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { XMLParser } from "fast-xml-parser";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.resolve(__dirname, "data/paper-reader.json");
const PAPER_TEXT_DIR = path.resolve(__dirname, "data/papers");
const TMP_DIR = path.resolve(__dirname, "data/tmp");
const DEFAULT_API_VERSION = "2024-03-01-preview";
const MAX_PROMPT_PAPER_CHARS = 100_000;
const MAX_STORED_PAPER_CHARS = 240_000;
const ROOT_MAX_TOKENS = 16_000;
const FOLLOWUP_MAX_TOKENS = 16_000;
const RETRY_MAX_TOKENS = 16_000;
const MODEL_TIMEOUT_MS = 240_000;
const MODEL_RETRY_ATTEMPTS = 3;
const MODEL_RETRY_BASE_DELAY_MS = 1_500;
const TRANSIENT_MODEL_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const SOURCE_TIMEOUT_MS = 90_000;
const ARXIV_API_URL = "https://export.arxiv.org/api/query";
const ARXIV_PDF_BASE = "https://arxiv.org/pdf";

const execFileAsync = promisify(execFile);
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
});
const importJobs = new Map();
const importQueue = [];
let importWorkerRunning = false;

function paperReaderServer() {
  return {
    name: "paper-reader-server",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!getApiPathname(req.url)) {
          next();
          return;
        }

        void handleApiRequest(req, res, next).catch((error) => {
          console.error(error);
          sendJson(res, 500, { error: error.message || "Unexpected server error" });
        });
      });
    },
  };
}

async function handleApiRequest(req, res, next) {
  const pathname = getApiPathname(req.url);

  if (pathname === "/api/config" && req.method === "GET") {
    const config = getModelConfig();
    sendJson(res, 200, {
      model: config.model,
      apiVersion: config.apiVersion,
      endpoint: redactEndpoint(config.endpoint),
      hasApiKey: Boolean(config.apiKey),
    });
    return;
  }

  if (pathname === "/api/sessions" && req.method === "GET") {
    const store = await readStore();

    if (store.sessions.some((session) => session.paperText)) {
      await writeStore(store);
    }

    sendJson(res, 200, toClientStore(store));
    return;
  }

  if (pathname === "/api/sessions" && req.method === "POST") {
    const body = await readJson(req);
    const store = await readStore();
    const { session, selectedNodeId } = await createSession(body);

    store.sessions = [session, ...store.sessions.filter((item) => item.id !== session.id)];
    store.activeSessionId = session.id;
    await writeStore(store);
    sendJson(res, 201, { store: toClientStore(store), session: toClientSession(session), selectedNodeId });
    return;
  }

  if (pathname === "/api/imports" && req.method === "POST") {
    const body = await readJson(req);
    const items = normalizeImportItems(body);

    if (items.length === 0) {
      sendJson(res, 400, { error: "Provide at least one paper source or pasted paper text." });
      return;
    }

    const jobs = items.map(enqueueImportJob);
    startImportWorker();
    sendJson(res, 202, {
      store: toClientStore(await readStore()),
      jobs: getImportJobs(),
      queued: jobs.length,
    });
    return;
  }

  if (pathname === "/api/jobs" && req.method === "GET") {
    sendJson(res, 200, { jobs: getImportJobs() });
    return;
  }

  const followupMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/followups$/);

  if (followupMatch && req.method === "POST") {
    const sessionId = decodeURIComponent(followupMatch[1]);
    const body = await readJson(req);
    const store = await readStore();
    const session = store.sessions.find((item) => item.id === sessionId);
    const parentId = typeof body.parentId === "string" && body.parentId ? body.parentId : session?.rootId;
    const question = String(body.question || "").trim();

    if (!session) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }

    if (!session.nodes[parentId]) {
      sendJson(res, 400, { error: "Parent node not found." });
      return;
    }

    if (!question) {
      sendJson(res, 400, { error: "Question is required." });
      return;
    }

    const existingNode = findExistingFollowup(session, parentId, question);

    if (existingNode) {
      store.activeSessionId = sessionId;
      sendJson(res, 200, {
        store: toClientStore(store),
        session: toClientSession(session),
        node: existingNode,
        selectedNodeId: existingNode.id,
        duplicate: true,
      });
      return;
    }

    const job = enqueueFollowupJob({ sessionId, parentId, question, sessionTitle: session.title });
    startImportWorker();
    store.activeSessionId = sessionId;
    sendJson(res, 202, { store: toClientStore(store), jobs: getImportJobs(), queued: 1, job });
    return;
  }

  const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);

  if (sessionMatch && req.method === "PATCH") {
    const sessionId = decodeURIComponent(sessionMatch[1]);
    const body = await readJson(req);
    const title = cleanSingleLine(body.title);
    const store = await readStore();
    const session = store.sessions.find((item) => item.id === sessionId);

    if (!session) {
      sendJson(res, 404, { error: "Session not found" });
      return;
    }

    if (!title) {
      sendJson(res, 400, { error: "Title is required." });
      return;
    }

    session.title = title;
    session.updatedAt = new Date().toISOString();
    if (session.nodes?.[session.rootId]) {
      session.nodes[session.rootId].label = `Root · ${truncateTitle(title, 42)}`;
    }
    await writeStore(store);
    sendJson(res, 200, { store: toClientStore(store), session: toClientSession(session) });
    return;
  }

  if (sessionMatch && req.method === "DELETE") {
    const sessionId = decodeURIComponent(sessionMatch[1]);
    const store = await readStore();

    store.sessions = store.sessions.filter((session) => session.id !== sessionId);
    if (store.activeSessionId === sessionId) {
      store.activeSessionId = store.sessions[0]?.id || null;
    }

    await writeStore(store);
    sendJson(res, 200, { store: toClientStore(store) });
    return;
  }

  next();
}

function getApiPathname(rawUrl = "") {
  const { pathname } = new URL(rawUrl, "http://localhost");
  const apiIndex = pathname.indexOf("/api/");

  if (apiIndex >= 0) return pathname.slice(apiIndex);
  if (pathname.endsWith("/api")) return "/api";

  return "";
}

async function createSession(body) {
  const paper = await resolvePaperInput(body);
  const title = cleanSingleLine(body.title) || paper.title || inferPaperTitle(paper);
  const now = new Date().toISOString();
  const sessionId = `s_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const rootId = "n1";
  const rootQuestion = "请为这篇论文建立根节点阅读摘要。";
  const rootMessages = buildRootMessages(title, paper.promptText, paper.sourceLabel);
  const completion = await callModel(rootMessages, { maxTokens: ROOT_MAX_TOKENS });

  const rootNode = {
    id: rootId,
    parentId: null,
    kind: "root",
    label: `Root · ${truncateTitle(title, 42)}`,
    question: rootQuestion,
    answer: completion.content,
    createdAt: now,
    model: completion.model,
    usage: completion.usage,
  };

  const session = {
    id: sessionId,
    title,
    sourceLabel: paper.sourceLabel,
    createdAt: now,
    updatedAt: now,
    rootId,
    nodeCounter: 2,
    paperTextPath: await writePaperText(sessionId, paper.storedText),
    paperStats: {
      storedChars: paper.storedText.length,
      promptChars: paper.promptText.length,
      truncatedForPrompt: paper.truncatedForPrompt,
      truncatedForStorage: paper.truncatedForStorage,
    },
    nodes: {
      [rootId]: rootNode,
    },
  };

  return { session, selectedNodeId: rootId };
}

async function createFollowup(session, body) {
  const parentId = typeof body.parentId === "string" && body.parentId ? body.parentId : session.rootId;
  const parent = session.nodes[parentId];
  const question = String(body.question || "").trim();

  if (!parent) throw new Error("Parent node not found");
  if (!question) throw new Error("Question is required");

  const updatedSession = structuredClone(session);
  const nextCounter = Number.isInteger(updatedSession.nodeCounter) ? updatedSession.nodeCounter : inferNextNodeCounter(session);
  const nodeId = `n${nextCounter}`;
  const paperText = await getSessionPaperText(updatedSession);
  const messages = buildFollowupMessages(updatedSession, parentId, question, paperText);
  const completion = await callModel(messages, { maxTokens: FOLLOWUP_MAX_TOKENS });
  const now = new Date().toISOString();
  const node = {
    id: nodeId,
    parentId,
    kind: "followup",
    label: truncateTitle(question, 52),
    question,
    answer: completion.content,
    createdAt: now,
    model: completion.model,
    usage: completion.usage,
  };

  updatedSession.nodes[nodeId] = node;
  updatedSession.nodeCounter = nextCounter + 1;
  updatedSession.updatedAt = now;

  return { updatedSession, node };
}

function findExistingFollowup(session, parentId, question) {
  const normalizedQuestion = String(question || "").trim();

  return Object.values(session.nodes || {}).find((node) => {
    return node.parentId === parentId && String(node.question || "").trim() === normalizedQuestion;
  });
}

function buildRootMessages(title, paperText, sourceLabel) {
  return [
    {
      role: "system",
      content:
        "你是一个严谨的论文阅读助手。请用中文回答，保留必要英文术语。你的根节点输出要帮助研究者快速决定后续追问方向，避免空泛评价。",
    },
    {
      role: "user",
      content: [
        `论文标题/会话名：${title}`,
        `来源：${sourceLabel}`,
        "",
        "请基于下面论文内容创建根节点。输出结构：",
        "1. 一句话 TL;DR",
        "2. 论文想解决的问题",
        "3. 核心方法与关键设计",
        "4. 实验/证据链",
        "5. 主要贡献",
        "6. 局限与可疑点",
        "7. 最值得继续追问的 5 个问题",
        "",
        "论文内容：",
        paperText,
      ].join("\n"),
    },
  ];
}

function buildFollowupMessages(session, parentId, question, storedPaperText) {
  const pathNodes = getPathToNode(session, parentId);
  const paperText = truncateForPrompt(storedPaperText || "");
  const root = session.nodes[session.rootId];
  const messages = [
    {
      role: "system",
      content:
        "你是一个树形论文阅读助手。当前对话只继承消息里给出的 root-to-branch 历史，不要引用兄弟分支的内容。请用中文回答，必要时指出论文证据不足。",
    },
    ...buildRootMessages(session.title, paperText, session.sourceLabel).slice(1),
    {
      role: "assistant",
      content: root?.answer || "",
    },
  ];

  pathNodes
    .filter((node) => node.id !== session.rootId)
    .forEach((node) => {
      messages.push({ role: "user", content: node.question });
      messages.push({ role: "assistant", content: node.answer });
    });

  messages.push({ role: "user", content: question });

  return messages;
}

function getPathToNode(session, nodeId) {
  const pathNodes = [];
  const seen = new Set();
  let cursor = session.nodes[nodeId];

  while (cursor && !seen.has(cursor.id)) {
    pathNodes.unshift(cursor);
    seen.add(cursor.id);
    cursor = cursor.parentId ? session.nodes[cursor.parentId] : null;
  }

  return pathNodes;
}

function normalizeImportItems(body) {
  if (Array.isArray(body.items)) {
    return body.items.map(normalizeImportItem).filter((item) => item.paperSource || item.paperText);
  }

  return [normalizeImportItem(body)].filter((item) => item.paperSource || item.paperText);
}

function normalizeImportItem(item) {
  return {
    title: cleanSingleLine(item?.title),
    paperSource: cleanSingleLine(item?.paperSource),
    paperText: normalizeText(item?.paperText),
  };
}

function enqueueImportJob(input) {
  const now = new Date().toISOString();
  const job = {
    id: `j_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
    type: "import",
    input,
    status: "queued",
    message: input.title || input.paperSource || "Pasted paper text",
    sessionId: null,
    nodeId: null,
    error: "",
    createdAt: now,
    updatedAt: now,
  };

  importJobs.set(job.id, job);
  importQueue.push(job.id);
  return toClientJob(job);
}

function enqueueFollowupJob(input) {
  const existingJob = [...importJobs.values()].find((job) => {
    return (
      job.type === "followup" &&
      (job.status === "queued" || job.status === "running") &&
      job.input?.sessionId === input.sessionId &&
      job.input?.parentId === input.parentId &&
      job.input?.question === input.question
    );
  });

  if (existingJob) return toClientJob(existingJob);

  const now = new Date().toISOString();
  const job = {
    id: `j_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
    type: "followup",
    input,
    status: "queued",
    message: `Follow-up: ${truncateTitle(input.question, 72)}`,
    sessionId: input.sessionId,
    nodeId: null,
    error: "",
    createdAt: now,
    updatedAt: now,
  };

  importJobs.set(job.id, job);
  importQueue.push(job.id);
  return toClientJob(job);
}

function getImportJobs() {
  return [...importJobs.values()]
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 100)
    .map(toClientJob);
}

function toClientJob(job) {
  return {
    id: job.id,
    type: job.type || "import",
    status: job.status,
    message: job.message,
    sessionId: job.sessionId,
    nodeId: job.nodeId,
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function startImportWorker() {
  if (importWorkerRunning) return;

  importWorkerRunning = true;
  void runImportWorker().finally(() => {
    importWorkerRunning = false;
    if (importQueue.length > 0) startImportWorker();
  });
}

async function runImportWorker() {
  while (importQueue.length > 0) {
    const jobId = importQueue.shift();
    const job = importJobs.get(jobId);

    if (!job) continue;

    job.status = "running";
    job.updatedAt = new Date().toISOString();

    try {
      if (job.type === "followup") {
        await runFollowupJob(job);
      } else {
        await runImportJob(job);
      }
    } catch (error) {
      job.status = "failed";
      job.error = error.message || "Job failed";
      job.updatedAt = new Date().toISOString();
      console.error(error);
    }
  }
}

async function runImportJob(job) {
  const { session } = await createSession(job.input);
  const store = await readStore();

  store.sessions = [session, ...store.sessions.filter((item) => item.id !== session.id)];
  if (!store.activeSessionId) store.activeSessionId = session.id;
  await writeStore(store);

  job.status = "done";
  job.sessionId = session.id;
  job.message = session.title;
  job.updatedAt = new Date().toISOString();
}

async function runFollowupJob(job) {
  const store = await readStore();
  const session = store.sessions.find((item) => item.id === job.input.sessionId);

  if (!session) throw new Error("Session not found");

  const existingNode = findExistingFollowup(session, job.input.parentId, job.input.question);

  if (existingNode) {
    job.status = "done";
    job.sessionId = session.id;
    job.nodeId = existingNode.id;
    job.message = truncateTitle(existingNode.question, 72);
    job.updatedAt = new Date().toISOString();
    return;
  }

  const { node, updatedSession } = await createFollowup(session, job.input);

  store.sessions = store.sessions.map((item) => (item.id === session.id ? updatedSession : item));
  store.activeSessionId = session.id;
  await writeStore(store);

  job.status = "done";
  job.sessionId = session.id;
  job.nodeId = node.id;
  job.message = truncateTitle(node.question, 72);
  job.updatedAt = new Date().toISOString();
}

async function callModel(messages, { maxTokens }) {
  const first = await requestModelCompletion(messages, maxTokens);

  if (first.content) {
    return first;
  }

  if (first.finishReason !== "length") {
    throw new Error(`Model returned an empty response. finish_reason=${first.finishReason || "unknown"}`);
  }

  const retryMessages = [
    ...messages,
    {
      role: "user",
      content:
        "上一次回答在输出预算内没有产生可见文本。请不要展开冗长推理，直接给出结构化中文结论，必要时压缩每一项。",
    },
  ];
  const retry = await requestModelCompletion(retryMessages, RETRY_MAX_TOKENS);

  if (!retry.content) {
    throw new Error(`Model returned an empty response after retry. finish_reason=${retry.finishReason || "unknown"}`);
  }

  return retry;
}

async function requestModelCompletion(messages, maxTokens) {
  let lastError = null;

  for (let attempt = 1; attempt <= MODEL_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await requestModelCompletionOnce(messages, maxTokens);
    } catch (error) {
      lastError = error;

      if (!isTransientModelError(error) || attempt === MODEL_RETRY_ATTEMPTS) {
        throw error;
      }

      await sleep(MODEL_RETRY_BASE_DELAY_MS * attempt);
    }
  }

  throw lastError;
}

async function requestModelCompletionOnce(messages, maxTokens) {
  const config = getModelConfig();

  if (!config.apiKey || !config.endpoint || !config.model) {
    throw new Error(
      "Missing model configuration. Set PAPER_READER_API_KEY, PAPER_READER_AZURE_ENDPOINT, and PAPER_READER_MODEL.",
    );
  }

  const endpoint = config.endpoint.replace(/\/+$/, "");
  const url = `${endpoint}/openai/deployments/${encodeURIComponent(config.model)}/chat/completions?api-version=${encodeURIComponent(
    config.apiVersion,
  )}`;
  const response = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "api-key": config.apiKey,
      },
      body: JSON.stringify({
        model: config.model,
        messages,
        max_tokens: maxTokens,
      }),
    },
    MODEL_TIMEOUT_MS,
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new ModelRequestError(response.status, redactSecretText(errorText));
  }

  const payload = await response.json();
  const choice = payload.choices?.[0];
  const content = extractMessageContent(choice?.message);

  return {
    content,
    usage: payload.usage || null,
    model: config.model,
    finishReason: choice?.finish_reason || "",
  };
}

class ModelRequestError extends Error {
  constructor(status, body) {
    const hint =
      status === 429
        ? "The model provider rate limited this request. Wait a bit, shorten the paper, or switch key/model."
        : "Model request failed.";
    super(`${hint} (${status}): ${body.slice(0, 900)}`);
    this.name = "ModelRequestError";
    this.status = status;
  }
}

function isTransientModelError(error) {
  return (
    (error instanceof ModelRequestError && TRANSIENT_MODEL_STATUSES.has(error.status)) ||
    /timed out|fetch failed|network/i.test(error?.message || "")
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = SOURCE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
    }

    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSourceWithTimeout(url, options = {}, timeoutMs = SOURCE_TIMEOUT_MS) {
  try {
    return await fetchWithTimeout(url, options, timeoutMs);
  } catch (error) {
    if (!canUseCurlProxyFallback(options)) throw error;

    return fetchWithCurl(url, options, timeoutMs, error);
  }
}

function canUseCurlProxyFallback(options = {}) {
  const method = String(options.method || "GET").toUpperCase();

  return (method === "GET" || method === "HEAD") && !options.body && hasProxyEnv();
}

function hasProxyEnv() {
  const env = getRuntimeEnv();

  return Boolean(env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY);
}

async function fetchWithCurl(url, options = {}, timeoutMs = SOURCE_TIMEOUT_MS, originalError = null) {
  await fsp.mkdir(TMP_DIR, { recursive: true });
  const curlDir = await fsp.mkdtemp(path.join(TMP_DIR, "curl-"));
  const headerPath = path.join(curlDir, "headers.txt");
  const bodyPath = path.join(curlDir, "body.bin");
  const method = String(options.method || "GET").toUpperCase();
  const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const args = [
    "-sS",
    "-L",
    "--connect-timeout",
    String(Math.min(20, timeoutSeconds)),
    "--max-time",
    String(timeoutSeconds),
    "-D",
    headerPath,
    "-o",
    bodyPath,
  ];

  if (method !== "GET") args.push("-X", method);
  for (const [key, value] of Object.entries(options.headers || {})) {
    args.push("-H", `${key}: ${value}`);
  }
  args.push(url);

  try {
    await execFileAsync("curl", args, {
      env: getCurlEnv(),
      maxBuffer: 1024 * 1024,
      timeout: timeoutMs + 5_000,
    });

    const rawHeaders = await fsp.readFile(headerPath, "utf8").catch(() => "");
    const body = await fsp.readFile(bodyPath).catch(() => Buffer.alloc(0));

    return new FileResponse(parseCurlHeaders(rawHeaders), body);
  } catch (curlError) {
    const cause = curlError.stderr || curlError.message || "";
    const prefix = originalError?.message ? `${originalError.message}; ` : "";
    throw new Error(`${prefix}curl proxy fallback failed: ${String(cause).slice(0, 500)}`);
  } finally {
    await fsp.rm(curlDir, { recursive: true, force: true }).catch(() => {});
  }
}

function getCurlEnv() {
  const env = getRuntimeEnv();
  const httpProxy = env.http_proxy || env.HTTP_PROXY || "";
  const httpsProxy = env.https_proxy || env.HTTPS_PROXY || httpProxy;
  const noProxy = env.no_proxy || env.NO_PROXY || "";

  return {
    ...process.env,
    http_proxy: httpProxy,
    https_proxy: httpsProxy,
    no_proxy: noProxy,
    HTTP_PROXY: env.HTTP_PROXY || httpProxy,
    HTTPS_PROXY: env.HTTPS_PROXY || httpsProxy,
    NO_PROXY: env.NO_PROXY || noProxy,
  };
}

function parseCurlHeaders(rawHeaders) {
  const blocks = rawHeaders
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => /^HTTP\//i.test(block));
  const lastBlock = blocks[blocks.length - 1] || "";
  const lines = lastBlock.split(/\r?\n/).filter(Boolean);
  const status = Number(lines[0]?.match(/\s(\d{3})\s?/)?.[1] || 0);
  const headers = new Map();

  for (const line of lines.slice(1)) {
    const separatorIndex = line.indexOf(":");
    if (separatorIndex <= 0) continue;
    headers.set(line.slice(0, separatorIndex).trim().toLowerCase(), line.slice(separatorIndex + 1).trim());
  }

  return { status, headers };
}

class FileResponse {
  constructor({ status, headers }, body) {
    this.status = status || 0;
    this.headers = {
      get(name) {
        return headers.get(String(name).toLowerCase()) || null;
      },
    };
    this.ok = this.status >= 200 && this.status < 300;
    this.body = body;
  }

  async text() {
    return this.body.toString("utf8");
  }

  async arrayBuffer() {
    return this.body.buffer.slice(this.body.byteOffset, this.body.byteOffset + this.body.byteLength);
  }
}

function extractMessageContent(message) {
  const content = message?.content;

  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (typeof part?.text === "string") return part.text;
        if (typeof part?.content === "string") return part.content;
        return "";
      })
      .join("\n")
      .trim();
  }

  if (typeof message?.reasoning_content === "string") return message.reasoning_content.trim();

  return "";
}

async function resolvePaperInput(body) {
  const pastedText = normalizeText(body.paperText);
  const source = cleanSingleLine(body.paperSource);
  let sourceLabel = "Pasted text";
  let title = "";
  let text = pastedText;

  if (!text && source) {
    const loaded = await loadSourceText(source);
    text = loaded.text;
    sourceLabel = loaded.sourceLabel;
    title = loaded.title || "";
  }

  if (!text) {
    throw new Error("Provide pasted paper text, a local file path, or a URL.");
  }

  const stored = truncateText(text, MAX_STORED_PAPER_CHARS);
  const prompt = truncateForPrompt(stored.text);

  return {
    title,
    sourceLabel,
    storedText: stored.text,
    promptText: prompt,
    truncatedForPrompt: prompt.length < stored.text.length,
    truncatedForStorage: stored.truncated,
  };
}

async function loadSourceText(source) {
  const arxivId = extractArxivId(source);

  if (arxivId) return loadArxivPaperById(arxivId);
  if (isUrl(source)) return loadUrlText(source);

  const filePath = expandHome(source);
  const stat = await fsp.stat(filePath).catch(() => null);

  if (stat?.isFile()) {
    return loadLocalPathText(filePath);
  }

  return searchPaperText(source);
}

async function loadUrlText(source) {
  const response = await fetchSourceWithTimeout(source);

  if (!response.ok) {
    throw new Error(`Could not fetch URL (${response.status}).`);
  }

  const contentType = response.headers.get("content-type") || "";

  if (contentType.includes("application/pdf") || source.toLowerCase().includes(".pdf")) {
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      sourceLabel: source,
      text: normalizeText(await extractPdfBuffer(buffer)),
    };
  }

  const rawText = await response.text();

  return {
    sourceLabel: source,
    text: contentType.includes("html") || looksLikeHtml(rawText) ? stripHtml(rawText) : normalizeText(rawText),
  };
}

async function loadLocalPathText(source) {
  const filePath = expandHome(source);
  const stat = await fsp.stat(filePath).catch(() => null);

  if (!stat || !stat.isFile()) {
    throw new Error(`Local file not found: ${source}`);
  }

  if (filePath.toLowerCase().endsWith(".pdf")) {
    return {
      sourceLabel: filePath,
      text: normalizeText(await extractPdfFile(filePath)),
    };
  }

  return {
    sourceLabel: filePath,
    text: normalizeText(await fsp.readFile(filePath, "utf8")),
  };
}

async function searchPaperText(query) {
  const directArxivId = extractArxivId(query);

  if (directArxivId) return loadArxivPaperById(directArxivId);

  const entry = await searchArxiv(query);

  if (!entry) {
    throw new Error(`No paper found for "${query}". Try a URL, local path, arXiv id, or pasted paper text.`);
  }

  return loadArxivEntry(entry);
}

async function searchArxiv(query) {
  const attempts = [query, buildArxivTokenQuery(query)].filter(Boolean);

  for (const attempt of attempts) {
    const params = new URLSearchParams({
      search_query: attempt.startsWith("all:") ? attempt : `all:${attempt}`,
      start: "0",
      max_results: "1",
      sortBy: "relevance",
      sortOrder: "descending",
    });
    const response = await fetchSourceWithTimeout(`${ARXIV_API_URL}?${params.toString()}`);

    if (!response.ok) continue;

    const parsed = xmlParser.parse(await response.text());
    const entries = toArray(parsed.feed?.entry);

    if (entries.length > 0) return entries[0];
  }

  return null;
}

async function loadArxivPaperById(arxivId) {
  const params = new URLSearchParams({ id_list: arxivId });
  const response = await fetchSourceWithTimeout(`${ARXIV_API_URL}?${params.toString()}`);

  if (response.ok) {
    const parsed = xmlParser.parse(await response.text());
    const entry = toArray(parsed.feed?.entry)[0];

    if (entry) return loadArxivEntry(entry, arxivId);
  }

  return {
    title: `arXiv ${arxivId}`,
    sourceLabel: `arXiv ${arxivId}`,
    text: normalizeText(await extractPdfUrl(`${ARXIV_PDF_BASE}/${arxivId}.pdf`)),
  };
}

async function loadArxivEntry(entry, fallbackId = "") {
  const id = extractArxivId(entry.id || "") || fallbackId;
  const title = normalizeText(entry.title || `arXiv ${id}`).replace(/\s+/g, " ");
  const pdfUrl = findArxivPdfUrl(entry) || `${ARXIV_PDF_BASE}/${id}.pdf`;
  let text = "";

  try {
    text = normalizeText(await extractPdfUrl(pdfUrl));
  } catch (error) {
    text = buildArxivMetadataText(entry, error.message);
  }

  return {
    title,
    sourceLabel: id ? `arXiv ${id} · ${pdfUrl}` : pdfUrl,
    text,
  };
}

async function extractPdfUrl(url) {
  const response = await fetchSourceWithTimeout(url);

  if (!response.ok) {
    throw new Error(`Could not fetch PDF (${response.status}).`);
  }

  return extractPdfBuffer(Buffer.from(await response.arrayBuffer()));
}

function findArxivPdfUrl(entry) {
  return toArray(entry.link).find((link) => {
    return link?.["@_title"] === "pdf" || String(link?.["@_type"] || "").includes("application/pdf");
  })?.["@_href"];
}

function buildArxivMetadataText(entry, extractionError) {
  const authors = toArray(entry.author)
    .map((author) => author.name)
    .filter(Boolean)
    .join(", ");
  const categories = toArray(entry.category)
    .map((category) => category?.["@_term"])
    .filter(Boolean)
    .join(", ");

  return normalizeText(
    [
      `Title: ${entry.title || ""}`,
      authors ? `Authors: ${authors}` : "",
      entry.published ? `Published: ${entry.published}` : "",
      categories ? `Categories: ${categories}` : "",
      entry.summary ? `Abstract: ${entry.summary}` : "",
      "",
      `[PDF text extraction failed: ${extractionError}]`,
    ].join("\n"),
  );
}

function buildArxivTokenQuery(query) {
  const tokens = cleanSingleLine(query)
    .replace(/[^\p{L}\p{N}.+-]+/gu, " ")
    .split(/\s+/)
    .filter((token) => token.length > 1)
    .slice(0, 10);

  return tokens.length ? tokens.map((token) => `all:${token}`).join(" AND ") : "";
}

function toArray(value) {
  if (!value) return [];

  return Array.isArray(value) ? value : [value];
}

async function extractPdfFile(filePath) {
  try {
    const { stdout } = await execFileAsync("pdftotext", ["-layout", filePath, "-"], { maxBuffer: 60 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    throw new Error(`Could not extract PDF text with pdftotext: ${error.message}`);
  }
}

async function extractPdfBuffer(buffer) {
  await fsp.mkdir(TMP_DIR, { recursive: true });
  const filePath = path.join(TMP_DIR, `${crypto.randomUUID()}.pdf`);

  try {
    await fsp.writeFile(filePath, buffer);
    return await extractPdfFile(filePath);
  } finally {
    await fsp.rm(filePath, { force: true }).catch(() => {});
  }
}

async function readStore() {
  try {
    const raw = await fsp.readFile(DATA_FILE, "utf8");
    const parsed = JSON.parse(raw);

    return normalizeStore(parsed);
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.warn(`Could not read ${DATA_FILE}: ${error.message}`);
    }

    return emptyStore();
  }
}

async function writeStore(store) {
  await fsp.mkdir(path.dirname(DATA_FILE), { recursive: true });
  await fsp.writeFile(DATA_FILE, `${JSON.stringify(await compactStoreForWrite(normalizeStore(store)), null, 2)}\n`, "utf8");
}

async function compactStoreForWrite(store) {
  return {
    ...store,
    sessions: await Promise.all(
      store.sessions.map(async (session) => {
        const next = { ...session };

        if (typeof next.paperText === "string" && next.paperText) {
          next.paperTextPath = await writePaperText(next.id, next.paperText);
          delete next.paperText;
        } else if (Object.prototype.hasOwnProperty.call(next, "paperText")) {
          delete next.paperText;
        }

        return next;
      }),
    ),
  };
}

async function writePaperText(sessionId, text) {
  await fsp.mkdir(PAPER_TEXT_DIR, { recursive: true });
  const filePath = path.join(PAPER_TEXT_DIR, `${sessionId}.txt`);

  await fsp.writeFile(filePath, text, "utf8");

  return path.relative(path.dirname(DATA_FILE), filePath);
}

async function getSessionPaperText(session) {
  if (typeof session.paperText === "string" && session.paperText) return session.paperText;
  if (!session.paperTextPath) return "";

  const filePath = path.resolve(path.dirname(DATA_FILE), session.paperTextPath);

  try {
    return await fsp.readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

function toClientStore(store) {
  const normalized = normalizeStore(store);

  return {
    ...normalized,
    sessions: normalized.sessions.map(toClientSession),
  };
}

function toClientSession(session) {
  const { paperText, ...rest } = normalizeSession(session);

  return {
    ...rest,
    hasPaperText: Boolean(paperText || rest.paperTextPath),
  };
}

function normalizeStore(store) {
  if (!store || typeof store !== "object") return emptyStore();

  const sessions = Array.isArray(store.sessions)
    ? store.sessions
        .filter((session) => session && typeof session === "object" && session.id && session.nodes)
        .map(normalizeSession)
    : [];

  return {
    version: 1,
    sessions,
    activeSessionId: sessions.some((session) => session.id === store.activeSessionId)
      ? store.activeSessionId
      : sessions[0]?.id || null,
  };
}

function normalizeSession(session) {
  const nodes = Object.fromEntries(
    Object.entries(session.nodes || {}).filter(([, node]) => node && typeof node === "object" && node.id),
  );
  const rootId = session.rootId && nodes[session.rootId] ? session.rootId : Object.keys(nodes)[0] || "n1";

  return {
    ...session,
    rootId,
    nodes,
    nodeCounter: Number.isInteger(session.nodeCounter) ? session.nodeCounter : inferNextNodeCounter(session),
    paperText: typeof session.paperText === "string" ? session.paperText : "",
    paperTextPath: typeof session.paperTextPath === "string" ? session.paperTextPath : "",
  };
}

function emptyStore() {
  return { version: 1, sessions: [], activeSessionId: null };
}

function inferNextNodeCounter(session) {
  return (
    Math.max(
      1,
      ...Object.keys(session.nodes || {})
        .map((id) => Number.parseInt(id.replace(/^n/, ""), 10))
        .filter((value) => Number.isFinite(value)),
    ) + 1
  );
}

async function readJson(req) {
  let body = "";

  for await (const chunk of req) {
    body += chunk;
  }

  if (!body) return {};

  try {
    return JSON.parse(body);
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

function getRuntimeEnv() {
  const appEnv = readEnvFile(path.resolve(__dirname, ".env.local"));

  return { ...appEnv, ...process.env };
}

function getModelConfig() {
  const merged = getRuntimeEnv();

  return {
    apiKey: merged.PAPER_READER_API_KEY || merged.AZURE_OPENAI_API_KEY || merged.OPENAI_API_KEY || "",
    endpoint: merged.PAPER_READER_AZURE_ENDPOINT || merged.AZURE_OPENAI_ENDPOINT || "",
    apiVersion: merged.PAPER_READER_API_VERSION || merged.AZURE_OPENAI_API_VERSION || DEFAULT_API_VERSION,
    model: merged.PAPER_READER_MODEL || merged.AZURE_OPENAI_MODEL || "",
  };
}

function readEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};

  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .reduce((env, line) => {
      const trimmed = line.trim();

      if (!trimmed || trimmed.startsWith("#")) return env;

      const match = trimmed.match(/^(?:export\s+)?([^=]+)=(.*)$/);

      if (!match) return env;

      const key = match[1].trim();
      const value = match[2].trim().replace(/^['"]|['"]$/g, "");
      env[key] = value;

      return env;
    }, {});
}

function cleanSingleLine(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeText(value) {
  return String(value || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim();
}

function truncateText(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false };

  return {
    text: `${text.slice(0, maxChars)}\n\n[Stored paper text truncated after ${maxChars} characters.]`,
    truncated: true,
  };
}

function truncateForPrompt(text) {
  return truncateText(text, MAX_PROMPT_PAPER_CHARS).text;
}

function truncateTitle(value, maxChars) {
  const title = cleanSingleLine(value);

  return title.length > maxChars ? `${title.slice(0, maxChars - 1)}…` : title;
}

function inferPaperTitle(paper) {
  if (paper.sourceLabel && paper.sourceLabel !== "Pasted text") {
    const basename = path.basename(paper.sourceLabel).replace(/\.[^.]+$/, "");

    if (basename) return truncateTitle(basename, 80);
  }

  const firstLine = paper.storedText
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 8 && line.length < 180);

  return firstLine ? truncateTitle(firstLine, 80) : "Untitled paper";
}

function isUrl(value) {
  return /^https?:\/\//i.test(value);
}

function extractArxivId(value) {
  const trimmed = cleanSingleLine(value);
  const urlMatch = trimmed.match(/arxiv\.org\/(?:abs|pdf)\/([^?#\s]+)/i);

  if (urlMatch) return normalizeArxivId(urlMatch[1]);

  if (/^(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/i.test(trimmed)) {
    return normalizeArxivId(trimmed);
  }

  return "";
}

function normalizeArxivId(value) {
  return String(value || "")
    .replace(/\.pdf$/i, "")
    .replace(/^abs\//i, "")
    .replace(/^pdf\//i, "")
    .trim();
}

function expandHome(value) {
  if (value === "~") return process.env.HOME || value;
  if (value.startsWith("~/")) return path.join(process.env.HOME || "", value.slice(2));

  return path.resolve(value);
}

function looksLikeHtml(text) {
  return /<html[\s>]|<!doctype html|<body[\s>]/i.test(text.slice(0, 1000));
}

function stripHtml(html) {
  return normalizeText(
    html
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, " ")
      .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, " ")
      .replace(/<[^>]+>/g, "\n")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'"),
  );
}

function redactEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return `${url.origin}${url.pathname}`;
  } catch {
    return endpoint ? "[configured]" : "";
  }
}

function redactSecretText(text) {
  const config = getModelConfig();

  return config.apiKey ? String(text).replaceAll(config.apiKey, "[redacted]") : String(text);
}

export default defineConfig({
  plugins: [react(), paperReaderServer()],
});
