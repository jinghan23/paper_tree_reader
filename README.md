# Paper Tree Reader

A local, file-backed paper reading workspace. Each session is a tree:

- New session: provide a paper, and GPT creates the root reading node.
- Ask from the root: a new sibling branch is added under the root and only inherits the root exchange.
- Ask from any branch: the new node inherits the root-to-branch chat history.

The browser does not own the data. Sessions are saved by the Vite dev server under `data/`.

## Paper input forms

When creating a root session, use one of:

- pasted paper text
- local text/PDF path
- web page or PDF URL
- arXiv id or arXiv URL
- paper title / keyword query, which searches arXiv and loads the best matching PDF

## Model config

Create `.env.local` in this app directory, or export the same variables in your shell:

```bash
PAPER_READER_API_KEY=
PAPER_READER_AZURE_ENDPOINT=
PAPER_READER_MODEL=
PAPER_READER_API_VERSION=2024-03-01-preview
```

Run:

```bash
npm install
npm run dev
```
