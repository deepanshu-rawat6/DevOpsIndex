# Apache Pulsar Internals

Pulsar (built at Yahoo, Apache top-level project since 2018) solves the same problem as Kafka — a durable, replicated, ordered log with pub/sub on top — but splits the system in two: **stateless brokers** that serve clients and **Apache BookKeeper** nodes ("bookies") that store data. Almost every operational difference from Kafka comes from that split. Read [Kafka Internals](./kafka-internals.md) first; this guide is written as a comparison.

<div class="quiz-progress" data-quiz-progress>
  <span class="quiz-progress-label">0/0 checks</span>
  <span class="quiz-progress-bar"><span class="quiz-progress-fill"></span></span>
</div>

---

## Architecture: Compute and Storage Separated

```mermaid
graph TD
    classDef cli  fill:#3498db,stroke:#2980b9,color:#fff
    classDef brk  fill:#9b59b6,stroke:#8e44ad,color:#fff
    classDef bk   fill:#2ecc71,stroke:#27ae60,color:#000
    classDef meta fill:#f39c12,stroke:#d68910,color:#000
    classDef tier fill:#95a5a6,stroke:#7f8c8d,color:#000

    P["Producers"]:::cli --> B1
    C["Consumers"]:::cli --> B2
    subgraph BROKERS["Brokers (stateless: own topics, cache, dispatch)"]
        B1["Broker 1<br>owns bundles A, C"]:::brk
        B2["Broker 2<br>owns bundle B"]:::brk
        B3["Broker 3"]:::brk
    end
    subgraph BOOKIES["BookKeeper bookies (durable storage)"]
        K1["Bookie 1<br>journal + ledger storage"]:::bk
        K2["Bookie 2"]:::bk
        K3["Bookie 3"]:::bk
        K4["Bookie 4"]:::bk
    end
    B1 -->|"write entry to Qw bookies"| K1 & K2 & K3
    B2 --> K2 & K3 & K4
    META["Metadata store (ZooKeeper, or Oxia)<br>topic ownership, ledger lists, config"]:::meta
    BROKERS -.-> META
    BOOKIES -.-> META
    K4 -.->|"old ledgers offloaded"| S3["Tiered storage (S3 / GCS)"]:::tier
```

