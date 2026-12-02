# deploy/ — cloud deployment (AWS, EKS, Argo CD)

Cloud counterpart of `deploy/local/compose.yaml`. It implements `docs/architecture/04-infrastructure.md`: two planes per
environment (§2), the network rules of §2.1, dev → staging → prod (§2.2), tenancy controls (§3), the Kata execution
plane (§5), the security baseline (§7) and DR settings (§9). Ported and adapted from the v2 archive
(`archive/aeip-v2.bundle`: `infra/terraform`, `infra/helm`, `infra/argocd`, `infra/egress`).

YAML is used only where the ecosystem requires it (Helm charts, Kubernetes / Argo CD manifests). Terraform is HCL.
The Envoy egress-proxy configuration is JSON.

## Layout

```
deploy/
  docker/<svc>.Dockerfile        image build per service (owned by the CI agent / .github/workflows)
  local/compose.yaml             local dev infrastructure
  helm/
    msn-control/                 control-plane chart: platform, toolGateway, orchestrator, console, ai, modelGateway, guard
    msn-exec/                    exec-plane chart: harnessRunner, guard, (egressProxy), kata RuntimeClass, sandbox namespace
      files/envoy.json           Envoy egress proxy config (rendered with tpl)
    */values.yaml                defaults + the image contract (<svcKey>.image.{repository,tag,digest})
    */values-{dev,staging,prod}.yaml
  terraform/
    modules/                     kms, network, eks, rds, elasticache, evidence_store, ecr, iam_irsa, secrets, stack
    envs/{dev,staging,prod}/     root modules (versions.tf, backend.tf, providers.tf, main.tf, variables.tf,
                                 outputs.tf, terraform.tfvars.example, backend.hcl.example)
  argocd/
    projects.yaml                AppProjects msn-dev / msn-staging / msn-prod
    root-<env>.yaml              app-of-apps per environment
    apps/<env>/msn-{control,exec}.yaml
```

### Helm charts

Both charts share `templates/_helpers.tpl` (byte-identical copy in each chart — edit both; no library chart so Argo CD
needs no `helm dependency build`). Every resource kind is a single template that ranges over the chart's service keys
(`templates/_services.tpl`), so there are no per-service copies. Per enabled service:

- `Deployment` (or Argo `Rollout` canary when `<svc>.rollout.enabled`), probes `/healthz` (startup + liveness) and
  `/readyz` (readiness) on the service's health port; guard uses native `grpc:` probes (grpc.health.v1);
- pod + container `securityContext`: runAsNonRoot, uid/gid 65532, readOnlyRootFilesystem, no privilege escalation,
  drop ALL capabilities, seccomp RuntimeDefault; `/tmp` emptyDir (+ `writablePaths`, e.g. the console `.next/cache`);
- `ServiceAccount` (IRSA annotation `eks.amazonaws.com/role-arn` when `serviceAccount.roleArn` is set; API token not
  mounted except for harness-runner), `Service`, `PodDisruptionBudget`, `HorizontalPodAutoscaler` (autoscaling/v2),
  `ServiceMonitor` (only when `monitoring.coreos.com/v1` is served, or `serviceMonitor.force`), optional `Ingress`;
- `ConfigMap <svc>-config` (non-secret env, values pass through `tpl`) + `envFrom` of `secret.existingSecret`;
  optional `ExternalSecret` per service (`externalSecrets.enabled`) reading `msn/<env>/<remoteKey>` from Secrets Manager.
  Secret values are never in values files.
- `NetworkPolicy`: `default-deny-all` (ingress + egress) and `allow-dns` per namespace, then one policy per service.
  The intra-plane call graph is declared once as `network.egressServices`; each callee's ingress rule is derived from
  it. External destinations are named groups (`networkPolicy.groups.*`: CIDRs and/or a namespace selector). A group
  with no CIDRs renders no rule, i.e. stays blocked.

Call graph encoded in `msn-control` (egress → derived ingress):
platform → guard, orchestrator, ai, tool-gateway, model-gateway · tool-gateway → platform (policy), guard ·
orchestrator → ai, platform · console → platform, ai, model-gateway · ai → model-gateway, platform, tool-gateway, guard ·
model-gateway → guard. External: platform/tool-gateway/ai/model-gateway → Postgres; tool-gateway/ai/model-gateway →
Redis; platform/ai/model-gateway → NATS; orchestrator → Temporal; platform/ai/orchestrator → harness endpoint (exec);
model-gateway → egress proxy (providers) + AWS API endpoints (Bedrock); exec plane CIDRs → platform 50071,
tool-gateway 50081, ai 50051, model-gateway 4000.

