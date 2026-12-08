import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const DATA_DIR = path.resolve(__dirname, '../src/data/topics');
const CONTENT_DIR = path.resolve(__dirname, '../src/content/topics');

export const SECTIONS = [
  {
    slug: 'linux', title: 'Linux', order: 1,
    readOrder: ['README', 'commands', 'boot', 'systemd', 'networking', 'network-tools', 'io-models', 'scheduler', 'security', 'memory-tuning', 'strace-perf', 'containers-evolution', 'cgroup-v2', 'proc-internals', 'ebpf-bpftrace', 'signals', 'namespaces', 'filesystem-internals', 'numa-irq-tuning', 'kernel-memory-internals', 'io-schedulers-and-storage', 'perf-and-flamegraphs', 'auditd'],
  },
  {
    slug: 'networking', title: 'Networking', order: 2,
    readOrder: ['README', 'osi-model', 'tcp-udp', 'tls-encryption', 'acme-certificate-automation', 'http-versions', 'grpc-graphql', 'grpc-deep-dive', 'linux-networking', 'bgp-routing', 'load-balancers', 'cdn', 'nslookup-vs-curl', 'zero-trust', 'dns-internals', 'overlay-networks', 'ipvs-and-cni', 'service-mesh', 'quic-http3', 'websocket-internals', 'network-performance-tuning'],
  },
  {
    slug: 'docker', title: 'Docker', order: 3,
    readOrder: ['README', 'networking', 'buildkit', 'docker-security', 'internals', 'debugging', 'compose-advanced', 'runtime-and-alternatives', 'registry-and-distribution', 'volumes-and-storage', 'daemon'],
    sectionPrereqs: [
      { title: 'Linux',      slug: 'linux' },
      { title: 'Networking', slug: 'networking' },
    ],
  },
  {
    slug: 'kubernetes', title: 'Kubernetes', order: 4,
    readOrder: ['kubectl-cheatsheet', 'README', 'workloads', 'resource-limits', 'networking', 'coredns', 'storage', 'rbac', 'autoscaling', 'helm', 'eks-architecture', 'pod-lifecycle', 'controller-pattern', 'custom-resources-operators', 'kubeadm-bootstrap', 'talos-linux', 'kube-proxy-modes', 'cross-node-networking', 'hpa-vpa-internals', 'scheduler-internals', 'policy-security', 'node-shutdown', 'cluster-upgrades', 'gateway-api', 'cost-optimization'],
    sectionPrereqs: [
      { title: 'Docker',     slug: 'docker' },
      { title: 'Linux',      slug: 'linux' },
      { title: 'Networking', slug: 'networking' },
    ],
  },
  {
    slug: 'cicd', title: 'CI/CD', order: 5,
    readOrder: ['README', 'github-actions', 'jenkins', 'jenkins/ecs-agents', 'jenkins/plugin-development', 'argocd', 'gitops-secrets', 'pipeline-design', 'argo-rollouts', 'tekton'],
    sectionPrereqs: [
      { title: 'Docker',     slug: 'docker' },
      { title: 'Kubernetes', slug: 'kubernetes' },
      { title: 'Git',        slug: 'git' },
    ],
  },
  {
    slug: 'iac', title: 'Infrastructure as Code', order: 6,
    readOrder: ['README', 'terraform', 'cloudformation', 'pulumi', 'ansible', 'ansible/core-concepts', 'ansible/cloud-integration', 'ansible/advanced'],
    sectionPrereqs: [
      { title: 'Linux',      slug: 'linux' },
      { title: 'Networking', slug: 'networking' },
    ],
  },
  {
    slug: 'aws', title: 'AWS', order: 7,
    readOrder: ['README', 'services-overview', 'ecs-fargate', 'request-flow-alb-to-pod', 'storage-databases', 'databases-deep-dive', 'messaging-serverless-observability', 'eks', 'iam-deep-dive', 'lambda-internals', 'cost-optimization'],
    sectionPrereqs: [
      { title: 'Linux',      slug: 'linux' },
      { title: 'Networking', slug: 'networking' },
      { title: 'Docker',     slug: 'docker' },
    ],
  },
  {
    slug: 'gcp', title: 'GCP', order: 8,
    readOrder: ['README', 'from-aws', 'services-overview', 'security-compliance', 'compute', 'gke', 'networking', 'request-flow-glb-to-pod', 'storage', 'databases', 'bigquery', 'bigtable', 'data-pipelines', 'serverless', 'messaging', 'reliability-dr', 'cost-optimization', 'migration-methodology', 'observability', 'cicd', 'gcp-vs-aws', 'scenarios'],
    sectionPrereqs: [
      { title: 'Linux',      slug: 'linux' },
      { title: 'Networking', slug: 'networking' },
      { title: 'Docker',     slug: 'docker' },
      { title: 'Kubernetes', slug: 'kubernetes' },
    ],
  },
  {
    slug: 'monitoring', title: 'Monitoring', order: 9,
    readOrder: ['README', 'prometheus', 'alertmanager', 'grafana', 'opentelemetry', 'loki', 'performance-debugging', 'monitoring-scenarios', 'slo-sli', 'alerting-philosophy', 'thanos-mimir', 'distributed-tracing-backend', 'continuous-profiling', 'loki-ruler'],
    sectionPrereqs: [
      { title: 'Linux',      slug: 'linux' },
      { title: 'Kubernetes', slug: 'kubernetes' },
    ],
  },
  {
    slug: 'git', title: 'Git', order: 10,
    readOrder: ['README', 'git-internals', 'git-workflows', 'git-fixes'],
  },
  {
    slug: 'advanced', title: 'Advanced', order: 11,
    readOrder: ['README', 'service-mesh', 'ebpf-observability', 'chaos-engineering', 'chaos-engineering-handson', 'backup-dr', 'dr-zero-downtime', 'low-latency-networking', 'fintech-security', 'fintech-compliance', 'trading-systems', 'trading-data-streaming'],
    prerequisites: {
      'service-mesh':           [{ title: 'Kubernetes',       slug: 'kubernetes' },
                                  { title: 'Networking',      slug: 'networking' }],
      'ebpf-observability':     [{ title: 'Linux (eBPF)',      slug: 'linux/ebpf-bpftrace' },
                                  { title: 'Monitoring',      slug: 'monitoring' }],
      'chaos-engineering':      [{ title: 'Kubernetes',       slug: 'kubernetes' },
                                  { title: 'Monitoring',      slug: 'monitoring' }],
      'backup-dr':              [{ title: 'Kubernetes',       slug: 'kubernetes' },
                                  { title: 'AWS',             slug: 'aws' }],
      'low-latency-networking': [{ title: 'Networking',       slug: 'networking' },
                                  { title: 'Linux',           slug: 'linux' }],
      'fintech-security':       [{ title: 'Networking',       slug: 'networking' },
                                  { title: 'Kubernetes',      slug: 'kubernetes' }],
      'trading-data-streaming': [{ title: 'Kafka Internals',  slug: 'databases/kafka-internals' },
                                  { title: 'System Design',   slug: 'system-design' }],
    },
  },
  {
    slug: 'ai-infra', title: 'AI Infrastructure', order: 12,
    readOrder: ['README', 'gpu-scheduling', 'kueue', 'kuberay', 'model-serving', 'llmops', 'networking', 'distributed-training'],
    sectionPrereqs: [
      { title: 'Kubernetes', slug: 'kubernetes' },
    ],
  },
  {
    slug: 'mlops', title: 'MLOps', order: 13,
    readOrder: ['README', 'experiment-tracking', 'training-pipelines', 'data-drift', 'feature-stores', 'model-cicd', 'data-versioning'],
    sectionPrereqs: [
      { title: 'AI Infrastructure', slug: 'ai-infra' },
      { title: 'Database Internals', slug: 'databases' },
    ],
  },
  {
    slug: 'databases', title: 'Database Internals', order: 14,
    readOrder: ['README', 'postgres-internals', 'mysql-internals', 'vitess', 'mongodb-internals', 'redis-internals', 'etcd', 'lsm-trees', 'kafka-internals', 'kafka-field-guide', 'pulsar-internals', 'clickhouse-internals', 'elasticsearch-internals', 'replication', 'caching', 'backup-strategies', 'cassandra-internals', 'spark-internals', 'iceberg-lakehouse'],
    sectionPrereqs: [
      { title: 'Linux',      slug: 'linux' },
      { title: 'Networking', slug: 'networking' },
    ],
  },
  {
    slug: 'on-prem-k8s', title: 'Databases on Kubernetes', order: 15,
    readOrder: ['README', 'postgres', 'mysql', 'mongodb', 'redis-cluster', 'kafka', 'clickhouse', 'elasticsearch', 'etcd', 'statefulset-patterns'],
    sectionPrereqs: [
      { title: 'Kubernetes',         slug: 'kubernetes' },
      { title: 'Database Internals', slug: 'databases' },
    ],
  },
  {
    slug: 'on-prem-vm', title: 'On-Prem VM Setup', order: 16,
    readOrder: ['README', 'mysql', 'mongodb', 'etcd', 'postgres', 'redis', 'kafka', 'elasticsearch', 'clickhouse'],
    sectionPrereqs: [
      { title: 'Linux',             slug: 'linux' },
      { title: 'Database Internals', slug: 'databases' },
    ],
  },
  {
    slug: 'system-design', title: 'System Design', order: 17,
    readOrder: ['README', 'scaling', 'cap-pacelc', 'rate-limiting', 'async-patterns', 'api-design', 'distributed-transactions', 'file-transfer-storage', 'realtime-chat', 'end-to-end-encryption', 'distributed-id-generation', 'geospatial-services', 'probabilistic-data-structures', 'search-system', 'notification-system', 'observability-system'],
    prerequisites: {
      'scaling':                       [{ title: 'Linux',             slug: 'linux' },
                                        { title: 'Networking',        slug: 'networking' },
                                        { title: 'Database Internals', slug: 'databases' }],
      'cap-pacelc':                    [{ title: 'Scaling',           slug: 'system-design/scaling' },
                                        { title: 'DB Replication',    slug: 'databases/replication' }],
      'rate-limiting':                 [{ title: 'Scaling',           slug: 'system-design/scaling' },
                                        { title: 'Redis Internals',   slug: 'databases/redis-internals' }],
      'async-patterns':                [{ title: 'Scaling',           slug: 'system-design/scaling' },
                                        { title: 'Kafka Internals',   slug: 'databases/kafka-internals' }],
      'api-design':                    [{ title: 'HTTP Versions',     slug: 'networking/http-versions' },
                                        { title: 'gRPC & GraphQL',    slug: 'networking/grpc-graphql' }],
      'distributed-transactions':      [{ title: 'CAP & PACELC',     slug: 'system-design/cap-pacelc' },
                                        { title: 'Async Patterns',    slug: 'system-design/async-patterns' }],
      'file-transfer-storage':         [{ title: 'Scaling',           slug: 'system-design/scaling' },
                                        { title: 'CDN',               slug: 'networking/cdn' },
                                        { title: 'TLS & Encryption',  slug: 'networking/tls-encryption' }],
      'realtime-chat':                 [{ title: 'Scaling',           slug: 'system-design/scaling' },
                                        { title: 'HTTP Versions',     slug: 'networking/http-versions' },
                                        { title: 'Redis Internals',   slug: 'databases/redis-internals' }],
      'end-to-end-encryption':         [{ title: 'Realtime Chat',     slug: 'system-design/realtime-chat' },
                                        { title: 'TLS & Encryption',  slug: 'networking/tls-encryption' }],
      'distributed-id-generation':     [{ title: 'Scaling',           slug: 'system-design/scaling' },
                                        { title: 'CAP & PACELC',      slug: 'system-design/cap-pacelc' }],
      'geospatial-services':           [{ title: 'Scaling',           slug: 'system-design/scaling' },
                                        { title: 'Redis Internals',   slug: 'databases/redis-internals' }],
      'probabilistic-data-structures': [{ title: 'Scaling',           slug: 'system-design/scaling' },
                                        { title: 'Rate Limiting',     slug: 'system-design/rate-limiting' }],
    },
  },
  {
    slug: 'sre', title: 'SRE & Debugging', order: 18,
    readOrder: ['README', 'k8s-debugging', 'k8s-scenarios', 'scenarios-scheduling-scaling', 'linux-debugging', 'aws-scenarios', 'gcp-scenarios', 'cicd-scenarios', 'iac-scenarios', 'sre-concepts', 'oncall-tooling', 'self-healing-aiops', 'db-monitoring'],
    sectionPrereqs: [
      { title: 'Linux',      slug: 'linux' },
      { title: 'Kubernetes', slug: 'kubernetes' },
      { title: 'Monitoring', slug: 'monitoring' },
    ],
  },
  {
    slug: 'coding-practice', title: 'Coding Practice', order: 19,
    readOrder: ['README', 'concurrent-patterns', 'btree', 'skip-list', 'lru-cache', 'rate-limiter-implementations', 'consistent-hashing', 'bloom-filter'],
    prerequisites: {
      'concurrent-patterns':         [{ title: 'Go — Concurrency',              slug: 'go/concurrency' }],
      'btree':                       [{ title: 'PostgreSQL Internals',           slug: 'databases/postgres-internals' }],
      'skip-list':                   [{ title: 'Probabilistic Data Structures',  slug: 'system-design/probabilistic-data-structures' }],
      'lru-cache':                   [{ title: 'Database Internals',             slug: 'databases' }],
      'rate-limiter-implementations': [{ title: 'Rate Limiting',                slug: 'system-design/rate-limiting' }],
      'consistent-hashing':          [{ title: 'Scaling',                       slug: 'system-design/scaling' }],
      'bloom-filter':                [{ title: 'Probabilistic Data Structures',  slug: 'system-design/probabilistic-data-structures' }],
    },
  },
  {
    slug: 'platform-engineering', title: 'Platform Engineering', order: 20,
    readOrder: ['README', 'idp-concepts', 'backstage', 'crossplane', 'developer-self-service', 'multi-tenancy', 'platform-observability', 'cost-attribution', 'workflow-automation', 'ai-sre-agents', 'feature-flags'],
    sectionPrereqs: [
      { title: 'Kubernetes', slug: 'kubernetes' },
      { title: 'CI/CD',      slug: 'cicd' },
      { title: 'IaC',        slug: 'iac' },
    ],
    prerequisites: {
      'crossplane':             [{ title: 'K8s Custom Resources', slug: 'kubernetes/custom-resources-operators' },
                                 { title: 'IaC',                  slug: 'iac' }],
      'multi-tenancy':          [{ title: 'K8s RBAC',             slug: 'kubernetes/rbac' },
                                 { title: 'K8s Networking',        slug: 'kubernetes/networking' }],
      'platform-observability': [{ title: 'Monitoring',            slug: 'monitoring' },
                                 { title: 'SRE Concepts',          slug: 'sre/sre-concepts' }],
      'cost-attribution':       [{ title: 'K8s Resource Limits',   slug: 'kubernetes/resource-limits' },
                                 { title: 'GCP Cost Optimization', slug: 'gcp/cost-optimization' }],
      'workflow-automation':    [{ title: 'CI/CD',                 slug: 'cicd' },
                                 { title: 'Kubernetes',            slug: 'kubernetes' }],
      'ai-sre-agents':          [{ title: 'Monitoring',            slug: 'monitoring' },
                                 { title: 'SRE Concepts',          slug: 'sre/sre-concepts' }],
    },
  },
  {
    slug: 'security-engineering', title: 'Security Engineering', order: 21,
    readOrder: ['README', 'container-security', 'supply-chain', 'secrets-management', 'sast-dast', 'k8s-security', 'threat-modeling', 'zero-trust', 'compliance-automation', 'falco-sidekick'],
    sectionPrereqs: [
      { title: 'Docker',      slug: 'docker' },
      { title: 'Kubernetes',  slug: 'kubernetes' },
      { title: 'CI/CD',       slug: 'cicd' },
    ],
    prerequisites: {
      'supply-chain':       [{ title: 'CI/CD',           slug: 'cicd' }],
      'k8s-security':       [{ title: 'K8s RBAC',        slug: 'kubernetes/rbac' },
                             { title: 'K8s Networking',  slug: 'kubernetes/networking' }],
      'secrets-management': [{ title: 'IaC',             slug: 'iac' }],
    },
  },
  {
    slug: 'ebpf', title: 'eBPF', order: 22,
    readOrder: ['README', 'bpf-fundamentals', 'cilium', 'tetragon', 'bpftrace', 'xdp'],
    sectionPrereqs: [
      { title: 'Linux',       slug: 'linux' },
      { title: 'Kubernetes',  slug: 'kubernetes' },
      { title: 'Networking',  slug: 'networking' },
    ],
    prerequisites: {
      'cilium':   [{ title: 'K8s Networking',  slug: 'kubernetes/networking' }],
      'tetragon': [{ title: 'Cilium',          slug: 'ebpf/cilium' },
                   { title: 'K8s Security',    slug: 'security-engineering/k8s-security' }],
    },
  },
  {
    slug: 'go', title: 'Go', order: 23,
    readOrder: ['README', 'concurrency', 'context', 'sync-primitives', 'runtime-scheduler', 'error-handling', 'http-patterns'],
    sectionPrereqs: [
      { title: 'Linux',      slug: 'linux' },
      { title: 'Networking', slug: 'networking' },
    ],
    prerequisites: {
      'runtime-scheduler': [{ title: 'Go — Concurrency',      slug: 'go/concurrency' },
                             { title: 'Go — Sync Primitives', slug: 'go/sync-primitives' }],
    },
  },
];

