# Apache Iceberg & the Lakehouse

A data lake is a pile of Parquet files in object storage; a **lakehouse** adds a table format on top so those files behave like a database table — atomic commits, schema changes, time travel, concurrent writers — while staying open to every engine (Spark, Trino, Flink, DuckDB, Snowflake, BigQuery, Athena). **Apache Iceberg** has become the default open table format: AWS (S3 Tables, Glue, Athena), Google (BigQuery / BigLake), Snowflake and Databricks (via Unity Catalog and Delta UniForm) all read and write it.

<div class="quiz-progress" data-quiz-progress>
  <span class="quiz-progress-label">0/0 checks</span>
  <span class="quiz-progress-bar"><span class="quiz-progress-fill"></span></span>
</div>

---

## Why "Just Parquet in S3" Breaks

Hive-style tables identify a table as "all files under `s3://bucket/orders/`", partitioned by directory (`dt=2026-12-08/`). That design fails in predictable ways:

| Problem | Hive-style directory table | Iceberg |
|---|---|---|
| Atomic writes | Readers can see a half-written job's files | Readers only see a snapshot after its single atomic commit |
| Listing cost | `LIST` every partition directory (slow, millions of calls on big tables) | Read a few metadata files that already list the data files |
| Schema change | Rename/drop = rewrite or break readers | Columns tracked by ID; add/drop/rename/reorder are metadata-only |
| Partitioning | Users must filter on the partition column (`dt`) or scan everything | Hidden partitioning: filter on `ts`, Iceberg derives the partition |
| Change partitioning | Rewrite the whole table | Partition evolution: new spec applies to new data only |
| Row-level deletes / GDPR | Rewrite whole partitions | Delete files / deletion vectors, compacted later |
| Concurrent writers | Last writer silently wins | Optimistic concurrency with conflict detection |

---

## The Metadata Tree

Everything Iceberg adds is **metadata files next to the data**. A table is a pointer in a **catalog** to the current `metadata.json`; that file points to snapshots, each snapshot to a manifest list, each manifest list to manifests, and each manifest to data files with per-column statistics.

```mermaid
graph TD
    classDef cat  fill:#9b59b6,stroke:#8e44ad,color:#fff
    classDef meta fill:#3498db,stroke:#2980b9,color:#fff
    classDef man  fill:#f39c12,stroke:#d68910,color:#000
    classDef data fill:#2ecc71,stroke:#27ae60,color:#000

    CAT["Catalog (REST / Glue / Hive / JDBC)<br>db.orders → s3://lake/orders/metadata/v42.metadata.json"]:::cat
    CAT --> MJ["v42.metadata.json<br>schemas, partition specs, sort orders,<br>snapshot list, current-snapshot-id"]:::meta
    MJ --> S1["Snapshot 9001 (current)"]:::meta
    MJ -.-> S0["Snapshot 9000 (previous, for time travel)"]:::meta
    S1 --> ML["snap-9001 manifest list (Avro)<br>one entry per manifest + partition value ranges"]:::man
    ML --> M1["manifest A (Avro)<br>data files + per-column min/max, null counts"]:::man
    ML --> M2["manifest B (Avro)"]:::man
    M1 --> D1["data/ts_day=2026-12-07/00001.parquet"]:::data
    M1 --> D2["data/ts_day=2026-12-08/00002.parquet"]:::data
    M2 --> D3["data/ts_day=2026-12-08/00003.parquet"]:::data
    M2 --> DEL["delete file / deletion vector<br>(row-level deletes, merge-on-read)"]:::data
```

**Why reads get faster, not slower:** planning a query reads the manifest list first and skips any manifest whose partition range can't match the filter, then skips individual data files whose column min/max stats can't match. On a large table that typically eliminates the great majority of files without ever listing a directory.

<div class="quiz-card">
  <p class="quiz-q">A query filters on <code>WHERE order_id = 12345</code>, and the table isn't partitioned by order_id. How can Iceberg still avoid reading most data files?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Manifests store per-file column statistics — min/max values and null counts for each column. The planner skips every data file whose <code>order_id</code> range can't contain 12345. It works best when data is sorted or clustered by that column (a table sort order, or compaction with sorting); with random order, every file's min/max range is wide and fewer files can be skipped.</div>
</div>

---

## How a Commit Works

Writers never modify files in place. A commit writes **new** data files and **new** metadata, then makes it visible with one atomic operation: a compare-and-swap of the table's metadata pointer in the catalog.

