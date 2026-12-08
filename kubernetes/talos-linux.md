# Talos Linux — An API-Managed OS for Kubernetes Nodes

[kubeadm-bootstrap](./kubeadm-bootstrap.md) builds a cluster on a general-purpose distro: you SSH in, install packages, edit files, and every node slowly drifts from the others. **Talos Linux** (by Sidero Labs) takes the opposite position — the node OS exists only to run Kubernetes, so it has **no SSH, no shell, no package manager**, and a read-only root filesystem. Every change goes through a declarative YAML machine config, applied over an mTLS-authenticated gRPC API. It has become a common choice for on-prem, edge and homelab clusters, and for anyone who wants nodes to be cattle down to the OS.

<div class="quiz-progress" data-quiz-progress>
  <span class="quiz-progress-label">0/0 checks</span>
  <span class="quiz-progress-bar"><span class="quiz-progress-fill"></span></span>
</div>

---

## What's on a Talos Node

```mermaid
graph TD
    classDef api  fill:#9b59b6,stroke:#8e44ad,color:#fff
    classDef sys  fill:#3498db,stroke:#2980b9,color:#fff
    classDef k8s  fill:#2ecc71,stroke:#27ae60,color:#000
    classDef disk fill:#95a5a6,stroke:#7f8c8d,color:#000
    classDef you  fill:#f39c12,stroke:#d68910,color:#000

    ADMIN["talosctl on your laptop / CI<br>(client cert from talosconfig)"]:::you -->|"gRPC + mTLS :50000"| APID
    subgraph NODE["Talos node"]
        MACHINED["machined (PID 1)<br>applies machine config, runs services"]:::sys
        APID["apid: the node's API"]:::api
        TRUSTD["trustd: issues certs to other nodes"]:::api
        CTD["containerd"]:::sys
        KUBELET["kubelet"]:::k8s
        ETCD["etcd (control-plane nodes)"]:::k8s
        STATIC["static pods: kube-apiserver, scheduler, controller-manager"]:::k8s
        MACHINED --> APID & TRUSTD & CTD & KUBELET & ETCD
        KUBELET --> STATIC
        ROOT["SquashFS root, read-only, signed image"]:::disk
        EPH["EPHEMERAL partition /var: containerd images, pod data"]:::disk
        STATEP["STATE partition: machine config"]:::disk
    end
```

Talos ships only what Kubernetes needs — a few dozen binaries instead of a full userland. There is nothing to SSH into and nothing to `apt upgrade`: the attack surface is small, and two nodes with the same machine config are identical.

<div class="tab-group">
  <div class="tab-buttons">
    <button data-tab="trad" class="active">Ubuntu + kubeadm</button>
    <button data-tab="talos">Talos</button>
  </div>
  <div class="tab-panels">
    <div class="tab-panel active" data-tab-panel="trad">
      <strong>Change a sysctl:</strong> SSH in, edit <code>/etc/sysctl.d/</code>, reload — on every node, and hope config management catches the one someone hand-edited. <strong>Upgrade the OS:</strong> <code>apt upgrade</code>, reboot, hope nothing in the long tail of packages broke containerd. <strong>Debug:</strong> full shell, any tool. <strong>Drift:</strong> inevitable over time.
    </div>
    <div class="tab-panel" data-tab-panel="talos">
      <strong>Change a sysctl:</strong> add it to <code>machine.sysctls</code> in the config and <code>talosctl apply-config</code> (or <code>patch</code>) — applied the same way everywhere. <strong>Upgrade the OS:</strong> <code>talosctl upgrade</code> writes a new image to the inactive boot slot and reboots, with automatic rollback if it fails to boot. <strong>Debug:</strong> API calls (<code>talosctl logs</code>, <code>dmesg</code>, <code>pcap</code>) or <code>kubectl debug node/…</code> for a privileged pod. <strong>Drift:</strong> nothing to drift — no mutable OS state outside the config.
    </div>
  </div>
</div>

<div class="quiz-card">
  <p class="quiz-q">An on-call engineer needs to look at a Talos node's network interfaces during an incident. There's no SSH. What are their options?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Use the Talos API — <code>talosctl -n &lt;ip&gt; get links</code>/<code>get addresses</code>/<code>get routes</code>, <code>talosctl logs</code>, <code>talosctl dmesg</code>, <code>talosctl pcap</code> for packet captures, or <code>talosctl dashboard</code>. For anything needing arbitrary tools, <code>kubectl debug node/&lt;name&gt; -it --image=nicolaka/netshoot</code> starts a privileged pod in the host's network namespace — if the Kubernetes API is still reachable.</div>
</div>

---

## Building a Cluster

```mermaid
sequenceDiagram
    participant A as Admin (talosctl)
    participant CP1 as Control plane 1
    participant CP2 as Control plane 2-3
    participant W as Workers

    A->>A: talosctl gen config prod https://k8s.example.com:6443
    Note over A: controlplane.yaml, worker.yaml, talosconfig (CA + client cert)
    Note over CP1,W: nodes booted from Talos ISO / PXE / cloud image, waiting in maintenance mode
    A->>CP1: apply-config --insecure --file controlplane.yaml
    A->>CP2: apply-config --insecure --file controlplane.yaml
    A->>W: apply-config --insecure --file worker.yaml
    Note over CP1,W: nodes install to disk, reboot, start services from config
    A->>CP1: talosctl bootstrap (once, on ONE node)
    CP1->>CP1: initialise etcd, start control-plane static pods
    CP2->>CP1: join etcd cluster
    W->>CP1: kubelets register via the API server endpoint
    A->>CP1: talosctl kubeconfig
```

