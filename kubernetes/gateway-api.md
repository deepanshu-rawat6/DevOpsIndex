# Kubernetes Gateway API

Gateway API is the successor to Ingress — a role-oriented, expressive, extensible API for routing traffic into and within Kubernetes clusters.

<div class="quiz-progress" data-quiz-progress>
  <span class="quiz-progress-label">0/0 checks</span>
  <span class="quiz-progress-bar"><span class="quiz-progress-fill"></span></span>
</div>

---

## Why Gateway API Replaces Ingress

The original `Ingress` resource was designed as a minimal abstraction. It covers the 80% case (host + path routing to a service) but requires vendor-specific annotations for anything beyond that — TLS termination policies, header manipulation, traffic splitting, timeouts.

| Limitation | Ingress | Gateway API |
|---|---|---|
| Traffic splitting | Annotations only (vendor-specific) | `HTTPRoute` weights natively |
| Header manipulation | Annotations | `HTTPRoute` filters |
| Role separation | None — cluster admin owns everything | GatewayClass (infra) / Gateway (ops) / Route (dev) |
| TCP/UDP routing | Not supported | `TCPRoute`, `UDPRoute` |
| gRPC routing | Not supported | `GRPCRoute` |
| Multi-cluster | Not supported | Extensible via implementations |
| Portability | Annotations break across controllers | Standard API, portable across implementations |

```mermaid
graph TD
    classDef infra fill:#326ce5,stroke:#254ea8,color:#fff
    classDef ops fill:#9b59b6,stroke:#8e44ad,color:#fff
    classDef dev fill:#2ecc71,stroke:#27ae60,color:#000

    GC["GatewayClass\n(Cluster admin)\nNames the controller implementation"]:::infra
    GW["Gateway\n(Platform team)\nDefines listeners, TLS, IP"]:::ops
    HR["HTTPRoute / GRPCRoute / TCPRoute\n(App team)\nRouting rules to services"]:::dev

    GC --> GW --> HR
```

**Role separation** is the key design win. The cluster administrator installs and configures the `GatewayClass` (which controller to use — Envoy Gateway, Cilium, nginx). The platform team creates `Gateway` objects (what ports and TLS to listen on). App teams create `HTTPRoute` objects (which path goes to which service) — without cluster-admin access.

<div class="quiz-card">
  <p class="quiz-q">An app team needs to add a new path <code>/api/v2</code> to their service. With Ingress, what access do they need? With Gateway API, what access do they need?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>With Ingress, the team typically needs permission to edit the Ingress object — which may be cluster-scoped or managed by a platform team, requiring a PR or ticket. With Gateway API, the app team creates or edits an <code>HTTPRoute</code> in their own namespace pointing to a shared <code>Gateway</code>. The Gateway accepts route attachments from allowed namespaces via <code>allowedRoutes</code>, so the app team self-serves without needing cluster-admin or cross-namespace access.</div>
</div>

---

## Core Resources

### GatewayClass

`GatewayClass` is a cluster-scoped resource naming the controller that handles `Gateway` objects using this class.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: envoy-gateway
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
```

One GatewayClass per controller implementation. Multiple `Gateway` objects can reference the same GatewayClass.

### Gateway

`Gateway` declares which ports and protocols to listen on and which namespaces can attach routes.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: prod-gateway
  namespace: infra
spec:
  gatewayClassName: envoy-gateway
  listeners:
    - name: http
      protocol: HTTP
      port: 80
    - name: https
      protocol: HTTPS
      port: 443
      tls:
        mode: Terminate
        certificateRefs:
          - name: prod-tls-cert
            namespace: infra
      allowedRoutes:
        namespaces:
          from: Selector
          selector:
            matchLabels:
              gateway-access: "true"
```

`allowedRoutes.namespaces` controls which namespaces can attach `HTTPRoute` objects to this Gateway — the primary RBAC mechanism for multi-tenant clusters.

### HTTPRoute

`HTTPRoute` defines L7 routing rules. Each rule matches requests and forwards them to backend services.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: payments-route
  namespace: payments
spec:
  parentRefs:
    - name: prod-gateway
      namespace: infra
  hostnames:
    - "payments.example.com"
  rules:
    - matches:
        - path:
            type: PathPrefix
            value: /api
      filters:
        - type: RequestHeaderModifier
          requestHeaderModifier:
            add:
              - name: X-Forwarded-App
                value: payments
      backendRefs:
        - name: payments-service
          port: 8080
          weight: 90
        - name: payments-service-canary
          port: 8080
          weight: 10