```mermaid
sequenceDiagram
    participant W as Writer (Spark job)
    participant S3 as Object storage
    participant C as Catalog

    W->>C: load table: current = v42.metadata.json
    W->>S3: write new Parquet data files
    W->>S3: write new manifest(s) + manifest list
    W->>S3: write v43.metadata.json (new snapshot 9002)
    W->>C: commit: swap pointer v42 to v43, only if still v42
    alt nobody else committed
        C-->>W: OK, readers now see snapshot 9002
    else another writer committed v43 first
        C-->>W: conflict
        W->>W: reload, check whether the other commit conflicts with ours
        W->>C: retry with v44 (no data rewrite if no logical conflict)
    end
```

<div class="stepper">
  <div class="stepper-panels">
    <div class="stepper-panel active">
      <strong>1. Read the current state.</strong> The writer asks the catalog for the table's current metadata location. Concurrent readers keep using whatever snapshot they started with — nothing they see will change underneath them.
    </div>
    <div class="stepper-panel">
      <strong>2. Write data, then metadata.</strong> New Parquet files go to object storage, followed by new manifests, a manifest list and a new <code>metadata.json</code>. None of it is visible yet — it's just unreferenced files.
    </div>
    <div class="stepper-panel">
      <strong>3. Atomic swap.</strong> The catalog swaps the pointer from v42 to v43 only if it still points at v42. That single compare-and-swap is the whole transaction: readers see either all of the commit or none of it.
    </div>
    <div class="stepper-panel">
      <strong>4. Conflict → retry.</strong> If another writer won the race, the writer reloads the new state and validates: two appends never conflict, so it just rewrites metadata and retries. Overlapping deletes/updates on the same files fail the commit instead of silently losing data.
    </div>
    <div class="stepper-panel">
      <strong>5. Failed jobs leave orphans.</strong> A writer that crashes after step 2 leaves files that no snapshot references. They're invisible to readers but cost storage until <code>remove_orphan_files</code> cleans them up.
    </div>
  </div>
  <div class="stepper-controls">
    <button class="stepper-prev">← Prev</button>
    <span class="stepper-dots"></span>
    <span class="stepper-label"></span>
    <button class="stepper-next">Next →</button>
  </div>
</div>

This is why the **catalog** matters so much: it's the only component that must support an atomic compare-and-swap. Options include the **REST catalog spec** (implemented by Apache Polaris, Unity Catalog, Lakekeeper, Nessie, Gravitino and the managed services), AWS Glue, Hive Metastore and JDBC. Managed Iceberg services — AWS **S3 Tables**, BigQuery tables for Apache Iceberg, Snowflake-managed Iceberg tables — bundle the catalog and run table maintenance for you.

<div class="quiz-card">
  <p class="quiz-q">Two Spark jobs append to the same Iceberg table at the same moment. Does one of them fail?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>No. One wins the compare-and-swap; the other gets a conflict, reloads the table, sees that two appends don't touch the same data, writes a new metadata file that includes both sets of files, and retries — without rewriting its Parquet files. Commits only fail when the operations genuinely conflict, such as two jobs deleting or updating rows in the same data files.</div>
</div>

---

## Hidden Partitioning and Partition Evolution

Iceberg partitions with **transforms** of real columns, and records the transform in metadata. Queries filter on the column; Iceberg works out which partitions match.

```sql
CREATE TABLE lake.db.orders (
  order_id BIGINT, customer_id BIGINT, amount DECIMAL(12,2), ts TIMESTAMP)
USING iceberg
PARTITIONED BY (days(ts), bucket(16, customer_id));

-- No ts_day column needed in the query — Iceberg maps ts to days(ts) partitions
SELECT sum(amount) FROM lake.db.orders
WHERE ts >= TIMESTAMP '2026-12-01 00:00:00';

-- Traffic grew: switch to hourly partitions for NEW data only (no rewrite)
ALTER TABLE lake.db.orders REPLACE PARTITION FIELD days(ts) WITH hours(ts);
```

```mermaid
graph LR
    classDef old fill:#95a5a6,stroke:#7f8c8d,color:#000
    classDef new fill:#3498db,stroke:#2980b9,color:#fff
    classDef q   fill:#2ecc71,stroke:#27ae60,color:#000

    Q["WHERE ts >= 2026-12-01"]:::q --> P1["Spec 0 files: days(ts)<br>written before the change"]:::old
    Q --> P2["Spec 1 files: hours(ts)<br>written after the change"]:::new
    P1 --> R["Planner prunes each file with its own spec"]:::q
    P2 --> R
```

