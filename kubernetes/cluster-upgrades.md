# Kubernetes Cluster Upgrades

Upgrading a Kubernetes cluster is a multi-phase operation that must preserve workload availability while moving control-plane and node components through compatible version windows.

<div class="quiz-progress" data-quiz-progress>
  <span class="quiz-progress-label">0/0 checks</span>
  <span class="quiz-progress-bar"><span class="quiz-progress-fill"></span></span>
</div>

---

## Version Skew Policy

Kubernetes enforces strict version compatibility rules between components. Violating skew causes API calls to fail silently or requests to be rejected.

| Component pair | Maximum skew |
|---|---|
| kube-apiserver | Must be upgraded first. In HA clusters, the newest and oldest API servers must be within 1 minor version |
| kube-controller-manager / kube-scheduler | Not newer than kube-apiserver; at most 1 minor version older |
| kubelet | Not newer than kube-apiserver; **up to 3 minor versions older** since 1.28 (e.g., API at 1.36, kubelet at 1.33). Kubelets older than 1.25 were limited to 2 |
| kube-proxy | Same rule as kubelet: not newer than kube-apiserver, up to 3 minor versions older, and within 3 minors of the kubelet on its node |
| kubectl | ±1 minor version of kube-apiserver |
| etcd | Must match the version supported by the kube-apiserver release |

```mermaid
graph TD
    classDef cp fill:#326ce5,stroke:#254ea8,color:#fff
    classDef node fill:#2ecc71,stroke:#27ae60,color:#000
    classDef warn fill:#f39c12,stroke:#e67e22,color:#000

    API["kube-apiserver v1.36"]:::cp
    CM["kube-controller-manager v1.35–1.36"]:::cp
    SCHED["kube-scheduler v1.35–1.36"]:::cp
    ETCD["etcd (version pinned to apiserver release)"]:::cp
    KUBELET["kubelet v1.33–1.36 (n-3)"]:::node
    KPROXY["kube-proxy v1.33–1.36 (n-3)"]:::node
    KUBECTL["kubectl v1.35–1.37"]:::warn

    API --> CM
    API --> SCHED
    API --> ETCD
    API --> KUBELET
    API --> KPROXY
    API --> KUBECTL
```

**Why n-3 matters:** the wider kubelet window (KEP-3935, Kubernetes 1.28) lets you upgrade the control plane three times — e.g. 1.33 → 1.34 → 1.35 → 1.36 — while worker nodes stay on 1.33, then upgrade the workers **once**, straight to 1.36. That roughly halves node-drain churn for teams that upgrade yearly. The catch: nodes that sit at n-3 must be upgraded *before* the control plane can move again, because the next control-plane bump would put them at n-4.

```mermaid
graph LR
    classDef cp fill:#326ce5,stroke:#254ea8,color:#fff
    classDef node fill:#2ecc71,stroke:#27ae60,color:#000
    classDef bad fill:#e74c3c,stroke:#c0392b,color:#fff

    C33["CP 1.33 / nodes 1.33"]:::cp --> C34["CP 1.34 / nodes 1.33 (n-1)"]:::cp
    C34 --> C35["CP 1.35 / nodes 1.33 (n-2)"]:::cp
    C35 --> C36["CP 1.36 / nodes 1.33 (n-3, still supported)"]:::cp
    C36 --> N36["Upgrade nodes once: 1.33 to 1.36"]:::node
    C36 -.->|"CP 1.37 first?"| X["nodes at n-4: unsupported"]:::bad
```

**Why upgrade control plane first?** The API server must always be newer than or equal to other components. If you upgrade kubelet before the API server, the kubelet may use API features not yet served by the control plane, causing failed pod operations.

<div class="quiz-card">
  <p class="quiz-q">Your cluster is on v1.33. You want to reach v1.36. Can you jump the control plane directly from 1.33 to 1.36?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>No. Kubernetes only supports upgrading one minor version at a time. The control plane must go 1.33 → 1.34 → 1.35 → 1.36. Skipping versions risks missing deprecation removals (e.g., the cgroup v1 kubelet change in 1.35) — though thanks to the n-3 kubelet skew, the worker nodes can stay on 1.33 the whole way and then jump once to 1.36 and violates the version skew policy during the intermediate state.</div>