```bash
# 1. Generate configs (keep these and the secrets they embed safe — they are the cluster)
talosctl gen secrets -o secrets.yaml
talosctl gen config prod https://k8s.example.com:6443 \
  --with-secrets secrets.yaml \
  --config-patch @patches/common.yaml

# 2. Push config to nodes booted into maintenance mode (no auth yet, hence --insecure)
talosctl apply-config --insecure -n 10.0.0.11 --file controlplane.yaml
talosctl apply-config --insecure -n 10.0.0.21 --file worker.yaml

# 3. Bootstrap etcd exactly once
talosctl --talosconfig ./talosconfig -n 10.0.0.11 -e 10.0.0.11 bootstrap

# 4. Get a kubeconfig, check health
talosctl -n 10.0.0.11 kubeconfig
talosctl -n 10.0.0.11 health
```

```yaml
# patches/common.yaml — a strategic-merge patch over the generated config
machine:
  sysctls:
    net.core.somaxconn: "65535"
  kubelet:
    extraArgs:
      rotate-server-certificates: "true"
  install:
    disk: /dev/nvme0n1
cluster:
  network:
    cni:
      name: none          # install Cilium yourself instead of the default Flannel
  proxy:
    disabled: true        # Cilium kube-proxy replacement
```

**Extra drivers** (NVIDIA, iSCSI for Longhorn, DRBD, ZFS, firmware) come as **system extensions** baked into the image. The Sidero **Image Factory** builds an installer image with a chosen set of extensions and gives it a schematic ID you reference in `machine.install.image`.

<div class="quiz-card">
  <p class="quiz-q">Why must <code>talosctl bootstrap</code> run on exactly one control-plane node, exactly once?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Bootstrap initialises a brand-new etcd cluster on that node. The other control-plane nodes then <em>join</em> it. Running bootstrap on a second node (or again later) would create a separate single-member etcd cluster — a split brain with two independent sources of truth. Talos refuses to bootstrap a node that already has etcd data for that reason.</div>
</div>

---

## Upgrades: A/B Images and Rollback

<div class="stepper">
  <div class="stepper-panels">
    <div class="stepper-panel active">
      <strong>1. Request the upgrade.</strong> <code>talosctl upgrade -n 10.0.0.21 --image factory.talos.dev/installer/&lt;schematic&gt;:v1.x.y</code>. Talos cordons and drains the node through the Kubernetes API first.
    </div>
    <div class="stepper-panel">
      <strong>2. Write to the inactive slot.</strong> The new OS image is written to the boot slot that isn't running. The current slot is untouched.
    </div>
    <div class="stepper-panel">
      <strong>3. Reboot into the new image.</strong> The node boots the new slot. Machine config, etcd data and <code>/var</code> persist across the upgrade.
    </div>
    <div class="stepper-panel">
      <strong>4. Success or rollback.</strong> If the new image boots and Talos comes up, the node is uncordoned. If it fails to boot, the bootloader falls back to the previous slot automatically; <code>talosctl rollback</code> does it manually.
    </div>
    <div class="stepper-panel">
      <strong>5. Kubernetes is upgraded separately.</strong> <code>talosctl upgrade-k8s --to 1.36.x</code> rolls the control-plane static pods, kube-proxy and kubelets in the right order and respects the <a href="./cluster-upgrades.md">version skew policy</a>. The OS and Kubernetes versions are independent.
    </div>
  </div>
  <div class="stepper-controls">
    <button class="stepper-prev">← Prev</button>
    <span class="stepper-dots"></span>
    <span class="stepper-label"></span>
    <button class="stepper-next">Next →</button>
  </div>
</div>

Upgrade control-plane nodes **one at a time** and check `talosctl health` and `talosctl etcd members` between them — the same quorum arithmetic as any 3-member etcd cluster applies.

---

## When to Choose Talos

| Choose Talos when | Prefer a general-purpose distro (Ubuntu/RHEL + kubeadm, or a managed service) when |
|---|---|
| Bare-metal, on-prem, edge or air-gapped clusters you operate yourself | You're on EKS/GKE/AKS — the provider already manages node OS images |
| You want immutable, identical nodes and GitOps-style config for the OS too | Nodes must also run non-Kubernetes agents that expect a normal Linux userland |
| Security/compliance favours a minimal attack surface with no interactive access | Your team's incident playbooks rely on SSH and host-level tooling and you can't change them yet |

Management options on top: **Omni** (Sidero's SaaS/self-hosted fleet manager with node registration, upgrades and RBAC), **Cluster API** providers for Talos, and Terraform/OpenTofu providers. **KubeSpan** gives nodes a WireGuard mesh so clusters can span sites or clouds without extra networking.
