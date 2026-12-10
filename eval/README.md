# Link eval

Phase 2's "done when": precision >= 0.85 and recall >= 0.75 on SHARES_ENTITY and REFERENCES, over 40 to 60
hand-labelled document pairs.

1. Upload a test set (`damages-test-docs/`, `upload-test-files/`) to one or more client cases with
   `GRAPHIFY_ENABLED=true` in the API and `OPENAI_API_KEY` set here, and let the worker ingest them.
2. Copy `labels.example.json` to `labels.json` (git-ignored: it holds case and document ids). For each pair,
   read both documents and list the kinds that should link them; `[]` means "not linked". Include pairs that
   should *not* link, or precision means nothing.
3. `npm run eval` prints precision and recall per kind and exits 1 if a target is missed.

Only labelled pairs are scored: a link between two unlabelled documents counts neither way.