</div>

---

## Pre-Upgrade Checklist

Run these before touching any component:

```bash
# Check current versions
kubectl version --short
kubectl get nodes -o wide

# Verify etcd health
kubectl -n kube-system exec etcd-<node> -- etcdctl endpoint health \
  --cacert /etc/kubernetes/pki/etcd/ca.crt \
  --cert /etc/kubernetes/pki/etcd/server.crt \
  --key /etc/kubernetes/pki/etcd/server.key

# Check for deprecated API usage in manifests
kubectl api-versions
# Use pluto (https://github.com/FairwindsOps/pluto) to scan manifests:
pluto detect-files -d /path/to/manifests --target-versions k8s=v1.36

# Snapshot etcd
ETCDCTL_API=3 etcdctl snapshot save /backup/etcd-pre-upgrade.db \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key

# Verify PodDisruptionBudgets won't block drain
kubectl get pdb -A
```

Key checks:
- All nodes `Ready`, no node in `SchedulingDisabled`
- etcd cluster healthy with quorum (odd number of members)
- No PDBs with `maxUnavailable: 0` on critical workloads
- Deprecated API resources migrated to current versions
- etcd snapshot confirmed on external storage

---

## kubeadm Upgrade — Step by Step

<div class="stepper">
  <div class="stepper-panels">
    <div class="stepper-panel active">
      <strong>Step 1. Upgrade kubeadm on the first control-plane node.</strong>
      <p>kubeadm itself must be upgraded before it can upgrade the cluster components. Always match the target Kubernetes minor version. The community package repos (<code>pkgs.k8s.io</code>) are <em>per minor version</em> — point <code>/etc/apt/sources.list.d/kubernetes.list</code> at <code>…/core:/stable:/v1.36/deb/</code> first, or <code>apt-get install kubeadm=1.36.*</code> won't find the package.</p>

```bash
# On the first control-plane node
apt-mark unhold kubeadm
apt-get install -y kubeadm=1.36.0-1.1
apt-mark hold kubeadm

# Verify the new version
kubeadm version

# Preview what will change (dry run)
kubeadm upgrade plan
```
    </div>
    <div class="stepper-panel">
      <strong>Step 2. Apply the upgrade on the first control-plane node.</strong>
      <p>This upgrades kube-apiserver, kube-controller-manager, kube-scheduler, kube-proxy, CoreDNS, and etcd in one operation.</p>

```bash
kubeadm upgrade apply v1.36.0

# Expected output includes:
# [upgrade/successful] SUCCESS! Your cluster was upgraded to "v1.36.0".
# [upgrade/kubelet] Now that your control plane is upgraded, please proceed
# with upgrading your kubelets if you haven't already done so.
```
    </div>
    <div class="stepper-panel">
      <strong>Step 3. Drain and upgrade kubelet on the control-plane node.</strong>
      <p>kubelet is not managed by kubeadm upgrade apply — it must be upgraded separately on each node.</p>

```bash
# Drain the control-plane node (evicts non-daemonset pods)
kubectl drain <control-plane-node> --ignore-daemonsets --delete-emptydir-data

# Upgrade kubelet and kubectl
apt-mark unhold kubelet kubectl
apt-get install -y kubelet=1.36.0-1.1 kubectl=1.36.0-1.1
apt-mark hold kubelet kubectl

# Restart kubelet
systemctl daemon-reload
systemctl restart kubelet

# Uncordon the node
kubectl uncordon <control-plane-node>
```
    </div>
    <div class="stepper-panel">
      <strong>Step 4. Repeat on additional control-plane nodes.</strong>
      <p>For HA clusters with 3+ control-plane nodes, upgrade remaining control-plane nodes one at a time. Use <code>kubeadm upgrade node</code> (not <code>apply</code>) on secondary nodes.</p>