Each data file remembers which partition spec wrote it, so old and new layouts coexist in one table and the planner prunes each with its own rule. Hive-style tables would need the whole table rewritten.

---

## Time Travel, Deletes and Table Maintenance

```sql
-- Query an old snapshot (audits, reproducing an ML training set, debugging a bad write)
-- Trino syntax shown; Spark SQL drops the FOR: ... TIMESTAMP AS OF '2026-12-07 00:00:00' / VERSION AS OF 9000
SELECT * FROM lake.db.orders FOR TIMESTAMP AS OF TIMESTAMP '2026-12-07 00:00:00';
SELECT * FROM lake.db.orders FOR VERSION AS OF 9000;

-- Undo a bad write (Spark procedure)
CALL lake.system.rollback_to_snapshot('db.orders', 9000);
```

<div class="tab-group">
  <div class="tab-buttons">
    <button data-tab="cow" class="active">Copy-on-write</button>
    <button data-tab="mor">Merge-on-read</button>
  </div>
  <div class="tab-panels">
    <div class="tab-panel active" data-tab-panel="cow">
      <strong>Update/delete rewrites</strong> every data file containing an affected row. Reads stay as fast as a plain Parquet scan. Best for read-heavy tables with infrequent, batched changes. Set with <code>write.delete.mode</code> / <code>write.update.mode</code> / <code>write.merge.mode = copy-on-write</code>.
    </div>
    <div class="tab-panel" data-tab-panel="mor">
      <strong>Update/delete writes small delete files</strong> (position deletes; in format v3, compact <em>deletion vectors</em> stored in Puffin files) instead of rewriting data. Writes are cheap; readers must merge deletes at query time until compaction folds them in. Best for CDC, streaming upserts and frequent GDPR deletes.
    </div>
  </div>
</div>

Iceberg never deletes anything on its own — every snapshot keeps its files alive for time travel. Without maintenance, storage and planning time grow forever:

| Procedure (Spark `CALL catalog.system.*`) | What it does | Typical cadence |
|---|---|---|
| `rewrite_data_files` | Compacts small files (streaming writers create thousands) and applies delete files; can sort/z-order | Hourly–daily on hot tables |
| `expire_snapshots` | Drops old snapshots and the files only they reference — ends time travel past that point | Daily, keep e.g. 7 days |
| `remove_orphan_files` | Deletes files no snapshot references (crashed writers) — use an `older_than` margin so in-flight commits aren't hit | Weekly |
| `rewrite_manifests` | Re-clusters manifests so planning reads fewer of them | When planning gets slow |

**GDPR gotcha:** a `DELETE` makes rows invisible in the new snapshot, but the bytes still exist in older snapshots' files. The data is only physically gone after compaction rewrites those files **and** `expire_snapshots` removes the snapshots that referenced them.

<div class="quiz-card">
  <p class="quiz-q">You run <code>DELETE FROM orders WHERE customer_id = 42</code> on a merge-on-read table to meet an erasure request. Is the customer's data physically gone?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>No. The delete wrote a delete file (or deletion vector) that hides the rows from the new snapshot, but the original data files still contain them and older snapshots still reference those files. You need compaction (<code>rewrite_data_files</code>) to produce new files without the rows, then <code>expire_snapshots</code> to drop every snapshot that still points at the old files; only then can the old files be deleted.</div>
</div>

---

## Iceberg vs Delta Lake vs Hudi

| | Apache Iceberg | Delta Lake | Apache Hudi |
|---|---|---|---|
| Origin | Netflix (2017), Apache | Databricks (2019), Linux Foundation | Uber (2016), Apache |
| Metadata | Tree of metadata/manifest files + catalog pointer | `_delta_log` JSON commits + Parquet checkpoints | Timeline of instants in `.hoodie/` |
| Engine support | Broadest: Spark, Trino, Flink, Snowflake, BigQuery, Athena, DuckDB, ClickHouse… | Strongest in Databricks/Spark; others via connectors | Spark/Flink-centric, strong upsert/CDC tooling |
| Partition evolution | Yes, metadata-only | Liquid clustering instead of partitions | Limited |
| Interop | — | Delta **UniForm** writes Iceberg metadata too | Apache XTable translates between formats |

In 2026 the practical default for a new, multi-engine lakehouse is Iceberg with a REST catalog; Delta remains the natural choice inside Databricks, and UniForm/XTable exist precisely because organizations run both.
