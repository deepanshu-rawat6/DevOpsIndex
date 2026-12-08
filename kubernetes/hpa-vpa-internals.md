# HPA and VPA — Deep Internals

Every major section below ends with a quick knowledge check — try to answer before revealing.

<div class="quiz-progress" data-quiz-progress>
  <span class="quiz-progress-label">0/0 checks</span>
  <span class="quiz-progress-bar"><span class="quiz-progress-fill"></span></span>
</div>

## HPA — Horizontal Pod Autoscaler

### Every Stage Internals

```mermaid
sequenceDiagram
    participant APP as App Pod
    participant MS as Metrics Server
    participant HPA as HPA Controller
    participant API as API Server
    participant SCHED as Scheduler
    participant KUBELET as kubelet
    participant CA as Cluster Autoscaler

    Note over APP,MS: Every 15s (scrape interval)
    APP->>MS: expose /metrics (cAdvisor on kubelet)
    MS->>MS: aggregate CPU/memory per pod

    Note over HPA: Every 15s (--horizontal-pod-autoscaler-sync-period)
    HPA->>MS: GET /apis/metrics.k8s.io/v1beta1/namespaces/default/pods
    MS-->>HPA: [{pod: api-1, cpu: 85m}, {pod: api-2, cpu: 90m}]

    HPA->>HPA: compute desired replicas
    Note over HPA: desiredReplicas = ceil(currentReplicas × (currentMetric/targetMetric))<br>= ceil(2 × (87.5/70)) = ceil(2.5) = 3

    HPA->>API: PATCH deployment/api spec.replicas=3
    API->>API: ReplicaSet controller sees 2 pods, wants 3
    API->>SCHED: new Pod created (Pending, no node assigned)

    SCHED->>API: GET nodes + pods (from cache)
    SCHED->>SCHED: Filter --> Score --> Bind
    SCHED->>API: Bind pod to node-2

    API->>KUBELET: kubelet on node-2 watches pod assigned to it
    KUBELET->>KUBELET: pull image, create sandbox, start container
    KUBELET->>API: pod status = Running

    Note over HPA: If no node has capacity:
    SCHED-->>API: pod stays Pending
    CA->>CA: detects Pending pod, provisions new EC2 node
    CA->>SCHED: new node joins, pod gets scheduled
```

Same flow, one stage at a time:

<div class="stepper">
  <div class="stepper-panels">
    <div class="stepper-panel active">
      <strong>1. Metrics exposed.</strong> Every pod exposes CPU/memory via cAdvisor on its kubelet. This happens continuously, independent of HPA.
    </div>
    <div class="stepper-panel">
      <strong>2. Metrics Server scrapes and aggregates.</strong> Every 15s (scrape interval) it collects per-pod CPU/memory and serves it at <code>metrics.k8s.io</code>.
    </div>
    <div class="stepper-panel">
      <strong>3. HPA polls.</strong> Every <code>--horizontal-pod-autoscaler-sync-period</code> (default 15s), the HPA controller calls <code>GET /apis/metrics.k8s.io/v1beta1/.../pods</code> against Metrics Server.
    </div>
    <div class="stepper-panel">
      <strong>4. HPA computes desired replicas.</strong> <code>desiredReplicas = ceil(currentReplicas &times; (currentMetric/targetMetric))</code> &mdash; e.g. <code>ceil(2 &times; (87.5/70)) = 3</code>.
    </div>
    <div class="stepper-panel">
      <strong>5. HPA patches the Deployment.</strong> It <code>PATCH</code>es <code>spec.replicas</code> via the API server. HPA never creates a Pod itself &mdash; it only ever changes a number on the scale target.
    </div>
    <div class="stepper-panel">
      <strong>6. ReplicaSet controller reacts.</strong> It sees fewer running pods than <code>spec.replicas</code> asks for and creates the missing Pod objects &mdash; <code>Pending</code>, unscheduled.
    </div>
    <div class="stepper-panel">
      <strong>7. Scheduler binds.</strong> Filter &rarr; Score &rarr; Bind assigns the new Pod to a node with enough free capacity.
    </div>
    <div class="stepper-panel">
      <strong>8. kubelet starts it &mdash; or Cluster Autoscaler steps in.</strong> If a node was bound, kubelet pulls the image and starts the container. If Filter found no eligible node, the Pod stays <code>Pending</code> until Cluster Autoscaler provisions one.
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
  <p class="quiz-q">Does the HPA controller create Pods directly when it scales up?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>No. HPA only <code>PATCH</code>es <code>spec.replicas</code> on the scale target (a Deployment, typically). The ReplicaSet controller is what actually notices the new replica count and creates the Pod objects &mdash; HPA's job ends the moment it writes that one number.</div>
</div>

### The Math