// Clean and recreate output dirs
function cleanDirs() {
  for (const dir of [DATA_DIR, CONTENT_DIR]) {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true });
    fs.mkdirSync(dir, { recursive: true });
  }
}

function fixMermaid(content) {
  return content.replace(/```mermaid\n([\s\S]*?)```/g, (_, block) => {
    let fixed = block
      .replace(/<br>/g, '<br/>')
      .replace(/\\n/g, '<br/>')
      // Remove rx:N from classDef (not supported in mermaid v11)
      .replace(/,\s*rx:\d+/g, '')
      // Rewrite bidirectional <--> arrows as two one-way arrows aren't supported in graph TD
      // Replace A <-->|label| B with A -->|label| B
      .replace(/<-->/g, '-->');
    fixed = fixed.replace(/\{([^"{}][^{}]*)\}/g, (m, inner) =>
      /[()[\]\/<>]/.test(inner) ? `{"${inner}"}` : m
    );
    // Only rewrite unquoted square bracket labels containing special chars.
    // Skip shapes like [("cylinder")], [/"slant"/], etc. — they start with non-alpha quote chars.
    fixed = fixed.replace(/\[([^"\][()\/<>][^\]]*)\]/g, (m, inner) =>
      /[()[\]\/]/.test(inner) ? `["${inner}"]` : m
    );
    return '```mermaid\n' + fixed + '```';
  });
}

export function extractTitle(content, filename) {
  const match = content.match(/^#{1,2}\s+(.+)$/m);
  if (match) return match[1].trim();
  return filename
    .replace(/\.md$/, '')
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
}

export function extractDescription(content) {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#') || line.startsWith('|') || line.startsWith('```') || line.startsWith('<') || /^[-*_]{3,}$/.test(line)) continue;
    // Strip inline markdown: bold, italic, backticks, links
    return line
      .replace(/^(>|[-*+]|\d+\.)\s+/, '')
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/\*(.+?)\*/g, '$1')
      .replace(/`(.+?)`/g, '$1')
      .replace(/\[(.+?)\]\(.+?\)/g, '$1')
      .slice(0, 160);
  }
  return '';
}

// Recursively collect all .md files in a directory
export function collectMdFiles(dir, baseDir = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMdFiles(full, baseDir));
    } else if (entry.name.endsWith('.md')) {
      results.push(path.relative(baseDir, full));
    }
  }
  return results;
}

// Convert a relPath to the "key" used in readOrder
// e.g. "README.md" → "README", "workloads.md" → "workloads"
// "github-actions/README.md" → "github-actions", "jenkins/ecs-agents.md" → "jenkins/ecs-agents"
export function relPathToOrderKey(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  const withoutExt = normalized.replace(/\.md$/, '');
  // subdir/README → subdir
  if (withoutExt.endsWith('/README')) {
    return withoutExt.replace(/\/README$/, '');
  }
  return withoutExt;
}

function syncAll() {
  cleanDirs();
  let totalPages = 0;

  for (const section of SECTIONS) {
  const sectionDir = path.join(REPO_ROOT, section.slug);
  if (!fs.existsSync(sectionDir)) {
    console.warn(`  skipping ${section.slug} (not found)`);
    continue;
  }

  const mdFiles = collectMdFiles(sectionDir);

  for (const relPath of mdFiles) {
    const srcFile = path.join(sectionDir, relPath);
    let content = fs.readFileSync(srcFile, 'utf8');
    content = fixMermaid(content);

    const title = extractTitle(content, path.basename(relPath));
    const description = extractDescription(content);

    // Compute pageSlug
    const parts = relPath.replace(/\\/g, '/').split('/');
    let pageSlug;
    if (parts.length === 1) {
      pageSlug = parts[0] === 'README.md'
        ? section.slug
        : `${section.slug}/${parts[0].replace(/\.md$/, '')}`;
    } else {
      if (parts[parts.length - 1] === 'README.md') {
        pageSlug = `${section.slug}/${parts.slice(0, -1).join('/')}`;
      } else {
        pageSlug = `${section.slug}/${parts.map((p, i) => i === parts.length - 1 ? p.replace(/\.md$/, '') : p).join('/')}`;
      }
    }

    // Determine read order index
    const orderKey = relPathToOrderKey(relPath.replace(/\\/g, '/'));
    const pageOrder = section.readOrder.indexOf(orderKey);
    const finalOrder = pageOrder === -1 ? 999 : pageOrder;

    // Copy markdown to data dir
    const destFile = path.join(DATA_DIR, section.slug, relPath);
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.writeFileSync(destFile, content);

    // Write JSON manifest entry
    const jsonKey = pageSlug.replace(/\//g, '--');
    const prerequisites = section.prerequisites?.[orderKey] ?? section.sectionPrereqs ?? [];
    const meta = {
      section: section.slug,
      sectionTitle: section.title,
      sectionOrder: section.order,
      pageSlug,
      title,
      description,
      filePath: path.join(section.slug, relPath).replace(/\\/g, '/'),
      pageOrder: finalOrder,
      prerequisites,
    };
    fs.writeFileSync(path.join(CONTENT_DIR, `${jsonKey}.json`), JSON.stringify(meta, null, 2));

    console.log(`  ✓ [${String(finalOrder).padStart(2)}] ${pageSlug}`);
    totalPages++;
  }
}

  console.log(`\nSynced ${totalPages} pages to src/data/topics/ and src/content/topics/`);
}

// Structure checks: every doc is in readOrder, every readOrder entry has a
// file, and every relative markdown link resolves. Returns a list of problems.
export function checkAll() {
  const problems = [];
  for (const section of SECTIONS) {
    const sectionDir = path.join(REPO_ROOT, section.slug);
    if (!fs.existsSync(sectionDir)) { problems.push(`${section.slug}: section directory missing`); continue; }
    const files = collectMdFiles(sectionDir);
    const keys = new Set(files.map(relPathToOrderKey));
    for (const k of keys) if (!section.readOrder.includes(k)) problems.push(`${section.slug}/${k}: not in readOrder`);
    for (const k of section.readOrder) if (!keys.has(k)) problems.push(`${section.slug}/${k}: in readOrder but no file`);
    for (const rel of files) {
      const file = path.join(sectionDir, rel);
      const body = fs.readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
      for (const m of body.matchAll(/\]\(([^)\s#]+)(#[^)]*)?\)/g)) {
        if (/^(https?:|mailto:)/.test(m[1])) continue;
        if (!fs.existsSync(path.resolve(path.dirname(file), m[1]))) problems.push(`${section.slug}/${rel}: broken link ${m[1]}`);
      }
    }
  }
  return problems;
}

// Only run when executed directly (gen-readme.js imports SECTIONS and helpers).
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
syncAll();

const problems = checkAll();
if (problems.length) {
  console.warn(`\n${problems.length} structure problem(s):\n  ` + problems.join('\n  '));
  if (process.argv.includes('--check')) process.exit(1);
}

// Watch mode: run with `node scripts/sync-content.js --watch` (or `npm run sync:watch`)
if (process.argv.includes('--watch')) {
  console.log('[sync-content] Watching for markdown changes… (Ctrl+C to stop)');
  let debounce;
  fs.watch(REPO_ROOT, { recursive: true }, (_, filename) => {
    if (!filename?.endsWith('.md')) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      console.log(`[sync-content] ${filename} changed, resyncing…`);
      syncAll();
    }, 300);
  });
}
}