```

Key features shown: header injection via `filters`, and **traffic splitting** via `weight` on multiple `backendRefs` — both impossible without annotations in Ingress.

---

## Ingress NGINX Retirement and Migration

The community **Ingress NGINX** controller (`kubernetes/ingress-nginx`) — historically the default Ingress controller in roughly half of all clusters — was **retired in March 2026**. Kubernetes SIG Network and the Security Response Committee announced it in November 2025 after years of the project running on one or two volunteer maintainers; its planned successor, InGate, was retired with it. Since March 2026 there are no new releases, bug fixes or security patches. Existing installs keep running, but every future CVE stays open — and this is a component that sits on the internet edge and, after the March 2025 "IngressNightmare" critical RCE (CVE-2025-1974) in its admission webhook, has a track record of high-severity bugs.

**What is *not* retiring:** the `Ingress` API itself (`networking.k8s.io/v1`) stays GA and supported, and so do other Ingress controllers. Don't confuse the community controller with **F5's NGINX Ingress Controller** (`nginx/kubernetes-ingress`, annotations prefixed `nginx.org/`) — a separate, still-maintained project.

```bash
# Are you running the retired controller?
kubectl get pods -A -l app.kubernetes.io/name=ingress-nginx
kubectl get ingressclass -o custom-columns=NAME:.metadata.name,CONTROLLER:.spec.controller
# controller "k8s.io/ingress-nginx" = the retired community controller
```

```mermaid
graph TD
    classDef q    fill:#3498db,stroke:#2980b9,color:#fff
    classDef rec  fill:#2ecc71,stroke:#27ae60,color:#000
    classDef alt  fill:#f39c12,stroke:#d68910,color:#000
    classDef bad  fill:#e74c3c,stroke:#c0392b,color:#fff

    START["Running community ingress-nginx"]:::bad --> Q1{"Heavy use of configuration-snippet / server-snippet / custom Lua?"}:::q
    Q1 -->|yes| R1["Audit each snippet first: most map to HTTPRoute filters or policy CRDs, some need redesign"]:::alt
    Q1 -->|no| Q2{"Need annotation-for-annotation compatibility right now?"}:::q
    R1 --> Q2
    Q2 -->|yes| R2["Short term: another Ingress controller (F5 NGINX Ingress, Traefik, HAProxy, cloud LB controller), keep Ingress objects"]:::alt
    Q2 -->|no| R3["Target state: Gateway API implementation (Envoy Gateway, Cilium, Istio, NGINX Gateway Fabric, Traefik, cloud Gateway controllers)"]:::rec
    R2 -.->|"later"| R3
    R3 --> TOOL["Convert with ingress2gateway, review the output by hand"]:::rec
```

<div class="stepper">
  <div class="stepper-panels">
    <div class="stepper-panel active">
      <strong>1. Inventory.</strong> List every Ingress using the ingress-nginx class and every <code>nginx.ingress.kubernetes.io/*</code> annotation in use (<code>kubectl get ingress -A -o json | jq</code>). Annotations are where migrations break: rewrite rules, auth-url / external auth, rate limits, snippets, canary weights, backend protocol, and timeouts all need an explicit equivalent.
    </div>
    <div class="stepper-panel">
      <strong>2. Install the new controller alongside.</strong> Deploy the Gateway API implementation (or replacement Ingress controller) with its own <code>GatewayClass</code>/<code>IngressClass</code> and its own load balancer. Nothing routes to it yet; the old controller keeps serving production.
    </div>
    <div class="stepper-panel">
      <strong>3. Convert routes.</strong> Generate <code>Gateway</code> + <code>HTTPRoute</code> objects with <code>ingress2gateway print --providers=ingress-nginx</code>, then hand-check every annotation it couldn't translate. Use the side-by-side example in <a href="#migration-from-ingress">Migration from Ingress</a> below as the pattern.
    </div>
    <div class="stepper-panel">
      <strong>4. Test on the new IP, then shift traffic.</strong> Hit the new load balancer directly with <code>curl --resolve</code>, run synthetic checks, then move DNS gradually (weighted records) or flip it per hostname. Keep TTLs low so rollback is a DNS change.
    </div>
    <div class="stepper-panel">
      <strong>5. Decommission.</strong> Once traffic on the old controller's load balancer is zero, delete the old Ingress objects, the <code>ingress-nginx</code> release and its <code>ValidatingWebhookConfiguration</code>. A leftover admission webhook pointing at a deleted service will block every future Ingress write.
    </div>
  </div>
  <div class="stepper-controls">
    <button class="stepper-prev">← Prev</button>
    <span class="stepper-dots"></span>
    <span class="stepper-label"></span>
    <button class="stepper-next">Next →</button>
  </div>
</div>

```bash
# ingress2gateway (kubernetes-sigs) — converts Ingress + ingress-nginx annotations to Gateway API
go install github.com/kubernetes-sigs/ingress2gateway@latest
ingress2gateway print --providers=ingress-nginx --all-namespaces > gateway-api.yaml
# Review warnings for annotations it couldn't map before applying anything
```

<div class="quiz-card">
  <p class="quiz-q">Your cluster runs F5's NGINX Ingress Controller with <code>nginx.org/*</code> annotations. Does the March 2026 Ingress NGINX retirement force you to migrate?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>No. The retirement covers the community controller, <code>kubernetes/ingress-nginx</code> (IngressClass controller <code>k8s.io/ingress-nginx</code>, annotations <code>nginx.ingress.kubernetes.io/*</code>). F5's NGINX Ingress Controller is a separate, maintained project, and the Ingress API itself stays GA. Gateway API is still the long-term direction, but there's no security deadline forcing the move.</div>
</div>

---

## Migration from Ingress

<div class="tab-group">
  <div class="tab-buttons">
    <button data-tab="ingress-yaml" class="active">Ingress (before)</button>
    <button data-tab="httproute-yaml">HTTPRoute (after)</button>
  </div>
  <div class="tab-panels">
    <div class="tab-panel active" data-tab-panel="ingress-yaml">

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: payments-ingress
  namespace: payments
  annotations:
    nginx.ingress.kubernetes.io/rewrite-target: /
    nginx.ingress.kubernetes.io/proxy-connect-timeout: "30"
    nginx.ingress.kubernetes.io/canary: "true"
    nginx.ingress.kubernetes.io/canary-weight: "10"
spec:
  ingressClassName: nginx
  tls:
    - hosts:
        - payments.example.com
      secretName: payments-tls
  rules:
    - host: payments.example.com
      http:
        paths:
          - path: /api
            pathType: Prefix
            backend:
              service:
                name: payments-service
                port:
                  number: 8080
```