```
desiredReplicas = ceil( currentReplicas × (currentValue / targetValue) )

Example: 3 pods, CPU target 70%, current average 90%
desiredReplicas = ceil(3 × 90/70) = ceil(3.86) = 4

Scale-down: 4 pods, CPU 20%
desiredReplicas = ceil(4 × 20/70) = ceil(1.14) = 2
BUT: scale-down waits stabilizationWindowSeconds (default 300s)
to avoid flapping
```

<div class="quiz-card">
  <p class="quiz-q">The formula says 4 pods at 20% CPU should scale down to 2 right now. Does HPA apply that immediately?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>No &mdash; scale-down is gated behind <code>stabilizationWindowSeconds</code> (300s by default). Instead of reacting to the single latest computation, HPA takes the highest recommended replica count seen over that whole window before actually scaling down. Scale-up has no such default delay; scale-down does, specifically to avoid flapping on a brief dip.</div>
</div>

### HPA QoS Classes and Behaviour

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: api
  minReplicas: 2
  maxReplicas: 20
  metrics:
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: 70

  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0      # scale up immediately
      policies:
      - type: Pods
        value: 4                         # add at most 4 pods per 60s
        periodSeconds: 60
      - type: Percent
        value: 100                       # or double pods per 60s
        periodSeconds: 60
      selectPolicy: Max                  # use whichever is larger

    scaleDown:
      stabilizationWindowSeconds: 300    # wait 5min before scaling down
      policies:
      - type: Pods
        value: 1                         # remove at most 1 pod per 60s
        periodSeconds: 60
```

<div class="quiz-card">
  <p class="quiz-q"><code>scaleUp.selectPolicy: Max</code> is set with two policies: add 4 pods/60s, or double pods/60s. Does <code>Max</code> pick whichever policy produces the larger replica count, or the smaller?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>The larger. <code>selectPolicy: Max</code> applies whichever policy allows the biggest change &mdash; here, whichever of "+4 pods" or "double" adds more replicas wins. <code>Min</code> would do the opposite, capping growth to the smaller of the two.</div>
</div>

### What Happens When No Node is Available

```mermaid
flowchart TD
    HPA["HPA: scale to 5 replicas"] --> RS["ReplicaSet creates<br>new Pod object"]
    RS --> SCHED["Scheduler: Filter phase<br>no node passes all filters"]
    SCHED --> PENDING["Pod status: Pending<br>Event: FailedScheduling<br>'Insufficient cpu'"]
    PENDING --> CA["Cluster Autoscaler<br>watches Pending pods"]
    CA --> ASG["Expand ASG / Node Group<br>provision new EC2 node"]
    ASG --> NODE["New node Ready<br>registers with API Server"]
    NODE --> SCHED2["Scheduler retries<br>pod gets bound to new node"]
    SCHED2 --> KUBELET["kubelet: pull image<br>start container"]
    KUBELET --> RUNNING["Pod: Running"]
```

<div class="quiz-card">
  <p class="quiz-q">HPA scales a Deployment to 5 replicas, but no node has enough free CPU to schedule the new Pod. What happens to HPA's desired replica count?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Nothing reverts. The desired count stays at 5 &mdash; the new Pod just sits <code>Pending</code> with a <code>FailedScheduling</code> / "Insufficient cpu" event until Cluster Autoscaler notices it and provisions a new node. HPA doesn't retry or back off; it already did its job by writing the replica count.</div>
</div>

### Debugging HPA

```bash
# See current HPA state
kubectl get hpa -n <namespace>
# NAME   REFERENCE         TARGETS         MINPODS  MAXPODS  REPLICAS
# api    Deployment/api    85%/70%         2        20       4

# Describe for events and conditions
kubectl describe hpa api -n <namespace>
# Conditions:
#   AbleToScale    True   SucceededGetScale
#   ScalingActive  True   ValidMetricFound
#   ScalingLimited False  DesiredWithinRange

# Check metrics server is working
kubectl top pods -n <namespace>
# If this fails → HPA will show <unknown>