```bash
# On secondary control-plane nodes
apt-mark unhold kubeadm
apt-get install -y kubeadm=1.36.0-1.1
apt-mark hold kubeadm

kubeadm upgrade node

# Then drain, upgrade kubelet, uncordon — same as step 3
kubectl drain <node> --ignore-daemonsets --delete-emptydir-data
apt-get install -y kubelet=1.36.0-1.1 kubectl=1.36.0-1.1
systemctl daemon-reload && systemctl restart kubelet
kubectl uncordon <node>
```
    </div>
    <div class="stepper-panel">
      <strong>Step 5. Upgrade worker nodes — one at a time.</strong>
      <p>Workers do NOT run <code>kubeadm upgrade apply</code>. Only kubelet and kubeadm need updating. Drain first to safely evict workloads.</p>

```bash
# Drain the worker node
kubectl drain <worker-node> --ignore-daemonsets --delete-emptydir-data

# On the worker node itself:
apt-mark unhold kubeadm
apt-get install -y kubeadm=1.36.0-1.1
apt-mark hold kubeadm

kubeadm upgrade node  # updates kubelet config from control plane

apt-mark unhold kubelet kubectl
apt-get install -y kubelet=1.36.0-1.1 kubectl=1.36.0-1.1
apt-mark hold kubelet kubectl
systemctl daemon-reload && systemctl restart kubelet

# Back on control plane:
kubectl uncordon <worker-node>
```
    </div>
    <div class="stepper-panel">
      <strong>Step 6. Verify the upgrade.</strong>
      <p>All nodes should report the new version and be in <code>Ready</code> state.</p>

```bash
kubectl get nodes
# NAME            STATUS   ROLES           AGE   VERSION
# control-plane   Ready    control-plane   10d   v1.36.0
# worker-1        Ready    <none>          10d   v1.36.0
# worker-2        Ready    <none>          10d   v1.36.0

kubectl version --short
# Client Version: v1.36.0
# Server Version: v1.36.0
```
    </div>
    <div class="stepper-panel">
      <strong>Step 7. Update add-ons.</strong>
      <p>Add-ons like CNI plugins (Calico, Cilium), metrics-server, and ingress controllers have their own upgrade paths. Check compatibility with the new Kubernetes version.</p>

```bash
# Example: update Calico
kubectl apply -f https://raw.githubusercontent.com/projectcalico/calico/v3.27.0/manifests/calico.yaml

# Update metrics-server
helm upgrade metrics-server metrics-server/metrics-server --version 3.12.0

# Verify all system pods are Running
kubectl get pods -n kube-system
```
    </div>
    <div class="stepper-panel">
      <strong>Step 8. Post-upgrade validation.</strong>
      <p>Run a final health sweep across the cluster.</p>

```bash
# All nodes Ready
kubectl get nodes

# All system pods Running
kubectl get pods -n kube-system

# Check for any deprecation warnings in recent api-server audit logs
kubectl get events --field-selector type=Warning -A | grep deprecated

# Verify etcd is healthy post-upgrade
kubectl -n kube-system exec etcd-<node> -- etcdctl endpoint health \
  --cacert /etc/kubernetes/pki/etcd/ca.crt \
  --cert /etc/kubernetes/pki/etcd/server.crt \
  --key /etc/kubernetes/pki/etcd/server.key

# Run a smoke test: deploy and expose a test pod
kubectl run smoke-test --image=nginx:alpine --restart=Never
kubectl expose pod smoke-test --port=80 --type=ClusterIP
kubectl delete pod smoke-test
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

## Managed Cluster Upgrades (EKS, GKE, AKS)

Managed Kubernetes services abstract control-plane upgrades but still require node upgrade planning.

### EKS

```bash
# Upgrade control plane via AWS CLI
aws eks update-cluster-version \
  --name my-cluster \
  --kubernetes-version 1.36

# Watch status
aws eks describe-update \
  --name my-cluster \
  --update-id <update-id>

# After control plane: upgrade node groups
aws eks update-nodegroup-version \
  --cluster-name my-cluster \
  --nodegroup-name my-nodegroup \
  --kubernetes-version 1.36
