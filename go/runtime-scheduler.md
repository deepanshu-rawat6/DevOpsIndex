# Go Runtime Scheduler

<div class="prereq-chips">
  <span class="prereq-chip">Go — Concurrency</span>
  <span class="prereq-chip">Go — Sync Primitives</span>
</div>

Go runs thousands of goroutines on a handful of OS threads. This page explains the machinery that makes that work: the G/M/P model, the scheduling loop, work stealing, async preemption, and the netpoller.

## M:N Threading Model

Most languages map goroutines (or green threads) to OS threads 1:1. That's simple but expensive: every goroutine that blocks on I/O occupies an OS thread, each of which needs ~1 MB of stack and involves the kernel scheduler.

Go uses **M:N threading** — N goroutines multiplexed onto M OS threads, where M ≪ N.

| Model | Thread per goroutine | Stack per goroutine | Blocking cost |
|-------|---------------------|--------------------|-|
| 1:1 (Java threads, pthreads) | Yes | ~1 MB (OS default) | Blocks an OS thread |
| M:N (Go goroutines) | No | 2 KB initial, grows dynamically | Parks the goroutine, OS thread is reused |

A Go program doing 50,000 concurrent HTTP requests uses ~50,000 goroutines but typically only `runtime.NumCPU()` OS threads. The kernel never sees the goroutine count — it only sees the OS threads.

## The G, M, and P

The scheduler is built on three abstractions:

**G — Goroutine.** A lightweight execution unit. Holds:
- Its own stack (starts at 2 KB, grows/shrinks by copying)
- Program counter (where it's currently executing)
- State: `_Grunnable`, `_Grunning`, `_Gwaiting`, `_Gdead`, `_Gsyscall`
- A pointer to the goroutine function and deferred calls

**M — Machine (OS thread).** A real OS thread managed by the Go runtime. An M:
- Executes Go code when it holds a P
- Can call into cgo directly (no P needed, but can't run goroutines)
- Blocks when it enters a long syscall; the runtime detects this and hands the P to another M

**P — Processor.** A logical CPU context. The P is the **permit to run Go code** — an M without a P sits idle. Each P owns:
- A local run queue (ring buffer, max 256 goroutines)
- A pointer to the currently-running G
- Per-P caches (memory allocator mcache, defer pool)

`GOMAXPROCS` controls how many Ps exist. Default: `runtime.NumCPU()` — or, since Go 1.25 on Linux, the container's cgroup CPU limit if that is lower (see [GOMAXPROCS in containers](#gomaxprocs-in-containers-go-125)).

```mermaid
graph TD
    subgraph "OS / Kernel"
        K["Kernel Scheduler"]
    end

    subgraph "Go Runtime"
        P0["P0\nrun queue: [G3, G4, G5]"]
        P1["P1\nrun queue: [G6, G7]"]
        M0["M0 (OS thread)"] --> P0
        M1["M1 (OS thread)"] --> P1
        M2["M2 (OS thread, no P)\nin syscall"]
        G0["G0 (running on M0)"] --> M0
        G1["G1 (running on M1)"] --> M1
        GQ["Global run queue\n[G8, G9, G10]"]
    end

    K --> M0
    K --> M1
    K --> M2
```

The rule: **M must hold a P to run goroutines**. When M0 completes G0, it picks the next G from P0's local queue.

## The Scheduling Loop

The core scheduling loop runs inside each M:

```
schedule() → findRunnable() → execute(G) → [G yields or parks] → schedule()
```

`findRunnable()` checks sources in priority order:

<div class="stepper">
  <div class="stepper-panels">
    <div class="stepper-panel active">
      <strong>1. Every 61 ticks: check the global run queue.</strong> This prevents global-queue starvation. If P0's local queue is always full of fresh goroutines, goroutines sitting in the global queue would wait forever without this periodic check. One G is dequeued from the global queue every 61 scheduling cycles.
    </div>
    <div class="stepper-panel">
      <strong>2. Check the local run queue.</strong> P's own ring buffer holds up to 256 goroutines. Dequeue from the head (FIFO). This is the fast path — no locking, no coordination with other Ps needed.
    </div>
    <div class="stepper-panel">
      <strong>3. Work steal from another P (or netpoll).</strong> If the local queue is empty and the global queue is empty: steal half the goroutines from a randomly chosen P's local queue (from its tail). If nothing to steal, check the netpoller for ready network I/O. If still nothing, the M parks itself.
    </div>
  </div>
  <div class="stepper-controls">
    <button class="stepper-prev">← Prev</button>
    <span class="stepper-dots"></span>
    <span class="stepper-label"></span>
    <button class="stepper-next">Next →</button>
  </div>
</div>

## Work Stealing

When P0 runs out of work, it steals **half** the goroutines from a victim P's **tail**.

```mermaid
graph LR
    subgraph "Before steal"
        P0Q["P0 local queue\n[ empty ]"]
        P1Q["P1 local queue\n[ G1 G2 G3 G4 G5 G6 G7 G8 ]"]
    end

    subgraph "After steal (P0 takes 4 from P1's tail)"
        P0Q2["P0 local queue\n[ G5 G6 G7 G8 ]"]
        P1Q2["P1 local queue\n[ G1 G2 G3 G4 ]"]
    end

    P0Q -->|"steal"| P0Q2
    P1Q -->|"shrink"| P1Q2
```

**Why steal from the tail?** P1 consumes its queue from the head. Stealing from the tail means P0 takes the goroutines P1 was least likely to run next — the "coldest" entries in the queue. This minimizes cache contention: P1's head goroutines stay warm in cache, P0 gets goroutines that haven't been touched recently.

<div class="quiz-card">
  <p class="quiz-q">P0's local queue is empty. P1 has 8 goroutines queued (G1–G8, G1 at head). How many does P0 steal, and which ones?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>P0 steals 4 — half of 8. It takes from P1's tail, so it gets G5, G6, G7, G8. P1 keeps G1–G4 and continues running from G1. This keeps P1's "hot" goroutines in its local cache while giving P0 a full batch of work to run.</div>
</div>

## Async Preemption (Go 1.14)

Before Go 1.14, the scheduler was **cooperative**: a goroutine yielded only at function calls (which the compiler inserted yield checks into). A tight loop with no function calls could monopolize its P indefinitely:

```go
// Before Go 1.14: this goroutine never yields
go func() {
    for {
        // no function calls → no preemption point → P is stuck
        i++
    }
}()
```

**Go 1.14 added signal-based async preemption.** The `sysmon` goroutine (runs outside the P/M scheduler, on its own OS thread) detects when an M has been running the same G for >10ms and sends it `SIGURG`. The signal handler modifies the goroutine's stack frame to inject a call to `asyncPreempt`, which cooperatively parks the goroutine and returns the P to the scheduler.

```go
// Go 1.14+: this goroutine will be preempted after ~10ms even with no function calls
go func() {
    for {
        i++ // SIGURG can interrupt here now
    }
}()
```

**Caveat: `runtime.LockOSThread()`**

```go
runtime.LockOSThread()
// G is now pinned to its M — preemption still happens, but the M won't be reused
// by other goroutines. Required for: cgo with thread-local storage, OS-level
// thread affinity, GUI toolkits (must run on main thread).
defer runtime.UnlockOSThread()
```

When a G calls `LockOSThread()`, its M is reserved exclusively for that G. The M won't be handed to another G even if the G parks. Use sparingly — each locked G consumes a dedicated OS thread.

## The Netpoller

Network I/O in Go is non-blocking at the OS level, but **blocking at the goroutine level**. The netpoller bridges these two worlds.

When a goroutine calls `net.Conn.Read()` and the data isn't ready:

```mermaid
sequenceDiagram
    participant G as Goroutine
    participant R as Go Runtime
    participant NP as Netpoller (epoll/kqueue)
    participant K as Kernel

    G->>R: net.Conn.Read() — data not ready
    R->>NP: register fd, park G (state → Gwaiting)
    R->>G: release M (M picks up next runnable G)
    Note over G: G is parked — holds NO OS thread, NO P
    K->>NP: fd becomes readable (epoll event)
    NP->>R: netpoll() returns ready Gs
    R->>G: re-queue G as Grunnable
    G->>G: Read() returns data
```

The key insight: **while waiting for I/O, the goroutine holds no OS thread and no P**. The M is free to run other goroutines immediately. This is why Go can handle tens of thousands of concurrent connections with only `GOMAXPROCS` OS threads.

<div class="quiz-card">
  <p class="quiz-q">A goroutine calls <code>net.Conn.Read()</code> and the data hasn't arrived yet. Which resources does it hold while waiting?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>None. The goroutine's state transitions to <code>_Gwaiting</code> and it's moved off the run queue into the netpoller's wait list. It releases both its P (returned to the scheduler so another goroutine can run) and its M (which picks up the next runnable goroutine immediately). The goroutine only holds its own stack memory — no OS thread, no CPU time.</div>
</div>

## Goroutine State Machine

```mermaid
stateDiagram-v2
    [*] --> Runnable : go func()
    Runnable --> Running : findRunnable() picks G
    Running --> Runnable : preempted (SIGURG) or runtime.Gosched()
    Running --> Waiting : chan recv, mutex, net I/O, time.Sleep
    Waiting --> Runnable : channel send, mutex unlock, fd ready, timer fires
    Running --> Syscall : enters OS syscall
    Syscall --> Runnable : syscall returns (M may have lost P)
    Running --> Dead : function returns
    Dead --> [*]
```

Notable transitions:
- **Running → Waiting**: the G parks itself (e.g., blocks on a channel receive). It releases the P.
- **Running → Syscall**: M enters kernel mode. `sysmon` watches this; if the syscall takes >20µs, it hands the P to another M (called "hand-off").
- **Syscall → Runnable**: syscall returns. If the original P is gone, the M tries to acquire any idle P; if none available, G goes to the global run queue and M parks.

## GOMAXPROCS

`GOMAXPROCS` sets the number of Ps — the maximum number of goroutines that can execute Go code simultaneously.

```go
prev := runtime.GOMAXPROCS(4) // set to 4, returns old value
fmt.Println(runtime.NumCPU()) // logical CPUs usable by the process (affinity mask) — not the cgroup CPU limit
```

<div class="tab-group">
  <div class="tab-buttons">
    <button data-tab="cpu" class="active">CPU-bound</button>
    <button data-tab="io">I/O-bound</button>
    <button data-tab="one">GOMAXPROCS=1</button>
  </div>
  <div class="tab-panels">
    <div class="tab-panel active" data-tab-panel="cpu">
      <strong>CPU-bound work:</strong> GOMAXPROCS directly controls parallelism. Leave it at the default for maximum throughput — <code>runtime.NumCPU()</code>, or the container's CPU limit on Go 1.25+. More Ps than cores → context switch overhead with no benefit. Less Ps → CPU cores sit idle.
      <pre><code>// CPU-bound: saturate all cores (bare metal / VM).
// In a container, don't do this — it overrides Go 1.25's cgroup-aware default.
runtime.GOMAXPROCS(runtime.NumCPU())</code></pre>
    </div>
    <div class="tab-panel" data-tab-panel="io">
      <strong>I/O-bound work:</strong> GOMAXPROCS barely matters. Goroutines spend most of their time parked in the netpoller — not consuming a P. Even GOMAXPROCS=1 handles thousands of concurrent connections because goroutines aren't actually running simultaneously; they're waiting for the kernel. The bottleneck is network latency, not CPU.
    </div>
    <div class="tab-panel" data-tab-panel="one">
      <strong>GOMAXPROCS=1:</strong> Only one goroutine runs at a time (no parallelism), but concurrency still works — goroutines yield at channel ops, syscalls, and preemption points, giving other goroutines a turn. Useful for reproducing race conditions that hide under parallelism, or for single-core environments.
      <pre><code>// Reproduces data races that parallelism masks
runtime.GOMAXPROCS(1)</code></pre>
    </div>
  </div>
</div>

### GOMAXPROCS in containers (Go 1.25+)

A Kubernetes CPU limit is not a CPU *count*: `limits.cpu: 2` becomes a cgroup bandwidth quota (`cpu.max = 200000 100000` — 200 ms of CPU per 100 ms period), and the container can still run on every core of the node. Before Go 1.25, the runtime ignored that quota and set `GOMAXPROCS` to the node's core count. On a 64-core node, a pod limited to 2 CPUs got 64 Ps, so up to 64 threads burned the 200 ms budget in about 3 ms of wall time — then the whole container was **throttled** for the remaining ~97 ms of the period. That showed up as p99 latency spikes, and is why `uber-go/automaxprocs` became standard.

```mermaid
graph TD
    classDef bad  fill:#e74c3c,stroke:#c0392b,color:#fff
    classDef good fill:#2ecc71,stroke:#27ae60,color:#000
    classDef info fill:#3498db,stroke:#2980b9,color:#fff

    POD["Pod: limits.cpu = 2 on a 64-core node"]:::info
    POD --> CG["cgroup v2 cpu.max = 200000 100000 (2 CPUs of time per period)"]:::info
    CG --> OLD["Go ≤ 1.24: GOMAXPROCS = NumCPU = 64"]:::bad
    CG --> NEW["Go 1.25+: GOMAXPROCS = min(NumCPU, ceil(limit)) = 2"]:::good
    OLD --> T["64 Ps run in parallel, quota spent in ~3ms, throttled ~97ms of every 100ms, p99 spikes"]:::bad
    NEW --> OK["2 Ps, quota spread across the period, no throttling cliff"]:::good
```

Go 1.25 changed the default on Linux:

- At startup the runtime reads the cgroup CPU bandwidth limit (v1 or v2). If it is lower than the logical CPU count, `GOMAXPROCS` defaults to the limit, **rounded up** (a 2.5-CPU limit → 3), with a floor of 2.
- The runtime **re-checks periodically** and adjusts `GOMAXPROCS` if the limit or the CPU affinity mask changes (e.g. after an in-place pod resize).
- It reads the **limit**, not the **request** — a pod with `requests.cpu: 2` and no limit still gets `NumCPU`.
- Setting `GOMAXPROCS` yourself (env var or `runtime.GOMAXPROCS(n)`) disables both behaviours. `runtime.SetDefaultGOMAXPROCS()` restores the automatic value.
- It only applies when the module's `go.mod` says `go 1.25` or later. Opt out with `GODEBUG=containermaxprocs=0` (ignore cgroup limit) or `updatemaxprocs=0` (no periodic updates).

```go
// Go 1.25+: usually nothing to do — remove automaxprocs once go.mod says go 1.25.
fmt.Println(runtime.NumCPU())      // 64 — node cores (or affinity mask)
fmt.Println(runtime.GOMAXPROCS(0)) // 2  — derived from the cgroup CPU limit
```

<div class="quiz-card">
  <p class="quiz-q">A Go 1.25 service runs in a pod with <code>requests.cpu: 1</code> and <code>limits.cpu: 1.5</code> on a 32-core node. What does <code>GOMAXPROCS</code> default to, and what would it have been on Go 1.24 without automaxprocs?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Go 1.25 reads the cgroup limit (1.5 CPUs) and rounds up, so GOMAXPROCS = 2 — the request plays no part. On Go 1.24 it would have been 32 (the node's core count), letting 32 threads drain the 150 ms-per-period quota almost instantly and get throttled for the rest of each period.</div>
</div>

## Visualizing Scheduler Decisions

**`runtime/trace` — full fidelity**

```bash
# Instrument your program:
f, _ := os.Create("trace.out")
trace.Start(f)
defer trace.Stop()

# Run, then view:
go tool trace trace.out
```

The trace viewer (Chrome-based) shows:
- Per-goroutine timeline: Runnable → Running → Waiting states
- GC phases (mark, sweep, STW pauses)
- Syscall blocks and their duration
- Netpoller wakeups
- Which P/M each goroutine ran on

**`GODEBUG=schedtrace=1000` — lightweight text dump**

```bash
GODEBUG=schedtrace=1000 ./myapp
# prints one line per second:
# SCHED 1000ms: gomaxprocs=8 idleprocs=6 threads=10 spinningthreads=0 \
#   idlethreads=3 runqueue=0 [0 0 0 0 0 0 0 0]
```

Fields: `runqueue` = global run queue depth; `[0 0 0 0 ...]` = per-P local queue lengths. High global queue + idle Ps → work isn't being distributed — check if goroutines are pinned or GOMAXPROCS is too low.

**`GODEBUG=scheddetail=1`** (combine with `schedtrace`) dumps per-goroutine state, useful for deadlock analysis.

---

<div class="quiz-card">
  <p class="quiz-q">You call <code>runtime.LockOSThread()</code> inside a goroutine, then the goroutine blocks on a channel receive. What happens to the OS thread?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>The goroutine parks and its state becomes <code>_Gwaiting</code>. But because of <code>LockOSThread()</code>, the OS thread (M) is reserved exclusively for this goroutine — it cannot be handed to other goroutines. The M sits idle until the goroutine becomes runnable again. This is why <code>LockOSThread()</code> should be used only when necessary: it pins one OS thread per goroutine for the goroutine's entire life (or until <code>UnlockOSThread()</code>).</div>
</div>

<div class="quiz-card">
  <p class="quiz-q">GOMAXPROCS=4, and your program has 10,000 goroutines all doing <code>time.Sleep(1 * time.Second)</code> simultaneously. How many OS threads are actively running?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>Very few — likely just 4 or fewer. <code>time.Sleep</code> parks the goroutine (<code>_Gwaiting</code>) with a timer registered in the runtime. The 10,000 goroutines are all waiting, consuming no P and no M. When their timers fire, they move back to <code>_Grunnable</code> and compete for one of the 4 Ps. GOMAXPROCS controls running goroutines, not waiting ones.</div>
</div>

<div class="quiz-card">
  <p class="quiz-q">How does work stealing prevent a situation where one P has a backlog of 200 goroutines while another P sits idle?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>When P1's local queue is empty and the global queue is empty, <code>findRunnable()</code> calls <code>stealWork()</code>, which picks a random victim P (P0 with its 200 goroutines) and atomically moves half — 100 goroutines — from P0's tail to P1's local queue. P1 is now fully loaded and P0 still has 100 goroutines. The steal is lock-free (uses CAS on the ring buffer indices), so it's cheap. Without work stealing, P1 would park its M while P0 is overloaded.</div>
</div>