Exec plane (`msn-exec`, docs/04 §2.1): harness-runner reaches only the kube-apiserver, AWS interface endpoints, the
control-plane API endpoints (platform / tool-gateway / ai / model-gateway CIDRs), guard, the egress proxy and its own
exec-plane database — there is **no** rule (and in Terraform no route) to the control Postgres/Redis/Temporal.
Extra exec resources:

- `RuntimeClass` `kata`, `kata-fc` (microVM) and `gvisor` (handler `runsc`, container isolation), each with
  `scheduling.nodeSelector msn.ai/sandbox-runtime=kata` + toleration of `msn.ai/sandbox=true:NoSchedule`, matching the
  sandbox node group in Terraform (that group also sets kubelet `podPidsLimit`, which cannot go in a PodSpec);
- `Namespace msn-sandboxes` with Pod Security Admission **restricted** (justified in `templates/sandbox.yaml`: kata is
  the primary boundary, `restricted` is defence in depth and the harness driver's pod spec already satisfies it),
  `ResourceQuota` (no Services / PVCs), `LimitRange`;
- sandbox NetworkPolicies, rendered whenever the sandbox is enabled (independent of `networkPolicy.enabled`, because
  the driver refuses to create pods without them): `sandbox-default-deny`, `msn-sandbox-egress` (default deny
  ingress + egress for `app.kubernetes.io/managed-by=msn-harness`; the name the driver checks) and
  `msn-sandbox-egress-proxy` (pods labelled `msn.io/egress=proxy` → DNS + egress-proxy Service only; optional direct
  harness relay / model-gateway rules are off by default);
- RBAC: `Role` in the sandbox namespace (`pods` create/get/list/watch/delete, `pods/exec` create/get,
  `networkpolicies` get) + `ClusterRole` (`runtimeclasses` get; `nodes` get behind `rbac.nodeRead`), both bound to the
  harness-runner ServiceAccount;
- optional RWX workspace (`harnessRunner.workspace.enabled`, `storageClassName`): one PVC in the release namespace
  (mounted on the runner at `MSN_HARNESS_WORKSPACE_ROOT`) and one in the sandbox namespace
  (`MSN_HARNESS_K8S_WORKSPACE_PVC`), bound to the same filesystem through static PVs (e.g. EFS);
- harness-runner port 9464 (metrics + `POST /v1/browser-qa`) is reachable only from the control tool-gateway
  (`networkPolicy.groups.toolGatewayClients`) and the monitoring namespace; gRPC 50061 only from the control plane;
- optional Envoy egress proxy (`egressProxy.enabled`, ported from the archive): RBAC deny of IP literals / metadata /
  cluster-internal names, platform ceiling regex on `:authority`, optional fail-closed ext_authz, DNS only through a
  pinning resolver.

### Terraform

Plain `aws_*` resources (no community modules) so `terraform validate` works offline after provider download.
`modules/stack` composes one environment with two provider aliases (`aws.control`, `aws.exec`, one account each per
docs/04 §2.2 — they may be the same account in dev):

| Module | What |
|---|---|
| `kms` | CMK per plane (rotation), used by EKS secrets, Aurora, ElastiCache, Secrets Manager, logs |
| `network` | VPC; control: private + isolated data + public (ALB/NAT); exec: private only (no IGW/NAT unless `public_subnets` for an in-cluster egress proxy); S3 gateway + KMS / Secrets Manager / ECR / STS / logs interface endpoints; flow logs; optional exec DNS-firewall allowlist |
| `eks` | private API, KMS secrets encryption, all control-plane logs, access entries, IRSA OIDC provider, IMDSv2 hop-limit-1 launch templates, vpc-cni NetworkPolicy enforcement, node groups (exec: `exec` + tainted `kata` on bare-metal; `pod_pids_limit` renders an AL2023 nodeadm `NodeConfig` with kubelet `podPidsLimit` into the launch template) |
| `rds` | Aurora PostgreSQL 16, CMK, PITR 35 days, IAM auth, TLS forced, RDS-managed master secret, deletion protection (forced in prod), optional cross-region AWS Backup copy. pgvector ships with Aurora PG 16 and needs no preload; `CREATE EXTENSION vector` runs in the migrations |
| `elasticache` | Redis 7, TLS required, CMK at rest, AUTH token generated and stored in Secrets Manager (`msn/<env>/redis/auth`, incl. `MSN_REDIS_URL`), Multi-AZ when > 1 node |
| `evidence_store` | S3 + dedicated CMK, versioning, Object Lock (COMPLIANCE default; GOVERNANCE in dev), Block Public Access, TLS-only + TLS ≥ 1.2 + SSE-KMS-only bucket policy, optional principal / VPC-endpoint allowlists |
| `ecr` | `msn-<svc>` repos + sandbox image repos, IMMUTABLE tags, scan on push, KMS, lifecycle, cross-account pull for the exec account |
| `iam_irsa` | one role per ServiceAccount (`msn-<env>-<svc>`, exec: `msn-<env>-exec-<svc>`): platform → evidence S3 (no delete) + evidence CMK; model-gateway → Bedrock invoke (only if `bedrock_model_arns`); harness-runner → `ecr:DescribeImages` on sandbox repos only; external-secrets → `GetSecretValue` on `msn/<env>/*`; others identity only |
| `secrets` | Secrets Manager entries `msn/<env>/<svc>` without values |
| `stack` | wires everything for one env; optional exec-plane Postgres (`exec_rds`) for harness state |

## Release / GitOps flow

1. CI (`.github/workflows/`, owned by the CI work) builds each image from `deploy/docker/<svc>.Dockerfile` and
   pushes `<registry>/msn-<svc>` (registry = the ECR registry of the control account; tags are immutable).
2. The release workflow bumps `<svcKey>.image.tag` and `<svcKey>.image.digest` in `deploy/helm/msn-control/values.yaml`
   (`platform, toolGateway, orchestrator, console, ai, modelGateway, guard`) and `deploy/helm/msn-exec/values.yaml`
   (`harnessRunner, guard`) and commits. The chart renders `repository@sha256:…` whenever a digest is set.
3. Argo CD: dev and staging Applications auto-sync (prune + self-heal); prod Applications have no automated sync —
   the release workflow / SRE runs `argocd app sync msn-prod-<plane> --revision <sha>` inside the AppProject sync
   window after the staging benchmark gate (docs/04 §2.2). Prod user-facing services use Argo Rollouts canaries
   (`rollout.enabled: true` in `values-prod.yaml`).

## Bootstrap order

1. **State backend** (once per org): an S3 bucket (versioned, SSE-KMS) + DynamoDB lock table; copy
   `envs/<env>/backend.hcl.example` → `backend.hcl`.
2. **Terraform** per env: `cd deploy/terraform/envs/<env> && cp terraform.tfvars.example terraform.tfvars` (fill
   placeholders) → `terraform init -backend-config=backend.hcl` → `plan` → `apply`. Outputs (`terraform output stack`)
   give cluster endpoints, CIDRs for `networkPolicy.groups`, IRSA ARNs, RDS/Redis endpoints, bucket and ECR URLs.
3. **Cross-plane endpoints** (not in Terraform, see Gaps): expose harness-runner (exec) to the control VPC and
   platform / tool-gateway / ai / model-gateway (control) to the exec VPC via internal NLB + PrivateLink endpoint
   services; put the endpoint ENI CIDRs and DNS names into the values files.
4. **Database**: run `tools/migrate.py` against Aurora with the master secret (creates `vector`, schemas, RLS and the
   `aeip_app` role); create the service login roles and fill `MSN_DATABASE_URL` in the service secrets.
5. **Secrets**: `aws secretsmanager put-secret-value --secret-id msn/<env>/<svc> --secret-string file://…json` for
   every entry in the table below (copy `MSN_REDIS_URL` from `msn/<env>/redis/auth`).
6. **Cluster add-ons** on both clusters (outside these charts): Argo CD (management cluster; register clusters as
   `msn-<env>-control` / `msn-<env>-exec`), External Secrets Operator + `ClusterSecretStore aws-secrets-manager`
   (IRSA role `…-external-secrets`), Prometheus Operator (kube-prometheus-stack), Argo Rollouts (control), AWS Load
   Balancer Controller (control), metrics-server; exec only: **kata-deploy** on the kata node group (provides the
   `kata` containerd handler); NATS JetStream and Temporal (or Temporal Cloud) for the control plane.
7. **Apps**: `kubectl -n argocd apply -f deploy/argocd/projects.yaml -f deploy/argocd/root-<env>.yaml`.

## Secrets (`msn/<env>/<svc>`, JSON keys = env var names)

| Secret | Keys |
|---|---|
| `platform` | `MSN_DATABASE_URL`, `MSN_SERVICE_TOKEN`, `MSN_GRPC_TOKEN` (≥ 16 chars in staging/prod), `MSN_ADMIN_KEK`, `MSN_ADMIN_KEK_ID`, `MSN_MODEL_GATEWAY_TOKEN`, `MSN_S3_ACCESS_KEY`, `MSN_S3_SECRET_KEY` |
| `tool-gateway` | `MSN_DATABASE_URL`, `MSN_REDIS_URL`, `MSN_GRPC_TOKEN`, `MSN_TOOL_GATEWAY_GRPC_TOKEN`, `MSN_ADMIN_KEK`, `MSN_GITHUB_APP_ID`, `MSN_GITHUB_APP_PRIVATE_KEY`, `MSN_GITHUB_INSTALLATION_ID`, optional `MSN_JIRA_*`, `MSN_WEB_SEARCH_BRAVE_API_KEY` |
| `orchestrator` | `MSN_GRPC_TOKEN` |
| `console` (optional) | `MSN_MODEL_GATEWAY_TOKEN` |
| `ai` | `MSN_DATABASE_URL`, `MSN_REDIS_URL`, `MSN_MODEL_GATEWAY_TOKEN`, `MSN_GRPC_TOKEN`, `MSN_SERVICE_TOKEN` |
| `model-gateway` | `MSN_DATABASE_URL`, `MSN_REDIS_URL`, `MSN_MODEL_GATEWAY_SERVICE_TOKENS`, `MSN_MODEL_GATEWAY_TOKEN_KEYS`, `MSN_MODEL_GATEWAY_KEK`, provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) |
| `harness-runner` (exec account) | `MSN_DATABASE_URL` (exec-plane DB), `MSN_GRPC_TOKEN`, `MSN_TOOL_GATEWAY_GRPC_TOKEN`, `MSN_HARNESS_ATTESTATION_KEY`, `MSN_HARNESS_MODEL_GATEWAY_TOKEN`, `MSN_HARNESS_POLICY_BUNDLE_HASH`, `MSN_HARNESS_BROWSER_QA_TOKEN` |

