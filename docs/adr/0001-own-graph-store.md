# 0001: Graphify keeps its own database and never shares the API's

Date: 2026-12-09
Status: accepted

## Context

Graphify needs the text and embeddings of case documents, which live in ilovelawyer-api's Postgres
(`Document`, `CaseDocumentChunk`). It could read that database directly, write its links into the API's
existing `CaseGraphNode` / `CaseEdge` tables, or keep its own store.

## Decision

Graphify has its own Postgres 16 database with pgvector, managed by its own Prisma schema.

- It never connects to the API's database. It gets chunks and embeddings from an internal API route
  (`GET /internal/graphify/documents/:id/chunks`, service key) and learns about changes from SQS events.
- The API never reads graphify's database. It calls graphify's REST routes with the service key.
- Graphify never writes to the API's `CaseEdge` tables. Those back lawyer tools; graphify serves clients only.

## Consequences

- Either side can change its schema without breaking the other; the contract is the REST routes and events.
- Deleting data needs events: the API publishes `document.deleted`, `document.archived` and `case.deleted`,
  and graphify removes the document's rows, mentions and links. Graphify's data is personal data
  (entity names, quotes) and must follow the source document's retention.
- Locally, graphify's Postgres runs on 5433 next to the API's on 5432.
