# Kueue — Job Queueing and GPU Quotas on Kubernetes

The default Kubernetes scheduler places **pods**, one at a time, as soon as they're created. That's wrong for shared GPU clusters: a 64-GPU training job shouldn't grab 40 GPUs and wait for the rest, and team A shouldn't be able to fill the cluster at midnight while team B's quota sits unused. **Kueue** (a Kubernetes SIG Scheduling project) adds the missing layer: it decides **when a whole job is allowed to start** — based on quotas, priorities and fair sharing — and leaves *where its pods go* to kube-scheduler.

<div class="quiz-progress" data-quiz-progress>
  <span class="quiz-progress-label">0/0 checks</span>
  <span class="quiz-progress-bar"><span class="quiz-progress-fill"></span></span>
</div>

---

## Where Kueue Sits

Kueue works by **suspending** jobs. A Job created with a `kueue.x-k8s.io/queue-name` label is held with `spec.suspend: true`, so no pods exist yet. Kueue wraps it in a `Workload` object, queues it, and when quota is available it **admits** it: it picks a resource flavor, injects node selectors/tolerations for that flavor, and flips `suspend` to `false`. Only then are pods created and handed to the normal scheduler.

```mermaid
graph TD
    classDef user  fill:#3498db,stroke:#2980b9,color:#fff
    classDef kueue fill:#9b59b6,stroke:#8e44ad,color:#fff
    classDef k8s   fill:#2ecc71,stroke:#27ae60,color:#000
    classDef wait  fill:#f39c12,stroke:#d68910,color:#000

    JOB["Job / JobSet / PyTorchJob / RayJob<br>label: kueue.x-k8s.io/queue-name=team-a"]:::user
    JOB -->|"created suspended"| WL["Workload (Kueue's view of the job:<br>pod sets x resource requests)"]:::kueue
    WL --> LQ["LocalQueue team-a (namespace team-a)"]:::kueue
    LQ --> CQ["ClusterQueue research<br>quota per ResourceFlavor, cohort, preemption"]:::kueue
    CQ -->|"quota free"| ADMIT["Admit: choose flavor (e.g. h100-ondemand),<br>inject nodeSelector + tolerations, unsuspend"]:::kueue
    CQ -->|"quota used"| PEND["Pending in queue (or preempt lower priority)"]:::wait
    ADMIT --> PODS["Pods created"]:::k8s
    PODS --> SCHED["kube-scheduler places pods on nodes"]:::k8s
```

