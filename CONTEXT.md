# forhu-graphify

Service that turns the documents of one ilovelawyer client case into a graph of how they connect.
It serves the client app only, through ilovelawyer-api.

## Language

**Graph Document**:
A document of a client case as graphify knows it (`GraphDocument`). Its id is ilovelawyer-api's `Document.id`.
It exists only after the API's extraction made the document READY.
_Avoid_: "file" (the API's `File` is the stored upload, not the document).

**Link** / **Edge**:
A connection between two Graph Documents of the same case (`DocumentEdge`), with a **kind**, a plain-words
**reason** and its **evidence** (document, page, short quote). "Link" in UI copy and conversation; "edge" in code.
_Avoid_: "relationship", "relation" (ilovelawyer-api's `CaseEdge` uses those for lawyer argument links,
which graphify does not make).

**Kind**:
Why two documents are linked: DUPLICATE, VERSION_OF, SIMILAR_CONTENT, SHARES_ENTITY, REFERENCES,
SAME_THREAD, SAME_EVENT. There is no SUPPORTS or CONTRADICTS: the client app does intake, not advice
(ilovelawyer-api ADR 0018).

**Provenance**:
How a link was found. EXTRACTED: stated in the text. INFERRED: computed from similarity or a model.
AMBIGUOUS: the match is unsure; the client view draws it faint.

**Free link** / **LLM link**:
A free link is found by graphify's own code from data that already exists (hashes, the API's stored
embeddings, email headers) and costs nothing per document. An LLM link needs gpt-5.6-luna to read the
document first (SHARES_ENTITY, REFERENCES, SAME_EVENT).

**Entity**:
A person, organisation, amount, date, event, address, account or reference found in a case's documents,
merged across spellings ("M. Reyes" = "Maria Reyes"). Case-scoped. Its **IDF** says how rare it is in the case:
a name in nearly every document links almost nothing.

**Mention**:
One place a document names an entity: chunk, page, the words as written and a quote (checked to be in the text).
Mentions are the evidence of SHARES_ENTITY, REFERENCES and SAME_EVENT links. A DOCUMENT_REF mention is SELF
(the document carries that number) or CITED (it points at another document); CITED to SELF is a REFERENCES link.

**Close call**:
Two spellings similar enough to maybe be one entity but not enough to merge (Jaro-Winkler 0.85 to 0.95, or an
initial: "M. Reyes" / "Maria Reyes"). Only close calls are asked of luna; "unsure" keeps them apart.

**Cluster** / **Group** (Phase 3):
A group of closely linked documents found by Louvain community detection (`Community`), with a short label written
by luna. "Group" in UI copy; "community" in code. A group keeps its id across builds while it keeps half its members.

**Key document**:
A document with a high weighted PageRank in its case; drawn larger in the graph view.

**Case Build**:
One recompute of a case's clusters and key documents (`CaseBuild`), debounced after uploads.

**Service key**:
`GRAPHIFY_API_KEY`, the shared secret ilovelawyer-api sends as `Authorization: Bearer`. Every `/v1` route
needs it; `/health` does not.

**Callback signature**:
`X-Graphify-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>` over `<t>.<raw body>` with
`GRAPHIFY_CALLBACK_SECRET`, on every call graphify makes back to the API.

**Graphify event**:
A message on `graphify-events` from the API: document.ready, document.archived, document.deleted or
case.deleted, with an `eventId` (ProcessedEvent drops a redelivered copy). The worker reads the document
back from the API as it is now, so the order events arrive in doesn't matter.

**Fingerprint**:
What the free links compare: `contentHash` (sha256 of normalised text, exact copies), `simhash` (64-bit,
near-copies within 3 bits) and `centroid` (the mean of the document's chunk embeddings, from the API).

**Hidden link**:
A link the client marked "not related" (`hiddenByClient`). Recomputing the document's links keeps it hidden.
