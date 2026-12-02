-- Step 08, migration 8: THE VECTOR INDEX, AND WHAT MEASURING IT SHOWED.
--
-- Every pgvector tutorial ends by adding an HNSW index, so this one does too.
-- But it was measured first, and the measurement is the interesting part. On
-- the dev branch, with 5,074 passages across 27 companies (`EXPLAIN (ANALYZE)`
-- on the real search query):
--
--   74 passages    Seq Scan                        6.50 ms
--   5,074          Index Scan using ..._pkey       0.23 ms   <- not the vector index
--   5,074, with the HNSW index present and
--   `enable_seqscan = off` to push Postgres
--   towards it                                      0.13 ms  <- STILL the pkey
--
-- The vector index is not used, and refusing to use it is the right decision.
-- The reason is the shape of every query this server runs:
--
--   WHERE org_id = $1 ORDER BY embedding <=> $2 LIMIT 3
--
-- An HNSW index is ordered by distance across the WHOLE table and knows nothing
-- about companies. To use it here, Postgres would have to walk it and throw
-- away every row belonging to another company — and it cannot know how far to
-- walk before it has three of yours. The primary key, on the other hand, starts
-- with org_id, so it fetches exactly one company's passages and a top-N
-- heapsort orders those few by distance. Exact, and in this case faster.
--
-- WHEN THE VECTOR INDEX STARTS TO MATTER. Not at a thousand companies, but when
-- ONE company has tens of thousands of passages, because then "fetch all of
-- this company's rows and sort them" stops being cheap. At that point two
-- things have to be turned on together:
--
--   * `SET LOCAL hnsw.iterative_scan = relaxed_order` (pgvector 0.8+), because
--     a filtered HNSW search otherwise returns FEWER rows than asked for: it
--     takes the nearest candidates in the whole index and then the policy
--     removes the ones that are not yours. Silently getting one passage instead
--     of three is the failure mode to watch for here.
--   * A re-measurement. The decision above was true at 5,074 rows; it is not a
--     law.
--
-- WHAT IT COSTS. Measured on the same 5,074 rows: the table is 28 MB and this
-- index adds 40 MB, so roughly 8 KB of index per passage, against 5.8 KB of
-- table. It builds in about two seconds at that size. The index is created
-- here, unused for now, because it costs almost nothing at this step's real
-- size (74 passages) and the alternative is remembering to add it on the day a
-- client's documents grow — the day there is least time to measure anything.
--
-- m and ef_construction are left at their defaults (16 and 64). Tuning them
-- without a measurement to beat would be guessing.

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw
  ON sales.policy_passages USING hnsw (embedding vector_cosine_ops);

-- The same for product descriptions. A catalogue is smaller than a document
-- store, so this one matters even later, and for the same reason: products are
-- fetched by (org_id, product_id) first.
CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw
  ON sales.products USING hnsw (description_embedding vector_cosine_ops);
