# Vitess — Horizontal Sharding for MySQL

A single MySQL primary eventually runs out of room: write throughput, dataset size, replication lag or backup/restore time hit a wall that a bigger instance can't fix. **Vitess** (created at YouTube in 2010, CNCF graduated, the engine behind PlanetScale and used at Slack, GitHub, Shopify and HubSpot) shards MySQL horizontally while applications keep talking to what looks like one MySQL server. It complements [MySQL Internals](./mysql-internals.md): each shard is ordinary InnoDB with ordinary binlog replication; Vitess adds routing, resharding and failover around it.

<div class="quiz-progress" data-quiz-progress>
  <span class="quiz-progress-label">0/0 checks</span>
  <span class="quiz-progress-bar"><span class="quiz-progress-fill"></span></span>
</div>

---

## Architecture

```mermaid
graph TD
    classDef app   fill:#3498db,stroke:#2980b9,color:#fff
    classDef gate  fill:#9b59b6,stroke:#8e44ad,color:#fff
    classDef topo  fill:#f39c12,stroke:#d68910,color:#000
    classDef tab   fill:#2ecc71,stroke:#27ae60,color:#000
    classDef ctl   fill:#95a5a6,stroke:#7f8c8d,color:#000

    APP["Application<br>(any MySQL driver, port 3306)"]:::app --> VTG["VTGate (stateless, N replicas)<br>parses SQL, plans with VSchema, routes"]:::gate
    VTG --> TOPO["Topology server (etcd)<br>keyspaces, shards, tablet locations, VSchema"]:::topo
    subgraph K["Keyspace commerce, 2 shards"]
        subgraph S1["Shard -80"]
            P1["VTTablet + mysqld PRIMARY"]:::tab
            R1["VTTablet + mysqld REPLICA"]:::tab
            P1 -->|binlog| R1
        end
        subgraph S2["Shard 80-"]
            P2["VTTablet + mysqld PRIMARY"]:::tab
            R2["VTTablet + mysqld REPLICA"]:::tab
            P2 -->|binlog| R2
        end
    end
    VTG --> P1 & R1 & P2 & R2
    VTORC["VTOrc: detects dead primaries, runs failover"]:::ctl -.-> S1 & S2
    VTCTLD["vtctld / vtctldclient: admin, workflows, schema"]:::ctl -.-> TOPO
```

