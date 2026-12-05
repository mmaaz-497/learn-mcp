-- Step 08, migration 7: SEARCH BY MEANING (pgvector).
--
-- The tables so far answer questions about numbers: who ordered what, for how
-- much. Clients also ask questions whose answers are in their WRITING: "can I
-- give a new customer 15% off?", "what is our rule for opened items?". Those
-- answers live in sentences, and the person asking almost never uses the
-- document's own words, so matching words misses them.
--
-- pgvector adds a column type that holds an EMBEDDING: the list of numbers a
-- model makes from a piece of text, arranged so that texts with similar meaning
-- get similar numbers. Finding the nearest embeddings to the question's
-- embedding finds the passages that MEAN the same thing, whatever words they use.
--
-- Three decisions worth defending:
--
--   1. The vectors live in Neon, beside the orders, under the same policies.
--      A separate vector database would mean a second copy of every company's
--      writing and a second place to get tenancy right (book lesson 19.13).
--
--   2. One row per RULE, not per document. A passage is the unit the search
--      returns and the unit an answer cites, so it carries its own document and
--      line number. "Discounts, line 3" is something a person can go and check.
--
--   3. vector(1024), because @cf/baai/bge-m3 returns 1,024 numbers. The column
--      type is part of the contract with the model: a different model's vectors
--      are refused by the database instead of being stored and quietly
--      searched against the wrong thing.

-- Neon ships pgvector but does not enable it in a new branch. The extension
-- goes in `public`, which is where the Neon docs and every pgvector example
-- put it, so `vector(1024)` and the `<=>` operator can be written plainly
-- instead of schema-qualified in every query.
-- The connector role is granted USAGE on that schema in
-- scripts/create-connector-role.ts; the comment there explains why that is safe.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per document, so a document has a title and a history of its own and
-- its passages can be replaced as a set.
CREATE TABLE sales.policy_documents (
  org_id      text NOT NULL,
  -- A short slug chosen by the person adding it: 'discounts', 'returns'. It is
  -- part of every citation, so it has to be readable, not a number.
  document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$'),
  title       text NOT NULL CHECK (btrim(title) <> ''),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- Who loaded this version. The user id comes from the verified token.
  updated_by  text NOT NULL,
  -- The company is the first part of the key, as in every other business table,
  -- so two companies can both have a document called 'discounts'.
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE sales.policy_passages (
  org_id      text NOT NULL,
  document_id text NOT NULL,
  -- The rule's line number inside its document, counting from 1. Half of a
  -- citation: the search returns it so an answer can say where it came from.
  line        int  NOT NULL CHECK (line >= 1),
  -- The rule itself, as the model will read it back.
  content     text NOT NULL CHECK (btrim(content) <> ''),
  -- NOT NULL on purpose: a passage with no embedding can never be found, so the
  -- loader has to embed the text before it is allowed to store it.
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- org_id is INSIDE the foreign key, exactly as products -> categories in
  -- migration 0004. A passage therefore cannot hang off another company's
  -- document, even if a bug passed the wrong document id.
  -- CASCADE, because replacing a document means deleting its old passages.
  FOREIGN KEY (org_id, document_id)
    REFERENCES sales.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products get the same treatment, so "something for keeping vaccines cold" can
-- find a product whose description never uses the word "vaccine".
--
-- Both columns are NULLABLE, and that is a deliberate choice rather than
-- laziness: this branch already holds hundreds of products from steps 05 to 07
-- with no description at all. NOT NULL would need a description invented for
-- each one, and an embedding of invented text is worse than no embedding: the
-- search would return it as a confident match. A product with no embedding is
-- simply not findable by meaning, which find_products says plainly.
ALTER TABLE sales.products
  ADD COLUMN description           text,
  ADD COLUMN description_embedding vector(1024);

-- The connector role is the Worker's role. ALTER DEFAULT PRIVILEGES in
-- create-connector-role.ts already covers tables created later, but these are
-- granted explicitly as well, the way migration 0006 does: a table whose grants
-- depend on a script having been run in the right order is a table that works
-- on one branch and not another.
GRANT SELECT, INSERT, UPDATE, DELETE ON sales.policy_documents TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON sales.policy_passages  TO stockroom_connector;

-- Row-level security, identical to every other business table. This is the
-- whole point of keeping the vectors in Postgres: search by meaning adds no new
-- path by which one company could reach another's writing. A search that forgot
-- to set the company finds zero passages, not the closest match in someone
-- else's policy.
ALTER TABLE sales.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.policy_documents FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales.policy_passages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.policy_passages  FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON sales.policy_documents;
DROP POLICY IF EXISTS tenant_isolation ON sales.policy_passages;

CREATE POLICY tenant_isolation ON sales.policy_documents
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());

CREATE POLICY tenant_isolation ON sales.policy_passages
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());

-- No vector index yet, on purpose. An HNSW index trades exactness for speed,
-- and at a few dozen passages per company a full scan is both faster and
-- exact. Step 08's last instruction adds one and uses EXPLAIN to show when it
-- starts to earn its keep.