# Events that matter
kubectl get events -n <namespace> | grep HPA
# SuccessfulRescale: New size: 4; reason: cpu resource utilization above target
```

---

## VPA — Vertical Pod Autoscaler

### Why VPA?

HPA adds more pods. VPA makes each pod bigger (more CPU/memory). Use when:
- **Singleton workloads** — only one instance can run (leader-elected, stateful, CronJob)
- **Memory-bound** workloads — memory doesn't decrease with more replicas (ML model loaded in memory)
- **Right-sizing** — you don't know the right requests/limits; start with VPA in `Off` mode for recommendations

<div class="quiz-card">
  <p class="quiz-q">Why doesn't HPA help a singleton, memory-bound workload (e.g. a leader-elected service holding a large in-memory model)?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>HPA's only lever is adding more pods, but a singleton by definition can only run one instance &mdash; there's nobody to add. And memory usage per instance doesn't shrink just because more replicas exist elsewhere; each one still needs the whole model loaded. Making that one pod bigger (VPA) is the only lever left.</div>
</div>

### VPA Architecture

```mermaid
graph TD
    VPA_ADM["VPA Admission Controller<br>(MutatingWebhook)"] -->|"inject requests on pod create"| POD["Pod<br>resources patched at creation"]
    VPA_REC["VPA Recommender<br>(reads metrics history)"] -->|"update VPA object"| VPA_OBJ["VPA Object<br>spec.updatePolicy.updateMode"]
    VPA_UPD["VPA Updater<br>(evicts pods to apply)"] -->|"evict pod if limits too low"| POD
    METRICS["Metrics Server / Prometheus"] -->|"historical CPU/mem"| VPA_REC
```

Three components:
1. **Recommender** — watches pod resource usage history, computes `lowerBound`, `target`, `upperBound`
2. **Updater** — evicts pods that are too far from target (so Admission Controller can inject new values on restart)
3. **Admission Controller** — patches `resources` on pod creation (Mutating webhook)

The three components as one cycle:

<div class="stepper">
  <div class="stepper-panels">
    <div class="stepper-panel active">
      <strong>1. Metrics collected.</strong> Metrics Server / Prometheus records each container's historical CPU and memory usage over time.
    </div>
    <div class="stepper-panel">
      <strong>2. Recommender computes bounds.</strong> It watches that history and writes <code>lowerBound</code>, <code>target</code>, and <code>upperBound</code> per container into the VPA object's status.
    </div>
    <div class="stepper-panel">
      <strong>3. Updater compares to target.</strong> If the running pod's current resources are too far from the recommended target, the Updater evicts it &mdash; only in <code>Recreate</code>/<code>Auto</code> mode.
    </div>
    <div class="stepper-panel">
      <strong>4. Admission Controller patches on restart.</strong> When the evicted pod's replacement is created, the MutatingWebhook injects the new <code>resources.cpu</code>/<code>memory</code> before it starts. The running pod itself is never edited in place.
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
  <p class="quiz-q">Which VPA component actually restarts a running pod, and which one sets its new CPU/memory values?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>The <strong>Updater</strong> triggers the restart, by evicting the pod once its resources are too far from the Recommender's target. The <strong>Admission Controller</strong> is what actually sets the new values, by patching <code>resources</code> on the replacement pod at creation time &mdash; the Updater itself never edits a pod's resources, it only evicts.</div>
</div>

### VPA Update Modes

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: api-vpa
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: api
  updatePolicy:
    updateMode: "InPlaceOrRecreate"    # Off | Initial | Recreate | InPlaceOrRecreate (Auto = deprecated alias of Recreate)
  resourcePolicy:
    containerPolicies:
    - containerName: api
      minAllowed:
        cpu: 100m
        memory: 128Mi
      maxAllowed:
        cpu: 4
        memory: 4Gi
      controlledResources: ["cpu", "memory"]
```

| Mode | What it does |
|------|-------------|
| `Off` | Recommendations only — no changes applied. Use first to baseline. |
| `Initial` | Sets requests at pod creation, never touches running pods |
| `Recreate` | Evicts pods to apply new recommendations (causes restart) |
| `InPlaceOrRecreate` | Resizes the running pod via the `pods/resize` subresource (no restart, K8s 1.33+ beta / 1.35 GA); evicts only if the in-place resize can't be applied. VPA 1.4+, on by default from 1.5 |
| `Auto` | **Deprecated since VPA 1.4.0** — behaves like `Recreate`. Migrate to `Recreate` or `InPlaceOrRecreate` |

<div class="quiz-card">
  <p class="quiz-q">In <code>Off</code> mode, does the VPA Recommender still run and calculate target CPU/memory?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Yes. <code>Off</code> only stops changes being <em>applied</em> &mdash; the Recommender keeps computing lower/target/upper bounds the whole time. That's exactly why <code>Off</code> is the recommended first step: you get real recommendations to eyeball before ever letting <code>Recreate</code>/<code>InPlaceOrRecreate</code> touch a running pod.</div>
</div>

### VPA for Singleton Applications

```mermaid
sequenceDiagram
    participant VPA_R as VPA Recommender
    participant VPA_U as VPA Updater
    participant POD as Singleton Pod
    participant API as API Server

    Note over VPA_R: monitors CPU/mem over time
    VPA_R->>API: update VPA status: target.cpu=500m target.memory=1Gi

    Note over VPA_U: pod is using 200m CPU but limit is 100m --> throttled
    VPA_U->>POD: evict (SIGTERM)
    Note over POD: pod restarts
    VPA_ADM->>POD: on admission: inject cpu=500m memory=1Gi
    POD->>API: running with correct resources

    Note over POD: ⚠️ Singleton = downtime during eviction
    Note over POD: Mitigation: updateMode=InPlaceOrRecreate (no restart if it fits)<br>or updateMode=Initial
```