## Sandbox driver env (harness-runner)

Names follow `services/execution-plane/harness-runner/internal/config/config.go` (the Kubernetes driver landed while
this was written; the earlier assumed `MSN_SANDBOX_K8S_*` names are not used):

| Env | Chart source |
|---|---|
| `MSN_HARNESS_SANDBOX_DRIVER=kubernetes` (aliases: `MSN_SANDBOX_DRIVER`, value `k8s`) | `harnessRunner.config` |
| `MSN_HARNESS_K8S_NAMESPACE` | `sandbox.namespace` (`msn-sandboxes`) |
| `MSN_HARNESS_K8S_RUNTIME_CLASS` | `sandbox.runtimeClassName` (`kata`; also rendered: `kata-fc`, `gvisor`) |
| `MSN_HARNESS_K8S_EGRESS_POLICY` | `sandbox.egressPolicyName` (`msn-sandbox-egress`) |
| `MSN_HARNESS_K8S_WORKSPACE_PVC` / `MSN_HARNESS_WORKSPACE_ROOT` | `harnessRunner.workspace.claimName` / `.mountPath` when `workspace.enabled` (else empty ⇒ emptyDir `/workspace`) |
| `MSN_HARNESS_K8S_SERVICE_ACCOUNT`, `MSN_HARNESS_K8S_IMAGE_PULL_SECRETS`, `MSN_HARNESS_K8S_POD_START_TIMEOUT` | `harnessRunner.config` (empty / empty / `3m`) |
| `MSN_HARNESS_IMAGE_DEV_BUILD`, `MSN_HARNESS_IMAGE_BROWSER_QA` | digest-pinned sandbox images (`<registry>/msn-sandbox-{dev-build,browser-qa}@sha256:…`, ECR repos from Terraform `sandbox_image_repositories`) |
| `MSN_HARNESS_BROWSER_QA_TOKEN` | `msn-harness-runner` Secret |