```

For EKS, upgrade **managed node groups** first; **self-managed** nodes follow the kubeadm worker upgrade pattern. Add-ons (VPC CNI, CoreDNS, kube-proxy) must be upgraded separately via `aws eks update-addon`.

### GKE

```bash
# Control plane (automatic in regular channels; manual for static channel)
gcloud container clusters upgrade my-cluster \
  --master \
  --cluster-version 1.36

# Node pool upgrade (surge upgrade: replaces nodes in batches)
gcloud container clusters upgrade my-cluster \
  --node-pool default-pool \
  --cluster-version 1.36
```

GKE **surge upgrades** bring up a spare node, drain and terminate the old one, repeat. Controlled by `--max-surge-upgrade` and `--max-unavailable-upgrade` flags.

<div class="quiz-card">
  <p class="quiz-q">In a kubeadm cluster, why must you run <code>kubeadm upgrade node</code> on each worker node even though the worker isn't upgrading any control-plane components?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden><code>kubeadm upgrade node</code> on workers fetches the updated kubelet configuration from the control plane (the <code>kubelet-config</code> ConfigMap in <code>kube-system</code>). Each Kubernetes minor version may change kubelet feature gates, admission configuration, or static pod manifests. Without this step, the kubelet runs with stale configuration from the previous version, which can cause subtle behavior differences or rejected API calls.</div>
</div>

---

## Handling Deprecated API Removals

Each Kubernetes minor version removes API versions that were deprecated earlier. Common examples:

| Removed in | API | Replace with |
|---|---|---|
| v1.22 | `extensions/v1beta1` Ingress | `networking.k8s.io/v1` Ingress |
| v1.25 | `policy/v1beta1` PodSecurityPolicy | Pod Security Admission (built-in) |
| v1.25 | `batch/v1beta1` CronJob, `policy/v1beta1` PodDisruptionBudget | `batch/v1`, `policy/v1` |
| v1.26 | `autoscaling/v2beta2` HPA | `autoscaling/v2` HPA |
| v1.26 | `flowcontrol.apiserver.k8s.io/v1beta1` FlowSchema / PriorityLevelConfiguration | `flowcontrol.apiserver.k8s.io/v1` |
| v1.27 | `storage.k8s.io/v1beta1` CSIStorageCapacity | `storage.k8s.io/v1` |
| v1.29 | `flowcontrol.apiserver.k8s.io/v1beta2` FlowSchema / PriorityLevelConfiguration | `flowcontrol.apiserver.k8s.io/v1` |
| v1.32 | `flowcontrol.apiserver.k8s.io/v1beta3` FlowSchema / PriorityLevelConfiguration | `flowcontrol.apiserver.k8s.io/v1` (available since 1.29) |

Recent releases removed fewer *APIs* but more *node and platform behaviour* — these break upgrades just as hard and `pluto` won't catch them:

| Version | Change | What breaks / what to do |
|---|---|---|
| v1.31 | cgroup v1 support enters maintenance mode | Plan node OS moves to cgroup v2 (see [resource-limits](./resource-limits.md)) |
| v1.33 | `Endpoints` API deprecated | Controllers/scripts reading `v1/Endpoints` should switch to `discovery.k8s.io/v1` EndpointSlice |
| v1.35 | kubelet `failCgroupV1` defaults to `true` | kubelet **won't start** on cgroup v1 nodes (CentOS 7, Amazon Linux 2, old Ubuntu) unless you set `failCgroupV1: false` temporarily |
| v1.35 | kube-proxy `ipvs` mode deprecated | Move to `nftables` mode (stable since 1.33) — see [kube-proxy-modes](./kube-proxy-modes.md) |
| v1.35 | Last release supporting containerd 1.x | Upgrade nodes to containerd 2.x **before** moving to 1.36 |
| Mar 2026 | community Ingress NGINX controller retired (not a Kubernetes release, but about half of clusters ran it) | No more security patches — migrate to Gateway API or another controller (see [gateway-api](./gateway-api.md#ingress-nginx-retirement-and-migration)) |

```mermaid
graph TD
    classDef chk fill:#3498db,stroke:#2980b9,color:#fff
    classDef bad fill:#e74c3c,stroke:#c0392b,color:#fff
    classDef ok fill:#2ecc71,stroke:#27ae60,color:#000

    START["Planning upgrade to 1.35 / 1.36"]:::chk
    START --> Q1{"All nodes on cgroup v2? stat -fc %T /sys/fs/cgroup = cgroup2fs"}
    Q1 -->|no| F1["kubelet fails to start on 1.35+ — rebuild node images first"]:::bad
    Q1 -->|yes| Q2{"containerd 2.x on every node?"}
    Q2 -->|no| F2["Blocked at 1.35 — upgrade containerd before 1.36"]:::bad
    Q2 -->|yes| Q3{"kube-proxy mode = ipvs?"}
    Q3 -->|yes| F3["Works on 1.35 but deprecated — schedule nftables migration"]:::bad
    Q3 -->|no| Q4{"pluto: removed APIs in manifests / Helm?"}
    Q4 -->|yes| F4["Migrate manifests first"]:::bad
    Q4 -->|no| GO["Proceed: control plane, then nodes"]:::ok