With in-place resize, the same recommendation reaches the singleton without an eviction:

```mermaid
sequenceDiagram
    participant VPA_U as VPA Updater
    participant API as API Server
    participant K as kubelet
    participant POD as Singleton Pod

    Note over VPA_U: updateMode=InPlaceOrRecreate
    VPA_U->>API: PATCH pods/resize cpu=500m memory=1Gi
    API->>K: desired resources changed
    alt node has room
        K->>POD: update cgroup limits, same container, no restart
        Note over POD: ✅ zero downtime
    else PodResizePending (Infeasible / Deferred too long)
        VPA_U->>POD: fall back to eviction (Recreate path)
        Note over POD: ⚠️ restart, same as before
    end
```

**Singleton + VPA caveat:** Every Updater eviction = restart = downtime for singleton. Mitigations:
1. Use `updateMode: InPlaceOrRecreate` (Kubernetes 1.33+, GA in 1.35) — most resizes apply with no restart; eviction only happens when the node can't fit the new size
2. Use `updateMode: Initial` — recommendations applied at next natural restart only
3. Use `updateMode: Off` + manually apply recommendations during maintenance window
4. Add a PDB with `minAvailable: 1` — the Updater respects PDBs, so it can never evict the singleton (pair with `Initial` or `InPlaceOrRecreate` so recommendations still land)

<div class="quiz-card">
  <p class="quiz-q">For a singleton pod, what's the practical effect every time the VPA Updater evicts it to apply a new recommendation?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Downtime. A normal Deployment has other replicas to absorb traffic during an eviction; a singleton has none, so every Updater-triggered eviction is a real outage window until the pod restarts and the Admission Controller re-injects its resources. That's why singleton + VPA calls for <code>updateMode: InPlaceOrRecreate</code> (resizes without a restart when the node has room), <code>Initial</code>/<code>Off</code>, or a PDB with <code>minAvailable: 1</code> to block evictions — not <code>Recreate</code> or the deprecated <code>Auto</code>.</div>
</div>

### Checking VPA Recommendations

```bash
kubectl describe vpa api-vpa
# Status:
#   Recommendation:
#     Container Recommendations:
#       Container Name: api
#       Lower Bound:
#         Cpu:     100m
#         Memory:  256Mi
#       Target:                  ← use this for requests
#         Cpu:     400m
#         Memory:  768Mi
#       Uncapped Target:
#         Cpu:     400m
#         Memory:  768Mi
#       Upper Bound:             ← use this for limits
#         Cpu:     2
#         Memory:  2Gi
```

### HPA + VPA: Can You Use Both?

**Not on the same metric.** Whether combining them works or fights itself comes down entirely to what each one is watching. Flip between the two states:

<div class="toggle-switch">
  <div class="toggle-buttons">
    <button data-toggle-opt="conflict" class="active state-bad">Conflicting</button>
    <button data-toggle-opt="together" class="state-ok">Working together</button>
  </div>
  <div class="toggle-panel active" data-toggle-panel="conflict">
    <strong>Both target CPU.</strong> VPA increases pod CPU &rarr; pods use less CPU &rarr; HPA reads that as under target and scales in (fewer pods) &rarr; more load lands on each surviving pod &rarr; VPA increases CPU again &rarr; loop. Two controllers reacting to the same signal from opposite directions, each one's action becoming the other's next trigger.
  </div>
  <div class="toggle-panel" data-toggle-panel="together">
    <strong>Different signals, or one side passive.</strong> HPA on a custom metric (RPS, queue depth) + VPA on CPU/memory &mdash; they're no longer watching the same number, so one's correction doesn't retrigger the other. Or: VPA in <code>Off</code> mode (recommendations only) + HPA on CPU &mdash; VPA never actually changes anything, you apply its recommendations manually, so there's nothing for HPA to react to.
  </div>
</div>

<div class="quiz-card">
  <p class="quiz-q">HPA and VPA are both configured against CPU utilization on the same Deployment. Why does this create a feedback loop instead of just working extra well?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>VPA raises each pod's CPU allocation, so the same total load now shows up as a lower utilization percentage per pod. HPA reads that drop as being under target and scales in, removing pods. Fewer pods means more load per survivor, so VPA raises CPU again &mdash; repeat indefinitely. They're both reacting to the exact same signal from opposite directions rather than covering different dimensions.</div>
</div>