| Component | Role |
|---|---|
| **VTGate** | Stateless proxy speaking the MySQL protocol. Uses the VSchema to send each query to one shard, several shards, or all of them (scatter), and merges results |
| **VTTablet** | Sidecar next to every `mysqld`. Connection pooling, query killing/limits, health reporting, replication management, and the VReplication engine |
| **Topology server** | Usually etcd. Holds cluster metadata: which tablets serve which shard, and the VSchema. Not on the query path — VTGate caches it |
| **VTOrc** | Built-in failover controller (Orchestrator's successor inside Vitess): detects a dead primary and promotes a replica (reparent) |
| **vtctld / vtctldclient** | Admin API/CLI: create keyspaces, apply schema/VSchema, run MoveTables and Reshard workflows |

<div class="quiz-card">
  <p class="quiz-q">The etcd topology server goes down for two minutes. Do application queries keep working?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Yes, for normal traffic. The topology server isn't on the query path — VTGate caches tablet locations and the VSchema and keeps routing. What stops working is anything that changes topology: reparenting/failover, resharding workflows, schema and VSchema changes, and new VTGates or tablets discovering the cluster.</div>
</div>

---

## Keyspaces, Shards and Vindexes

A **keyspace** is a logical database. In a sharded keyspace every row gets a **keyspace ID** (a byte string) computed by the table's **primary vindex** from a column — usually the tenant or user ID. Each **shard** owns a contiguous range of keyspace IDs, written in hex: `-80` is the lower half of the space, `80-` the upper half.

```json
{
  "sharded": true,
  "vindexes": {
    "xxhash": { "type": "xxhash" },
    "order_customer_lookup": {
      "type": "consistent_lookup_unique",
      "params": { "table": "commerce.order_lookup", "from": "order_id", "to": "keyspace_id" },
      "owner": "orders"
    }
  },
  "tables": {
    "customers": { "column_vindexes": [ { "column": "customer_id", "name": "xxhash" } ] },
    "orders": {
      "column_vindexes": [
        { "column": "customer_id", "name": "xxhash" },
        { "column": "order_id",    "name": "order_customer_lookup" }
      ]
    }
  }
}
```

Sharding `orders` by `customer_id` (not `order_id`) **co-locates** each customer's orders with their customer row, so the hot paths stay single-shard:

<div class="tab-group">
  <div class="tab-buttons">
    <button data-tab="single" class="active">Single-shard</button>
    <button data-tab="lookup">Lookup vindex</button>
    <button data-tab="scatter">Scatter</button>
  </div>
  <div class="tab-panels">
    <div class="tab-panel active" data-tab-panel="single">
      <code>SELECT * FROM orders WHERE customer_id = 42</code> — VTGate hashes 42, finds the one shard owning that keyspace ID, and sends the query there. Joins between <code>customers</code> and <code>orders</code> on <code>customer_id</code> also run entirely inside that shard. This is the shape a Vitess schema should make common.
    </div>
    <div class="tab-panel" data-tab-panel="lookup">
      <code>SELECT * FROM orders WHERE order_id = 9001</code> — no primary-vindex column in the filter, but the <code>order_customer_lookup</code> vindex maps order_id → keyspace ID through a lookup table (itself a Vitess table). One extra lookup, then a single-shard query. Lookup vindexes cost an extra write on every insert.
    </div>
    <div class="tab-panel" data-tab-panel="scatter">
      <code>SELECT count(*) FROM orders WHERE amount > 100</code> — no vindex can narrow it, so VTGate sends it to <em>every</em> shard and merges. Fine for occasional analytics; a problem if it's on a hot path, because its latency is the slowest shard's and its load multiplies with the shard count.
    </div>
  </div>
</div>

**Transactions:** single-shard transactions are full InnoDB ACID. A transaction touching several shards runs in `MULTI` mode by default — each shard commits separately, so a failure mid-commit can leave a partial result. An atomic two-phase-commit mode (`TWOPC`) exists but adds latency and has restrictions. Good Vitess schema design makes cross-shard transactions rare.

<div class="quiz-card">
  <p class="quiz-q">Why shard <code>orders</code> by <code>customer_id</code> rather than by its own primary key <code>order_id</code>?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>So a customer's orders live on the same shard as the customer row. Most queries ("this customer's orders", joins between customers and orders, a transaction that updates both) then stay single-shard, with full InnoDB transactions and no scatter. Sharding by order_id would spread one customer's orders across every shard, making those queries scatter and those transactions cross-shard. Lookups by order_id are handled with a lookup vindex.</div>
</div>

---

## Resharding Online with VReplication

The reason teams adopt Vitess is that **splitting a shard is a routine, online operation**. VReplication — a binlog-based copy-and-stream engine inside VTTablet — powers `Reshard` (split/merge shards), `MoveTables` (move tables to another keyspace, e.g. out of an unsharded legacy DB), `Materialize` and online schema changes.

```mermaid
sequenceDiagram
    participant Op as vtctldclient
    participant Src as Shard 80- (source)
    participant T1 as Shard 80-c0 (target)
    participant T2 as Shard c0- (target)
    participant VTG as VTGate

    Op->>T1: Reshard create (80- into 80-c0, c0-)
    Src->>T1: copy phase: rows with keyspace IDs in 80..c0
    Src->>T2: copy phase: rows with keyspace IDs in c0..ff
    Src-->>T1: then stream binlog events (catch up, stay in sync)
    Src-->>T2: stream binlog events
    Op->>Op: VDiff: compare source vs targets row by row
    Op->>VTG: SwitchTraffic --tablet-types=rdonly,replica (reads first)
    Op->>VTG: SwitchTraffic (primary: writes briefly paused, then moved)
    Note over Src,T2: reverse replication keeps the source in sync, so ReverseTraffic can roll back
    Op->>Op: Complete: stop streams, source shard retired
```

<div class="stepper">
  <div class="stepper-panels">
    <div class="stepper-panel active">
      <strong>1. Create targets.</strong> Bring up tablets for shards <code>80-c0</code> and <code>c0-</code>, then <code>vtctldclient Reshard --workflow split80 --target-keyspace commerce create --source-shards '80-' --target-shards '80-c0,c0-'</code>. Production traffic is untouched.
    </div>
    <div class="stepper-panel">
      <strong>2. Copy, then stream.</strong> VReplication copies existing rows to the right target by keyspace ID, then tails the source's binlog so the targets stay current. This can run for hours or days on big shards.
    </div>
    <div class="stepper-panel">
      <strong>3. Verify.</strong> <code>VDiff</code> compares source and targets row by row. Don't switch until it's clean.
    </div>
    <div class="stepper-panel">
      <strong>4. Switch reads, then writes.</strong> <code>SwitchTraffic</code> moves replica/rdonly reads first (easy to undo), then primary writes. For writes, VTGate briefly buffers queries while the last binlog events are applied — typically a pause of seconds, not an outage.
    </div>
    <div class="stepper-panel">
      <strong>5. Keep an escape hatch, then complete.</strong> After switching, Vitess replicates <em>back</em> to the old shard, so <code>ReverseTraffic</code> can roll back if the new layout misbehaves. Once confident, <code>Complete</code> tears down the workflow and the old shard can be removed.
    </div>
  </div>
  <div class="stepper-controls">
    <button class="stepper-prev">← Prev</button>
    <span class="stepper-dots"></span>
    <span class="stepper-label"></span>
    <button class="stepper-next">Next →</button>
  </div>
</div>

<div class="quiz-card">
  <p class="quiz-q">Writes have just been switched to the new shards and error rates rise. Can you go back without losing the writes made since the switch?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Yes, as long as the workflow hasn't been completed. When traffic switches, Vitess starts reverse replication from the new shards back to the original one, so the old shard keeps receiving every new write. <code>ReverseTraffic</code> moves traffic back to it with nothing lost. After <code>Complete</code>, the reverse streams and the rollback path are gone.</div>
</div>

---

## Running Vitess, and When Not To

- **On Kubernetes:** the `vitess-operator` manages cells, keyspaces, shards, tablets (each a pod with `vttablet` + `mysqld` containers and a PVC), VTGate deployments and backups to object storage. Managed: PlanetScale.
- **Failover:** VTOrc detects a dead primary and runs an emergency reparent to the most advanced replica; planned maintenance uses `PlannedReparentShard`. Use semi-sync replication (`durability_policy: semi_sync`) so an acknowledged write exists on at least one replica before failover.
- **Online DDL:** `ALTER` statements submitted with `ddl_strategy='vitess'` run as VReplication-based shadow-table migrations (like gh-ost) that can be throttled, cancelled and reverted.

| Choose | When |
|---|---|
| **Single MySQL + replicas** | Fits on one primary with headroom; read scaling via replicas is enough |
| **Vitess** | MySQL compatibility matters, data or write rate is past one primary, and you want online resharding rather than an application rewrite |
| **Distributed SQL (TiDB, CockroachDB, Spanner, YugabyteDB)** | You want automatic range sharding and distributed ACID transactions by default, and can accept a non-MySQL storage engine and different performance characteristics |
| **App-level sharding** | Very simple key-based access and a team willing to own routing, resharding and failover tooling itself |
