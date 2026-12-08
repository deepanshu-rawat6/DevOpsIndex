# Apache Kafka — VM Cluster Setup

Three-node Kafka 4.x cluster on bare-metal VMs in KRaft mode (no ZooKeeper): controller quorum, broker configuration, topic management, producer/consumer tuning, JVM G1GC, JMX Prometheus monitoring, and MirrorMaker 2 for cross-datacenter replication.

<div class="quiz-progress" data-quiz-progress>
  <span class="quiz-progress-label">0/0 checks</span>
  <span class="quiz-progress-bar"><span class="quiz-progress-fill"></span></span>
</div>

---

## Cluster Architecture

Kafka 4.x runs **only in KRaft mode** — ZooKeeper support was removed in 4.0 (March 2025). On a 3-node cluster every node runs in *combined* mode: one JVM is both a broker (serving clients and replicating partitions) and a controller (a voter in the Raft quorum that owns cluster metadata).

```mermaid
graph TD
    classDef ctrl fill:#f39c12,stroke:#d68910,color:#fff
    classDef broker fill:#3498db,stroke:#2980b9,color:#fff
    classDef producer fill:#27ae60,stroke:#1e8449,color:#fff
    classDef consumer fill:#9b59b6,stroke:#7d3c98,color:#fff

    subgraph N1["Node 1 (10.0.0.1) node.id=1"]
        C1["Controller (Raft voter) :9094"]:::ctrl
        B1["Broker :9092 client / :9093 replication"]:::broker
    end
    subgraph N2["Node 2 (10.0.0.2) node.id=2"]
        C2["Controller (Raft voter) :9094"]:::ctrl
        B2["Broker :9092 / :9093"]:::broker
    end
    subgraph N3["Node 3 (10.0.0.3) node.id=3"]
        C3["Controller (Raft voter) :9094"]:::ctrl
        B3["Broker :9092 / :9093"]:::broker
    end

    C1 <-->|"Raft: __cluster_metadata"| C2
    C2 <-->|"Raft"| C3
    C1 <-->|"Raft"| C3
    C1 -.->|"metadata fetch"| B1 & B2 & B3

    P["Producers (port 9092)"]:::producer --> B1
    P --> B2
    C["Consumers (port 9092)"]:::consumer --> B1
    C --> B3

    B1 <-->|"replication :9093"| B2
    B2 <-->|"replication :9093"| B3
    B1 <-->|"replication :9093"| B3
```

**Combined vs dedicated controllers:** combined mode is fine for small clusters (3–5 nodes) — it's the KRaft equivalent of co-locating ZooKeeper with brokers, without a second system to run. For larger clusters (roughly 10+ brokers) or strict latency SLOs, run 3 (or 5) **dedicated** controller nodes (`process.roles=controller`) so a broker under heavy load or a long GC pause can't stall metadata operations. Put `metadata.log.dir` on a different disk from `log.dirs` either way.