Node level: kubelet `podPidsLimit` must be set on the sandbox node group (Terraform `pod_pids_limit`, default example
4096) — it cannot be expressed in a PodSpec or in this chart. The control tool-gateway reaches browser QA via
`MSN_HARNESS_SANDBOX_URL` (set per env to the harness 9464 endpoint).

## Placeholders to fill

| Placeholder | Where |
|---|---|
| `<repo-url>` | `argocd/*.yaml` |
| `<registry>` | `helm/*/values.yaml` `image.repository` (ECR `<account>.dkr.ecr.<region>.amazonaws.com`; usually written by the release workflow), `MSN_HARNESS_IMAGE_DEV_BUILD` |
| `<sso-group-engineers>`, `<sso-group-sre>` | `argocd/projects.yaml` |
| `<control-account-id>`, `<exec-account-id>` | `helm/*/values-<env>.yaml` IRSA role ARNs, evidence bucket name; `terraform.tfvars` |
| `<aws-region>`, `<evidence-bucket-name>` | `helm/msn-control/values*.yaml` platform S3 config |
| `<oidc-issuer-url>`, `<oidc-audience>`, `<oidc-jwks-uri>` | platform / console config |
| `<console-host>`, `<acm-certificate-arn>`, `<waf-acl-arn>` | console ingress |
| `<harness-runner-endpoint>` | platform / orchestrator / ai `MSN_HARNESS_ADDR` (PrivateLink DNS name) |
| `<control-*-endpoint>`, `<model-gateway-endpoint>` | `helm/msn-exec/values-<env>.yaml` harness-runner addresses |
| `<egress-proxy-host>`, `<dns-pinning-resolver-ip>`, `<ext-authz-host>` | model-gateway `HTTPS_PROXY`; msn-exec `egressProxy` |
| `<…-cidr…>` | `networkPolicy.groups` / `ingressController.cidrs` in every `values-<env>.yaml` (from `terraform output stack`); `<s3-prefix-list-cidrs-for-region>` = CIDRs of the S3 prefix list |
| `<digest>` | sandbox image digests (`MSN_HARNESS_IMAGE_DEV_BUILD`, `MSN_HARNESS_IMAGE_BROWSER_QA`) |
| `<tfstate-bucket>`, `<tfstate-lock-table>`, `<tfstate-kms-key-arn-or-alias>` | `terraform/envs/<env>/backend.hcl` |
| `<terraform-deploy-role>`, `<sso-admin-role>`, `<vpn-or-ci-cidr>`, `<private-endpoint-zone>`, `<cost-center>` | `terraform/envs/<env>/terraform.tfvars` |