| | Kafka | Pulsar |
|---|---|---|
| Who stores data | Broker owns partition replicas on its own disks | Bookies store data; brokers hold none |
| Unit of storage | Partition replica = sequence of segment files on one broker | Topic = **managed ledger** = sequence of **ledgers**, each striped across several bookies |
| Broker failure | Leadership moves to an ISR replica; replacement broker must re-replicate its partitions | Another broker takes ownership of the topic bundles in seconds — no data to copy |
| Adding capacity | New broker gets nothing until partitions are reassigned (data copied) | New bookies receive new ledgers immediately; new brokers take bundles immediately |
| Metadata | KRaft quorum inside Kafka | External store: ZooKeeper, or **Oxia** (Pulsar's scalable metadata store) |

<div class="quiz-card">
  <p class="quiz-q">A Pulsar broker serving 2,000 topics dies. Why does recovery take seconds rather than the minutes-to-hours a Kafka broker replacement can need?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Because the broker held no data. Its topics' messages live in ledgers on the bookies. Recovery is a metadata operation: other brokers acquire ownership of the dead broker's bundles, fence its last open ledgers, open new ones and resume serving. In Kafka, a broker's partition replicas are on its own disks, so a replacement broker has to re-replicate them before it's back to full redundancy.</div>
</div>

---

## How a Write Becomes Durable

Each topic partition is a **managed ledger**: an ordered list of ledgers. Only the newest ledger is open for writes; it's rolled over by size or time. Every ledger is written with three settings:

- **Ensemble size (E)** — how many bookies the ledger is striped across
- **Write quorum (Qw)** — how many bookies each entry is written to
- **Ack quorum (Qa)** — how many must acknowledge before the write counts

```mermaid
sequenceDiagram
    participant P as Producer
    participant B as Broker (topic owner)
    participant K1 as Bookie 1
    participant K2 as Bookie 2
    participant K3 as Bookie 3

    P->>B: send(msg)
    Note over B: ledger 17, E=3 Qw=3 Qa=2
    par write to Qw bookies
        B->>K1: addEntry(ledger 17, entry 512)
        B->>K2: addEntry(ledger 17, entry 512)
        B->>K3: addEntry(ledger 17, entry 512)
    end
    K1-->>B: ack (fsync'd to journal)
    K2-->>B: ack
    Note over B: Qa=2 reached
    B-->>P: ack, MessageId(17:512)
    K3-->>B: ack (late, fine)
```

A bookie appends each entry to its **journal** (a write-ahead log, ideally on a dedicated SSD) and fsyncs before acking, then later writes it into **ledger storage** sorted for reads. With E > Qw, consecutive entries stripe across different subsets of bookies, spreading load. If a bookie fails, BookKeeper's **auto-recovery** re-replicates its ledger fragments from the surviving copies to other bookies — in the background, without involving brokers.

<div class="quiz-card">
  <p class="quiz-q">With E=3, Qw=3, Qa=2, one bookie is slow. Does producer latency suffer?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Mostly no. The broker acks the producer as soon as 2 of the 3 bookies (Qa) have fsync'd the entry, so one slow bookie is masked by the other two. Latency only suffers if two bookies are slow at once. If a bookie fails outright, the broker replaces it in the ensemble for new entries (ensemble change) and auto-recovery restores the third copy of older entries.</div>
</div>

---

## Subscriptions: Streaming and Queuing in One

Kafka consumers in a group split *partitions*; Pulsar subscriptions can also split *messages*. A subscription is a named cursor on a topic, and its **type** decides how messages are dispatched:

<div class="toggle-switch">
  <div class="toggle-buttons">
    <button data-toggle-opt="exclusive" class="active state-ok">Exclusive</button>
    <button data-toggle-opt="failover" class="state-ok">Failover</button>
    <button data-toggle-opt="shared" class="state-warn">Shared</button>
    <button data-toggle-opt="keyshared" class="state-warn">Key_Shared</button>
  </div>
  <div class="toggle-panel active" data-toggle-panel="exclusive">
    One consumer only; a second attach is rejected. Strict ordering. The default.
  </div>
  <div class="toggle-panel" data-toggle-panel="failover">
    Several consumers attach; one is active per partition, the others are hot standbys that take over if it disconnects. Ordered — the closest to a Kafka consumer group.
  </div>
  <div class="toggle-panel" data-toggle-panel="shared">
    Messages are round-robined across all consumers, acknowledged <em>individually</em>. Scale consumers beyond the partition count, like a work queue. No ordering guarantee. Supports negative acks, redelivery delays, retry topics and dead-letter topics natively.
  </div>
  <div class="toggle-panel" data-toggle-panel="keyshared">
    Like Shared, but all messages with the same key go to the same consumer — per-key ordering with more consumers than partitions.
  </div>
</div>

Because acks are per message, Pulsar tracks an **individual ack set** per subscription in addition to the mark-delete position (everything before it is acked). A consumer that acks out of order leaves "holes" that must be stored; very large ack-hole sets are a classic Pulsar memory/metadata issue.

Kafka has narrowed this gap: **Queues for Kafka** (share groups, KIP-932) — early access in 4.0, production-ready in 4.2 — adds per-record acknowledgement and consumers-beyond-partitions to Kafka itself.

<div class="quiz-card">
  <p class="quiz-q">A topic has 4 partitions and a burst of slow, independent jobs needs 40 consumers. Which Pulsar subscription type fits, and what do you give up?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Shared: messages are dispatched to all 40 consumers regardless of partition count and acked one by one, so slow jobs don't block each other. You give up ordering. If you need ordering per entity (e.g. per order ID), Key_Shared keeps same-key messages on one consumer while still using all 40.</div>
</div>

---

## Tenancy, Geo-Replication and Tiered Storage

- **Multi-tenancy is built in:** topics are named `persistent://tenant/namespace/topic`. Quotas, retention, auth, backlog limits and geo-replication are policies on the **namespace**. Namespaces are split into **bundles** (hash ranges of topics) — the unit brokers own and the load balancer moves.
- **Geo-replication:** enable a namespace for several clusters and brokers replicate messages asynchronously between them, without a separate MirrorMaker-style deployment.
- **Tiered storage:** closed ledgers can be offloaded to S3/GCS/Azure Blob automatically by size or age; consumers read old data from object storage transparently. (Kafka gained production-ready tiered storage in 3.9.)

```bash
pulsar-admin tenants create acme
pulsar-admin namespaces create acme/payments --bundles 16
pulsar-admin namespaces set-retention acme/payments --size 500G --time 7d
pulsar-admin namespaces set-offload-threshold acme/payments --size 50G
pulsar-admin topics create-partitioned-topic persistent://acme/payments/events -p 8
pulsar-admin topics stats-internal persistent://acme/payments/events-partition-0   # ledgers, cursors
```

---

## Pulsar or Kafka?

| Consider Pulsar when | Stay with Kafka when |
|---|---|
| Many tenants/teams on one cluster with per-namespace isolation | You rely on the Kafka ecosystem: Kafka Streams, Connect, ksqlDB, Flink/Kafka integrations, managed MSK/Confluent |
| Hundreds of thousands to millions of topics | A moderate number of high-throughput topics |
| Elastic scaling of storage and serving independently, fast broker recovery | You want the simplest possible footprint (KRaft = one system; Pulsar = brokers + bookies + metadata store) |
| Built-in geo-replication and queue semantics (Shared/Key_Shared, DLQ) | Queue semantics are covered by Kafka share groups (4.2+) |

The trade-off is operational: Pulsar has more moving parts (three tiers, BookKeeper tuning, journal disks), and a smaller ecosystem and talent pool than Kafka.