<div class="quiz-card">
  <p class="quiz-q">Kueue admits a 16-GPU PyTorchJob. Which component actually decides which node each of its pods lands on?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>kube-scheduler. Kueue only decides <em>when</em> the job may start and which resource flavor's quota it consumes; it unsuspends the job and injects the flavor's node selector and tolerations. Pod-to-node placement is still done by the normal scheduler (or, with Topology Aware Scheduling, constrained further by Kueue's topology assignment).</div>
</div>

---

## The Four Core Objects

| Object | Scope | Owned by | What it defines |
|---|---|---|---|
| `ResourceFlavor` | cluster | platform team | A kind of capacity: node labels + taints, e.g. `h100-ondemand`, `a100-spot`, `cpu-default` |
| `ClusterQueue` | cluster | platform team | Quotas per flavor and resource (`nominalQuota`), which cohort it belongs to, borrowing/lending limits, preemption rules, queueing strategy |
| `LocalQueue` | namespace | team | The queue users submit to; points at one ClusterQueue |
| `Workload` | namespace | Kueue | Created automatically per job: its pod sets, requests, priority and admission status |

```yaml
apiVersion: kueue.x-k8s.io/v1beta1        # check the API versions your Kueue release serves
kind: ResourceFlavor
metadata:
  name: h100-ondemand
spec:
  nodeLabels:
    cloud.google.com/gke-accelerator: nvidia-h100-80gb
    capacity-type: on-demand
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: ResourceFlavor
metadata:
  name: h100-spot
spec:
  nodeLabels:
    cloud.google.com/gke-accelerator: nvidia-h100-80gb
    capacity-type: spot
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: research
spec:
  cohort: gpu-pool                 # ClusterQueues in a cohort can borrow each other's idle quota
  namespaceSelector: {}            # which namespaces' LocalQueues may point here
  queueingStrategy: BestEffortFIFO # StrictFIFO = head-of-line blocks; BestEffortFIFO lets smaller jobs pass
  preemption:
    reclaimWithinCohort: Any       # take back lent quota by preempting borrowers
    withinClusterQueue: LowerPriority
  resourceGroups:
  - coveredResources: ["cpu", "memory", "nvidia.com/gpu"]
    flavors:                       # tried in order: on-demand first, then spot
    - name: h100-ondemand
      resources:
      - { name: "cpu",            nominalQuota: 256 }
      - { name: "memory",         nominalQuota: 2Ti }
      - { name: "nvidia.com/gpu", nominalQuota: 32, borrowingLimit: 16 }
    - name: h100-spot
      resources:
      - { name: "cpu",            nominalQuota: 256 }
      - { name: "memory",         nominalQuota: 2Ti }
      - { name: "nvidia.com/gpu", nominalQuota: 32 }
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: LocalQueue
metadata:
  name: team-a
  namespace: team-a
spec:
  clusterQueue: research
```

Submitting is just a label on an ordinary Job (Kueue also integrates with JobSet, Kubeflow training jobs, RayJob/RayCluster, LeaderWorkerSet and plain Pods):

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: finetune-llama
  namespace: team-a
  labels:
    kueue.x-k8s.io/queue-name: team-a
spec:
  parallelism: 4
  completions: 4
  suspend: true          # Kueue would set this anyway; explicit is clearer
  template:
    spec:
      restartPolicy: Never
      containers:
      - name: train
        image: ghcr.io/acme/trainer:1.4
        resources:
          requests: { cpu: "16", memory: 128Gi, nvidia.com/gpu: "8" }
          limits:   { nvidia.com/gpu: "8" }
```

```bash
kubectl get workloads -n team-a                 # ADMITTED column, which ClusterQueue
kubectl get clusterqueue research -o wide       # pending / admitted workloads, usage per flavor
kubectl describe workload -n team-a <name>      # why it's pending: "couldn't assign flavors..."
```

<div class="quiz-card">
  <p class="quiz-q">The research ClusterQueue above has 32 on-demand H100s and every one is in use. A new job asks for 8 GPUs. What does Kueue try next before leaving it pending?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Flavors are tried in order, so it next tries the <code>h100-spot</code> flavor's own quota. Beyond that it can <em>borrow</em> idle on-demand GPU quota from other ClusterQueues in the <code>gpu-pool</code> cohort (up to <code>borrowingLimit: 16</code>), or preempt lower-priority workloads in its own queue. Only if none of those fit does the workload stay pending.</div>
</div>

---

## Cohorts, Borrowing and Preemption

Static per-team quotas waste GPUs: team B's idle quota can't help team A. A **cohort** groups ClusterQueues so unused `nominalQuota` can be **borrowed**, and taken back by **preemption** when its owner needs it.

<div class="stepper">
  <div class="stepper-panels">
    <div class="stepper-panel active">
      <strong>1. Quiet night.</strong> ClusterQueues <code>research</code> and <code>prod-training</code> are in cohort <code>gpu-pool</code>, 32 GPUs each. Research is using 32; prod-training is using 0.
    </div>
    <div class="stepper-panel">
      <strong>2. Research borrows.</strong> A new 16-GPU research job arrives. Research's own quota is full, but the cohort has 32 idle GPUs and research's <code>borrowingLimit</code> is 16, so Kueue admits it on borrowed quota. Research now uses 48.
    </div>
    <div class="stepper-panel">
      <strong>3. Owner comes back.</strong> At 09:00 prod-training submits a 32-GPU job. Only 16 GPUs are free in the cohort, and 16 of prod-training's nominal quota is on loan.
    </div>
    <div class="stepper-panel">
      <strong>4. Reclaim by preemption.</strong> With <code>reclaimWithinCohort: Any</code>, Kueue evicts the borrowing research workload (the whole job — it's re-suspended and requeued, not killed pod by pod) and admits prod-training's job inside its own nominal quota.
    </div>
    <div class="stepper-panel">
      <strong>5. Requeue.</strong> The preempted research job waits in its queue and is re-admitted when quota frees up. Jobs that checkpoint regularly lose minutes; jobs that don't lose everything since their last start — which is why borrowing should be paired with checkpointing.
    </div>
  </div>
  <div class="stepper-controls">
    <button class="stepper-prev">← Prev</button>
    <span class="stepper-dots"></span>
    <span class="stepper-label"></span>
    <button class="stepper-next">Next →</button>
  </div>
</div>

Priorities come from `WorkloadPriorityClass` (label `kueue.x-k8s.io/priority-class` on the job), which only affects queue ordering and preemption — unlike a pod `PriorityClass`, it doesn't make kube-scheduler evict running pods.

<div class="quiz-card">
  <p class="quiz-q">Why does Kueue preempt a borrowing workload as a whole job instead of evicting just enough of its pods to free 16 GPUs?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Because the unit of admission is the whole Workload. A distributed training job with some of its pods evicted usually can't make progress — the remaining workers block on collective operations — so partial eviction would hold GPUs while doing no useful work. Kueue suspends and requeues the entire job, releasing all of its quota at once.</div>
</div>

---

## All-or-Nothing Start, Topology and Capacity

Admitting quota isn't the same as getting all pods running. Kueue adds three mechanisms on top:

<div class="tab-group">
  <div class="tab-buttons">
    <button data-tab="ready" class="active">waitForPodsReady</button>
    <button data-tab="tas">Topology Aware Scheduling</button>
    <button data-tab="prov">ProvisioningRequest</button>
  </div>
  <div class="tab-panels">
    <div class="tab-panel active" data-tab-panel="ready">
      <strong>Problem:</strong> two admitted jobs each get some of their pods scheduled, then deadlock waiting for the rest (the same failure the <a href="./gpu-scheduling.md#gang-scheduling--all-or-nothing-pod-groups">gang scheduling</a> section describes). <strong>Fix:</strong> with <code>waitForPodsReady</code> enabled in the Kueue config, a job that doesn't get all pods Ready within a timeout is evicted and requeued with backoff, releasing its quota so another job can start.
    </div>
    <div class="tab-panel" data-tab-panel="tas">
      <strong>Problem:</strong> an 8-node NCCL job spread across racks or network blocks is far slower than one packed under a single switch. <strong>Fix:</strong> define a <code>Topology</code> (e.g. block → rack → host node labels), reference it from the ResourceFlavor, and annotate the job with <code>kueue.x-k8s.io/podset-required-topology</code> or <code>…preferred-topology</code>. Kueue admits the job only where enough capacity exists inside one domain, and pins pods to it.
    </div>
    <div class="tab-panel" data-tab-panel="prov">
      <strong>Problem:</strong> quota says yes, but the nodes don't exist yet (autoscaled GPU pools). <strong>Fix:</strong> an <code>AdmissionCheck</code> backed by the Cluster Autoscaler's <code>ProvisioningRequest</code> API asks for <em>all</em> the nodes at once (atomically, on Cluster Autoscaler setups that support it, such as GKE) and only finishes admission when the capacity is confirmed — no half-provisioned clusters.
    </div>
  </div>
</div>

**MultiKueue** extends this across clusters: a manager cluster holds the queues, and admitted workloads are dispatched to whichever worker cluster has capacity — useful when GPU capacity is spread across regions or clouds.

---

## Kueue vs Volcano vs the Default Scheduler

| | Default scheduler | Volcano | Kueue |
|---|---|---|---|
| Unit of decision | Pod | PodGroup / Job | Workload (whole job) |
| Replaces kube-scheduler? | — | Yes (its own scheduler) | No — works alongside it |
| Quotas & fair sharing | ResourceQuota only (hard, per namespace, no borrowing) | Queues with weights | ClusterQueues, cohorts, borrowing/lending, fair sharing |
| Gang semantics | No | Yes (minMember) | Job-level admission + waitForPodsReady; TAS for placement |
| Integrations | Everything | Volcano Job, many frameworks via plugins | batch Job, JobSet, Kubeflow trainer, RayJob/RayCluster, LWS, plain Pods |
| Multi-cluster | No | No | MultiKueue |

Rule of thumb: pick **Kueue** when you want quota management and queueing without replacing the scheduler (the direction upstream Kubernetes and GKE/EKS batch offerings are taking); pick **Volcano** when you need its scheduler-level gang and bin-packing policies and are fine running a second scheduler.

<div class="quiz-card">
  <p class="quiz-q">A namespace already has a <code>ResourceQuota</code> of 32 GPUs. What does adding Kueue give you that the ResourceQuota doesn't?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>A ResourceQuota only rejects pod creation once the namespace is over its limit — jobs that don't fit fail or sit half-created, and idle quota can never be lent out. Kueue queues whole jobs before any pods exist, admits them in priority/FIFO order, lets idle quota be borrowed across a cohort and reclaimed by preemption, and picks between resource flavors (on-demand vs spot, H100 vs A100).</div>
</div>