## Gaps / known limitations

- **Cross-plane connectivity** (PrivateLink endpoint services + internal NLBs + private hosted zones) is not created;
  the archive had `privatelink_service` / `privatelink_consumer` modules that can be ported. Until then the endpoint
  CIDR groups stay empty (blocked).
- **platform S3 credentials**: the platform S3 client takes `MSN_S3_ACCESS_KEY` / `MSN_S3_SECRET_KEY` (defaults
  `msn`/…), so it cannot use the IRSA role yet; the IRSA role exists for when the client uses the default AWS
  credential chain. Until then an IAM user key must go into the `platform` secret (code change needed, not made here).
- **harness-runner database**: harness-runner needs `MSN_DATABASE_URL`; docs/04 §2.1 forbids the exec plane from
  reaching the control DB, so `exec_rds` (optional) provides an exec-plane-local Postgres. Whether harness state should
  instead move behind a platform API is a design decision.
- NATS JetStream and Temporal are assumed to run in-cluster (namespaces `nats` / `temporal`) or as external
  endpoints; they are not provisioned here. No in-cluster OTel collector, Langfuse, Kyverno/cosign admission policies
  (the archive's `kyverno-policies.yaml` can be ported) or KEDA queue scaling.
- The Envoy egress proxy needs an internet path from its nodes; the exec VPC has none by default (set
  `exec_network.public_subnets` to add NAT, or run the proxy in a separate brokers VPC and point
  `networkPolicy.groups.egressProxy` at it). Model-gateway's `HTTPS_PROXY` assumes the same proxy is reachable from
  the control plane.
- Sandbox hooks / model relay: proxy-profile sandboxes reach only DNS + the egress proxy. The harness README routes
  hooks "through the egress proxy", but the ported Envoy deny list rejects cluster-internal names (`*.svc`); either
  allow the hook host in the proxy or set `sandbox.allowHarnessRelay: true` (direct rule to port 8461).
- The RWX workspace needs two static PVs on one filesystem (namespaced PVCs); not provisioned by Terraform (no EFS).
- `_helpers.tpl` and the generic templates are duplicated between the two charts by design.

## Validation status

See the commit/PR description for what ran. Tooling available at authoring time: no `helm`, `terraform` or
`kubeconform` on PATH; values/Chart/Argo CD YAML parsed with PyYAML; Helm templates and Terraform checked with the
container images listed there when Docker was available.