```

**Detection workflow:**

```bash
# pluto scans Helm releases and live cluster resources
pluto detect-helm -owide --target-versions k8s=v1.36

# kubectl convert (requires kubectl-convert plugin)
kubectl convert -f old-ingress.yaml --output-version networking.k8s.io/v1

# Check what API groups are served now
kubectl api-resources --verbs=list -o wide
```

**Process:** scan for deprecated APIs *before* the upgrade → migrate manifests → redeploy → upgrade. Never migrate manifests after the API server stops serving the old version — `kubectl apply` will fail.

---

## Blue/Green and In-Place Upgrade Strategies

| Strategy | Mechanism | Risk | Cost |
|---|---|---|---|
| **In-place (kubeadm)** | Drain nodes one by one; upgrade kubelet | Node pool unavailable briefly | Low |
| **Blue/green node pool** | Bring up new pool at new version; migrate workloads; terminate old | Zero node-level downtime | Higher (double capacity briefly) |
| **Rolling (managed)** | Surge upgrade — new node per old node | Near-zero downtime | Moderate (1 extra node per pool) |

Blue/green is preferred when:
- Workloads use `emptyDir` volumes (drain loses data; blue/green lets the app start fresh on new nodes cleanly)
- Node OS kernel must also be upgraded
- Rollback must be instant (keep old pool alive, redirect traffic back)

```mermaid
graph LR
    classDef old fill:#e74c3c,stroke:#c0392b,color:#fff
    classDef new fill:#2ecc71,stroke:#27ae60,color:#000
    classDef lb fill:#3498db,stroke:#2980b9,color:#fff

    OLD["Node pool v1.35\n(blue)"]:::old
    NEW["Node pool v1.36\n(green)"]:::new
    LB["Load balancer / kube-scheduler"]:::lb

    LB -->|"Step 1: both pools active"| OLD
    LB -->|"Step 2: cordon old nodes"| NEW
    LB -->|"Step 3: drain old; delete pool"| NEW
```

<div class="quiz-card">
  <p class="quiz-q">You drain a worker node and some pods don't evict after 5 minutes. The drain command is still running. What is the most likely cause, and how do you unblock it?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Most likely a PodDisruptionBudget (PDB) is blocking eviction. If a PDB has <code>minAvailable: 3</code> and only 3 replicas are running, evicting one would violate it. kubectl drain respects PDBs and waits. Solutions: (1) scale up the deployment to more replicas before draining so the PDB allows one eviction; (2) temporarily patch the PDB's minAvailable; (3) pass <code>--disable-eviction</code> to drain (uses DELETE instead of Eviction API, bypassing PDB — use only when you understand the risk). Never use --force without also understanding which pods will be lost permanently (orphaned DaemonSet pods, pods without controllers).</div>
</div>