**Coming from ZooKeeper?** An existing ZooKeeper-based cluster cannot be upgraded to 4.x in place — see [§5 Migrating a legacy ZooKeeper cluster](#5-migrating-a-legacy-zookeeper-cluster).

---

## 1. Prerequisites

Ubuntu 24.04 / Debian 12 on all three VMs. Kafka 4.x brokers require Java 17 or newer (Java 11 support for brokers was dropped in 4.0; Java 8 is gone entirely).

```bash
# Install Java 17 (all brokers)
apt-get update
apt-get install -y openjdk-17-jdk-headless

# Verify
java -version
# openjdk 17.x.x

# Create kafka user (no login shell)
useradd -r -s /sbin/nologin kafka

# Download Kafka (adjust version as needed)
KAFKA_VERSION=4.4.0     # 4.x = KRaft only; check kafka.apache.org/downloads for the latest
SCALA_VERSION=2.13
wget https://downloads.apache.org/kafka/${KAFKA_VERSION}/kafka_${SCALA_VERSION}-${KAFKA_VERSION}.tgz
tar -xzf kafka_${SCALA_VERSION}-${KAFKA_VERSION}.tgz -C /opt/
ln -s /opt/kafka_${SCALA_VERSION}-${KAFKA_VERSION} /opt/kafka
chown -R kafka:kafka /opt/kafka

# Create data directories (use a dedicated disk for kafka-logs)
mkdir -p /data/kafka-logs /data/kraft-metadata
chown -R kafka:kafka /data/kafka-logs /data/kraft-metadata
```

OS tuning — apply on all nodes before starting any services:

```bash
# /etc/sysctl.d/99-kafka.conf
cat > /etc/sysctl.d/99-kafka.conf <<'EOF'
# Kafka relies heavily on the OS page cache for throughput
vm.swappiness = 1
net.core.rmem_max = 134217728
net.core.wmem_max = 134217728
net.ipv4.tcp_rmem = 4096 65536 134217728
net.ipv4.tcp_wmem = 4096 65536 134217728
net.ipv4.tcp_slow_start_after_idle = 0
fs.file-max = 1000000
EOF
sysctl --system

# Increase open file limits
cat >> /etc/security/limits.conf <<'EOF'
kafka  soft  nofile  1000000
kafka  hard  nofile  1000000
EOF
```

**Page cache is Kafka's buffer:** Kafka producers write to the OS page cache; the OS flushes to disk asynchronously. Consumers read from the page cache if the data is recent (zero-copy path via `sendfile()`). `vm.swappiness=1` avoids evicting the page cache to swap, which would collapse throughput.

---

## 2. Firewall Rules

Open ports between all cluster nodes. Clients only need port 9092; 9093 carries replication between brokers and 9094 the KRaft controller quorum.

<div class="tab-group">
  <div class="tab-buttons">
    <button data-tab="fw-ufw" class="active">ufw</button>
    <button data-tab="fw-firewalld">firewalld</button>
    <button data-tab="fw-iptables">iptables</button>
  </div>
  <div class="tab-panels">
    <div class="tab-panel active" data-tab-panel="fw-ufw">

```bash
# On every node — 9092 clients, 9093 inter-broker replication, 9094 KRaft controller quorum
for PEER in 10.0.0.1 10.0.0.2 10.0.0.3; do
  ufw allow from $PEER to any port 9092 proto tcp comment "Kafka client"
  ufw allow from $PEER to any port 9093 proto tcp comment "Kafka replication"
  ufw allow from $PEER to any port 9094 proto tcp comment "KRaft controller"
done
ufw reload
```

    </div>
    <div class="tab-panel" data-tab-panel="fw-firewalld">

```bash
# On every node
for PEER in 10.0.0.1/32 10.0.0.2/32 10.0.0.3/32; do
  for PORT in 9092 9093 9094; do
    firewall-cmd --permanent --add-rich-rule="rule family=ipv4 source address=$PEER port protocol=tcp port=$PORT accept"
  done
done
firewall-cmd --reload
```

    </div>
    <div class="tab-panel" data-tab-panel="fw-iptables">

```bash
# On every node
for PEER in 10.0.0.1 10.0.0.2 10.0.0.3; do
  for PORT in 9092 9093 9094; do
    iptables -A INPUT -s $PEER/32 -p tcp --dport $PORT -j ACCEPT
  done
done
iptables-save > /etc/iptables/rules.v4
```

    </div>
  </div>
</div>

**Connection check — verify before continuing:**

```bash
# From node-2: check the controller port on node-1 (nothing listens yet — expect "refused", not a timeout)
nc -zv 10.0.0.1 9094
# A timeout means a firewall is dropping packets; "connection refused" means the path is open.
```

---

## 3. KRaft Configuration

KRaft needs three things that ZooKeeper used to provide: a **cluster ID**, a fixed set of **controller voters**, and **formatted storage** that records both.

```mermaid
sequenceDiagram
    participant Admin
    participant N1 as Node 1
    participant N2 as Node 2
    participant N3 as Node 3

    Admin->>Admin: kafka-storage.sh random-uuid (once)
    Admin->>N1: kafka-storage.sh format -t UUID -c server.properties
    Admin->>N2: format with the same UUID
    Admin->>N3: format with the same UUID
    Note over N1,N3: each data dir now holds meta.properties (cluster.id, node.id)
    Admin->>N1: systemctl start kafka
    Admin->>N2: systemctl start kafka
    Admin->>N3: systemctl start kafka
    N1->>N2: VoteRequest (Raft election)
    N3->>N1: Vote granted
    Note over N1: quorum leader = active controller
    N1-->>N2: metadata log replicated
    N1-->>N3: metadata log replicated
    Note over N1,N3: brokers register, partitions can be created
```

`/opt/kafka/config/server.properties` — the same file on each node, changing only `node.id` and `advertised.listeners`:

```properties
# --- Roles & identity (change node.id per node) ---
process.roles=broker,controller
node.id=1                                  # 1, 2, 3 on respective nodes
controller.quorum.voters=1@10.0.0.1:9094,2@10.0.0.2:9094,3@10.0.0.3:9094

# --- Listeners ---
listeners=PLAINTEXT://:9092,REPLICATION://:9093,CONTROLLER://:9094
advertised.listeners=PLAINTEXT://10.0.0.1:9092,REPLICATION://10.0.0.1:9093   # this node's IP
listener.security.protocol.map=PLAINTEXT:PLAINTEXT,REPLICATION:PLAINTEXT,CONTROLLER:PLAINTEXT
inter.broker.listener.name=REPLICATION
controller.listener.names=CONTROLLER

# --- Storage ---
log.dirs=/data/kafka-logs
metadata.log.dir=/data/kraft-metadata      # Raft metadata log; separate disk if possible
num.recovery.threads.per.data.dir=4

# --- Replication defaults ---
default.replication.factor=3
min.insync.replicas=2
offsets.topic.replication.factor=3
transaction.state.log.replication.factor=3
transaction.state.log.min.isr=2

# --- Log retention ---
log.retention.hours=168          # 7 days
log.segment.bytes=1073741824     # 1 GB per segment
log.retention.check.interval.ms=300000

# --- Performance ---
num.network.threads=8
num.io.threads=16
socket.send.buffer.bytes=102400
socket.receive.buffer.bytes=102400
socket.request.max.bytes=104857600
```

Format storage — **once per node, before first start**:

```bash
# On node-1 only: generate the cluster ID and copy it to the other nodes
CLUSTER_ID=$(/opt/kafka/bin/kafka-storage.sh random-uuid)
echo "$CLUSTER_ID"

# On every node, with the same CLUSTER_ID
sudo -u kafka /opt/kafka/bin/kafka-storage.sh format \
  -t "$CLUSTER_ID" \
  -c /opt/kafka/config/server.properties
# Writes meta.properties into log.dirs and metadata.log.dir.
# Re-running on a formatted dir fails unless you pass --ignore-formatted — never re-format a live node.
```

**Static vs dynamic quorum:** `controller.quorum.voters` (above) fixes the voter set in config — simple, and fine when the controllers never change. Since Kafka 3.9 (KIP-853) you can instead use `controller.quorum.bootstrap.servers` and format with `--initial-controllers` / `--standalone`, which lets you add or remove controllers later with `kafka-metadata-quorum.sh add-controller` / `remove-controller` without a full-cluster restart. Choose dynamic if you expect to replace controller hosts.

---

## 4. Broker Service

Systemd unit (`/etc/systemd/system/kafka.service`) — one per node; there is no separate ZooKeeper service anymore:

```ini
[Unit]
Description=Apache Kafka (KRaft, broker+controller)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=kafka
Environment="KAFKA_HEAP_OPTS=-Xms6g -Xmx6g"
Environment="KAFKA_JVM_PERFORMANCE_OPTS=-server -XX:+UseG1GC -XX:MaxGCPauseMillis=20 -XX:InitiatingHeapOccupancyPercent=35"
ExecStart=/opt/kafka/bin/kafka-server-start.sh /opt/kafka/config/server.properties
ExecStop=/opt/kafka/bin/kafka-server-stop.sh
Restart=on-failure
RestartSec=10
LimitNOFILE=1000000

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload
systemctl enable --now kafka

# Verify the controller quorum
/opt/kafka/bin/kafka-metadata-quorum.sh --bootstrap-server 10.0.0.1:9092 describe --status
# LeaderId: 1 (or 2/3), CurrentVoters: [1,2,3], HighWatermark advancing

/opt/kafka/bin/kafka-metadata-quorum.sh --bootstrap-server 10.0.0.1:9092 describe --replication
# Every voter's Lag should be 0 or close to it

# Verify all 3 brokers registered
/opt/kafka/bin/kafka-broker-api-versions.sh --bootstrap-server 10.0.0.1:9092 | grep "id:"
```

**JVM heap sizing rule:** Set `Xms = Xmx` to avoid heap resize pauses. For a node with 32 GB RAM: use 6–8 GB for heap, leave the rest for the OS page cache. The page cache is more valuable than a large heap for Kafka throughput. In combined mode the controller shares this heap, but its metadata footprint is small (tens to hundreds of MB, even for large clusters).

<div class="quiz-card">
  <p class="quiz-q">In a 3-node combined-mode KRaft cluster, node 2 is down for maintenance. Can you still create a topic? What if node 3 also fails?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>With one node down, 2 of 3 controller voters remain — a Raft majority — so the quorum still has a leader and metadata changes like topic creation succeed. With two nodes down, only 1 of 3 voters is left, so there's no majority: the metadata log can't commit, and topic creation, leader elections and broker registration all stall. Partitions whose leader is still alive keep serving reads and writes, but anything that needs a metadata change waits until a second voter returns.</div>
</div>

---

## 5. Migrating a Legacy ZooKeeper Cluster

Many existing clusters still run ZooKeeper mode on Kafka 3.x. Kafka 4.x can't read ZooKeeper metadata, so the migration has to happen **on a 3.x bridge release first** (3.9 is the last and best-supported one):

```mermaid
graph LR
    classDef zk   fill:#f39c12,stroke:#d68910,color:#fff
    classDef mig  fill:#3498db,stroke:#2980b9,color:#fff
    classDef done fill:#2ecc71,stroke:#27ae60,color:#000
    classDef bad  fill:#e74c3c,stroke:#c0392b,color:#fff

    A["Kafka 3.x on ZooKeeper"]:::zk --> B["Rolling upgrade to 3.9 (still ZK)"]:::zk
    B --> C["Deploy 3 KRaft controllers with zookeeper.metadata.migration.enable=true"]:::mig
    C --> D["Roll brokers with migration enabled: metadata copied ZK to KRaft (dual-write)"]:::mig
    D --> E["Roll brokers into KRaft mode, remove zookeeper.connect"]:::mig
    E --> F["Finalize: remove migration flags from controllers, decommission ZooKeeper"]:::done
    F --> G["Rolling upgrade to 4.x"]:::done
    A -.->|"direct upgrade to 4.x"| X["Not possible: 4.x has no ZooKeeper code"]:::bad
```

Until the finalize step you can roll back to ZooKeeper; after it, you can't. Clusters older than 3.4 (or on ZooKeeper older than 3.8) need an intermediate upgrade before they can reach 3.9 — follow the "Upgrading" section of the Kafka docs for your exact starting version.

---

## 6. Topic Management

```bash
# Create a topic: 12 partitions, replication factor 3
/opt/kafka/bin/kafka-topics.sh --bootstrap-server 10.0.0.1:9092 \
  --create --topic events \
  --partitions 12 \
  --replication-factor 3 \
  --config retention.ms=604800000 \
  --config min.insync.replicas=2

# List topics
/opt/kafka/bin/kafka-topics.sh --bootstrap-server 10.0.0.1:9092 --list

# Describe topic (shows partition leaders and ISR)
/opt/kafka/bin/kafka-topics.sh --bootstrap-server 10.0.0.1:9092 \
  --describe --topic events

# Alter retention
/opt/kafka/bin/kafka-configs.sh --bootstrap-server 10.0.0.1:9092 \
  --entity-type topics --entity-name events \
  --alter --add-config retention.ms=86400000
```

**Partition count planning:** Partitions = max parallelism for consumers in the same group. Rule of thumb: partitions = target consumer count × 2. More partitions increase end-to-end latency slightly (more leader election work) and use more file descriptors (each partition = 1 file per segment). Don't over-partition; 12–100 partitions per topic covers most use cases.

---

## 7. Producer / Consumer Tuning

Key producer configs for throughput vs. latency tradeoff:

```properties
# High-throughput producer
acks=all                         # wait for all ISR replicas (durability)
retries=2147483647
enable.idempotence=true
max.in.flight.requests.per.connection=5
batch.size=65536                 # 64 KB batches
linger.ms=5                     # wait up to 5ms to fill batch
compression.type=lz4             # fast compression, reduces network
buffer.memory=67108864           # 64 MB client buffer
```

Consumer configs:

```properties
# Balanced consumer
group.id=my-consumer-group
auto.offset.reset=earliest
enable.auto.commit=false         # manual commit for exactly-once semantics
max.poll.records=500
fetch.min.bytes=1048576          # 1 MB minimum fetch (reduces round-trips)
fetch.max.wait.ms=500
```

---

## 8. JMX Prometheus Monitoring

Enable JMX export and scrape with Prometheus:

```bash
# Download JMX Prometheus Java Agent
wget https://repo1.maven.org/maven2/io/prometheus/jmx/jmx_prometheus_javaagent/0.20.0/jmx_prometheus_javaagent-0.20.0.jar \
  -O /opt/kafka/libs/jmx_prometheus_javaagent.jar

# Kafka JMX config (/opt/kafka/config/kafka-jmx.yml)
cat > /opt/kafka/config/kafka-jmx.yml <<'EOF'
lowercaseOutputName: true
rules:
  - pattern: kafka.server<type=BrokerTopicMetrics, name=(.+), topic=(.+)><>OneMinuteRate
    name: kafka_server_broker_topic_metrics_$1_rate
    labels:
      topic: "$2"
  - pattern: kafka.server<type=ReplicaManager, name=(.+)><>Value
    name: kafka_server_replica_manager_$1
  - pattern: kafka.controller<type=KafkaController, name=(.+)><>Value
    name: kafka_controller_$1
EOF
```

Update Kafka systemd to include the agent:

```ini
Environment="KAFKA_OPTS=-javaagent:/opt/kafka/libs/jmx_prometheus_javaagent.jar=7071:/opt/kafka/config/kafka-jmx.yml"
```

Key metrics to alert on:

| Metric | Alert threshold |
|--------|----------------|
| `kafka_server_replica_manager_UnderReplicatedPartitions` | > 0 for 5 min |
| `kafka_controller_ActiveControllerCount` | != 1 |
| `kafka_server_broker_topic_metrics_MessagesIn_rate` | sudden drop |
| `kafka_server_replica_manager_IsrShrinksPerSec` | > 0 |

---

## 9. MirrorMaker 2 — Cross-Datacenter Replication

MirrorMaker 2 (MM2) replicates topics between clusters for disaster recovery:

```properties
# /opt/kafka/config/mm2.properties
clusters=primary, dr

primary.bootstrap.servers=10.0.0.1:9092,10.0.0.2:9092,10.0.0.3:9092
dr.bootstrap.servers=10.1.0.1:9092,10.1.0.2:9092,10.1.0.3:9092

primary->dr.enabled=true
primary->dr.topics=.*           # replicate all topics
primary->dr.groups=.*           # replicate all consumer groups

replication.factor=3
sync.group.offsets.enabled=true  # sync consumer group offsets
emit.heartbeats.enabled=true
```

```bash
# Start MM2 as a Connect cluster
/opt/kafka/bin/connect-mirror-maker.sh /opt/kafka/config/mm2.properties
```

Replicated topics appear in DR with prefix `primary.events` (the source cluster alias is prepended). Consumer group offsets are translated and synced so a DR failover requires only pointing consumers at the DR bootstrap servers.

---

## 10. Broker Startup Sequence

<div class="stepper">
  <div class="stepper-panels">
    <div class="stepper-panel active">

**Step 1. Format storage on all 3 nodes**

Generate one cluster ID and run `kafka-storage.sh format` with it on every node (see §3). A node formatted with a different cluster ID will refuse to join — `meta.properties` must match.

    </div>
    <div class="stepper-panel">

**Step 2. Start Kafka on all 3 nodes and verify the quorum**

```bash
systemctl start kafka
/opt/kafka/bin/kafka-metadata-quorum.sh --bootstrap-server 10.0.0.1:9092 describe --status
```
The controllers can't elect a leader until a majority (2 of 3) are up. Expect `LeaderId` set and `CurrentVoters: [1,2,3]`. If the command hangs, check port 9094 between nodes and that `controller.quorum.voters` is identical everywhere.

    </div>
    <div class="stepper-panel">

**Step 3. Confirm brokers registered with the active controller**

Each broker registers with the active controller over the controller listener and fetches the `__cluster_metadata` log before it starts serving.

```bash
journalctl -u kafka -f   # look for "Kafka Server started" and "Transitioning from RECOVERY to RUNNING"
```

    </div>
    <div class="stepper-panel">

**Step 4. Verify broker registration**

```bash
/opt/kafka/bin/kafka-broker-api-versions.sh \
  --bootstrap-server 10.0.0.1:9092 | grep "id:"
# Expected: id: 1, id: 2, id: 3
```

    </div>
    <div class="stepper-panel">

**Step 5. Create a test topic and verify replication**

```bash
/opt/kafka/bin/kafka-topics.sh --bootstrap-server 10.0.0.1:9092 \
  --create --topic smoke-test --partitions 3 --replication-factor 3

/opt/kafka/bin/kafka-topics.sh --bootstrap-server 10.0.0.1:9092 \
  --describe --topic smoke-test
# ISR should show [1,2,3] for all partitions
```

    </div>
  </div>
  <div class="stepper-controls">
    <button class="stepper-prev">← Prev</button>
    <span class="stepper-dots"></span>
    <span class="stepper-label"></span>
    <button class="stepper-next">Next →</button>
  </div>
</div>

---

## 11. Setup Checklist

- [ ] Java 17 installed and verified on all 3 nodes
- [ ] `kafka` OS user created (no login shell)
- [ ] Kafka downloaded and extracted to `/opt/kafka`
- [ ] Dedicated disk mounted for `/data/kafka-logs`
- [ ] `/data/kraft-metadata` (metadata.log.dir) on a separate disk from Kafka logs if possible
- [ ] OS sysctl tuning applied (`vm.swappiness=1`, TCP buffer sizes)
- [ ] Open file limit set to 1,000,000 for `kafka` user
- [ ] Firewall rules open: 9092, 9093, 9094 between all nodes
- [ ] One cluster ID generated; `kafka-storage.sh format` run on every node with it
- [ ] `controller.quorum.voters` identical on all nodes
- [ ] Quorum verified (`kafka-metadata-quorum.sh describe --status` shows a leader and 3 voters)
- [ ] `server.properties` has correct `node.id` per node
- [ ] `advertised.listeners` set to this node's routable IP
- [ ] `default.replication.factor=3` and `min.insync.replicas=2` set
- [ ] All brokers registered (broker-api-versions check)
- [ ] Test topic created with RF=3 and ISR=[1,2,3] on all partitions
- [ ] JMX Prometheus agent configured and scraping on port 7071
- [ ] `UnderReplicatedPartitions` alert configured in Prometheus
- [ ] `ActiveControllerCount != 1` alert configured
- [ ] MirrorMaker 2 configured for DR cluster (if applicable)

---

<div class="quiz-card">
  <p class="quiz-q">A Kafka broker is restarted. After it comes back up, some partitions show ISR=[1,3] instead of ISR=[1,2,3] (broker 2 just restarted). Producers configured with `acks=all` are failing with `NotEnoughReplicas`. What is happening and how do you fix it?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>The restarting broker (2) needs time to catch up on the partitions it leads or follows — it must replicate all missed messages before it re-joins the ISR. Meanwhile, `min.insync.replicas=2` requires at least 2 in-sync replicas for `acks=all` writes. With ISR=[1,3] (size 2), writes should still succeed if both 1 and 3 are in ISR. If ISR=[1] only, writes block until another replica catches up. The fix: wait for broker 2 to finish log recovery and rejoin ISR (monitor `kafka_server_replica_manager_UnderReplicatedPartitions`). Do not lower `min.insync.replicas` in production as a quick fix — that trades durability for availability permanently.</div>
</div>

<div class="quiz-card">
  <p class="quiz-q">You have a Kafka topic with 3 partitions and 5 consumers in the same consumer group. How many consumers are actively consuming, and why?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Only 3 consumers are active — one per partition. In Kafka, each partition is assigned to exactly one consumer within a consumer group at any time. The remaining 2 consumers are idle (they joined the group but have no partition assignment). This is a waste. The fix is to increase the partition count to match or exceed the consumer count. Alternatively, use separate consumer groups for different processing workloads — groups are independent and each group gets its own full copy of the partition assignment.</div>
</div>