Problems: `canary-weight` is nginx-specific. A different controller (HAProxy, Traefik) ignores it silently. TLS secret must be in the same namespace as the Ingress.

    </div>
    <div class="tab-panel" data-tab-panel="httproute-yaml">

```yaml
# Gateway (created once by platform team)
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: prod-gateway
  namespace: infra
spec:
  gatewayClassName: envoy-gateway
  listeners:
    - name: https
      protocol: HTTPS
      port: 443
      tls:
        mode: Terminate
        certificateRefs:
          - name: payments-tls
            namespace: infra
      allowedRoutes:
        namespaces:
          from: Selector
          selector:
            matchLabels:
              gateway-access: "true"
---
# HTTPRoute (created by app team in their namespace)
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: payments-route
  namespace: payments
spec:
  parentRefs:
    - name: prod-gateway
      namespace: infra
  hostnames:
    - "payments.example.com"
  rules:
    - matches:
        - path:
            type: PathPrefix
            value: /api
      backendRefs:
        - name: payments-service
          port: 8080
          weight: 90
        - name: payments-service-canary
          port: 8080
          weight: 10
```

Traffic splitting is a first-class field. The `Gateway` owns TLS in the `infra` namespace; the app team's `HTTPRoute` never needs to touch TLS secrets.

    </div>
  </div>
</div>

**Migration strategy:** run Ingress and HTTPRoute in parallel using a dual-stack controller, then shift traffic by updating DNS or load balancer weights. Most controllers (nginx, Cilium, Envoy Gateway) support both APIs simultaneously.

---

## Advanced Routing — Filters and Traffic Policies

`HTTPRoute` filters transform requests in-flight without sidecars or custom middleware.

### Request/response header manipulation

```yaml
rules:
  - filters:
      - type: RequestHeaderModifier
        requestHeaderModifier:
          add:
            - name: X-Request-Id
              value: "generated"   # implementation fills this
          remove:
            - X-Internal-Secret
      - type: ResponseHeaderModifier
        responseHeaderModifier:
          set:
            - name: Cache-Control
              value: "no-store"
    backendRefs:
      - name: api-service
        port: 8080
```

### URL rewrite

```yaml
rules:
  - matches:
      - path:
          type: PathPrefix
          value: /v1
    filters:
      - type: URLRewrite
        urlRewrite:
          path:
            type: ReplacePrefixMatch
            replacePrefixMatch: /api/v1
    backendRefs:
      - name: api-service
        port: 8080
```

### Request mirroring (shadow traffic)

```yaml
rules:
  - filters:
      - type: RequestMirror
        requestMirror:
          backendRef:
            name: api-service-shadow
            port: 8080
    backendRefs:
      - name: api-service
        port: 8080
```

Mirroring sends a copy of every request to the shadow backend. Responses from the mirror are discarded — useful for testing a new version against real traffic without user impact.

---

## ReferenceGrant — Cross-Namespace Security

By default, an `HTTPRoute` in namespace `payments` cannot reference a `Service` in namespace `shared-services`. `ReferenceGrant` explicitly allows this.

```yaml
# In the namespace that OWNS the target resource
apiVersion: gateway.networking.k8s.io/v1beta1
kind: ReferenceGrant
metadata:
  name: allow-payments-to-shared
  namespace: shared-services
spec:
  from:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      namespace: payments
  to:
    - group: ""
      kind: Service
```

This also applies when an `HTTPRoute` references a `Gateway` in a different namespace. Without the `ReferenceGrant`, the cross-namespace reference is silently rejected — the route won't attach.

```mermaid
graph LR
    classDef route fill:#2ecc71,stroke:#27ae60,color:#000
    classDef svc fill:#3498db,stroke:#2980b9,color:#fff
    classDef grant fill:#f39c12,stroke:#e67e22,color:#000

    HR["HTTPRoute\nnamespace: payments"]:::route
    RG["ReferenceGrant\nnamespace: shared-services\nfrom: payments/HTTPRoute\nto: shared-services/Service"]:::grant
    SVC["Service: shared-db-proxy\nnamespace: shared-services"]:::svc

    HR -->|"cross-namespace ref"| RG --> SVC
```

<div class="quiz-card">
  <p class="quiz-q">An <code>HTTPRoute</code> in namespace <code>frontend</code> tries to route to a <code>Service</code> in namespace <code>backend</code>. The route status shows <code>ResolvedRefs: False</code>. What is missing?</p>
  <button class="quiz-reveal">Reveal answer</button>
  <div class="quiz-a" hidden>A <code>ReferenceGrant</code> in the <code>backend</code> namespace is missing. The <code>ReferenceGrant</code> must live in the same namespace as the <em>target</em> resource (the Service) and explicitly list the source namespace (<code>frontend</code>) and the source resource kind (<code>HTTPRoute</code>). Without it, the Gateway controller rejects the cross-namespace reference for security reasons — one namespace cannot pull traffic through a service it doesn't own without that service's namespace granting permission.</div>
</div>

---

## Implementations

Gateway API is a spec; each controller implements it differently.

| Controller | Notes |
|---|---|
| **Envoy Gateway** | CNCF project; uses Envoy proxy; supports EnvoyPatchPolicy for raw Envoy config |
| **Cilium** | eBPF-native; no sidecar; lowest latency for Gateway API traffic |
| **NGINX Gateway Fabric** | F5's nginx-based Gateway API implementation; familiar data plane for teams leaving ingress-nginx, but routes are rewritten as HTTPRoutes — not an annotation-compatible drop-in |
| **Istio** | Full service mesh; Gateway API is the recommended Istio ingress from v1.16+ |
| **Traefik** | Supports Gateway API alongside its own IngressRoute CRD |
| **HAProxy Ingress** | Gateway API support via separate controller mode |

Check feature conformance at the [Gateway API conformance status page](https://gateway-api.sigs.k8s.io/implementations/) — not all implementations support all route types (GRPCRoute, TCPRoute) or experimental features.

---

## Observability — Status and Conditions

Gateway API controllers report rich status on every object. Always check status when routes don't work.

```bash
# Check Gateway status — is it programmed and ready?
kubectl describe gateway prod-gateway -n infra
# Look for: conditions: Programmed: True, Accepted: True

# Check HTTPRoute status — is it attached to the Gateway?
kubectl describe httproute payments-route -n payments
# Look for:
#   parentRefs:
#     - name: prod-gateway
#       namespace: infra
#       conditions:
#         - type: Accepted
#           status: "True"
#         - type: ResolvedRefs
#           status: "True"
```

Common status conditions and their meanings:

| Condition | Meaning |
|---|---|
| `Accepted: False` | The Gateway or Route was rejected by the controller — check `reason` field |
| `ResolvedRefs: False` | A referenced Service, Secret, or ReferenceGrant is missing |
| `Programmed: False` | Gateway is accepted but the data plane hasn't been configured yet |
| `Conflicted: True` | Two routes claim the same hostname/path — one wins by precedence rules |

```bash
# Watch route conditions live
kubectl get httproute -n payments -w

# Get all routes attached to a Gateway
kubectl get httproutes -A -o json | \
  jq '.items[] | select(.spec.parentRefs[].name == "prod-gateway") | .metadata.name'
```
