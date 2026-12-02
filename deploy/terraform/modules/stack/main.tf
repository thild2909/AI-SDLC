# One MSN environment = control plane (account/VPC/EKS + data stores) + execution plane (account/VPC/EKS with a
# kata node group). docs/04 §2 topology, §2.1 network rules, §2.2 one account per env/plane (AWS Organizations).
# aws.control and aws.exec may point at the same account (dev) — the planes stay in separate VPCs either way, and
# the exec VPC has no route to the control data subnets. Cross-plane API traffic (harness-runner <-> platform /
# tool-gateway / ai / model-gateway) must be exposed through PrivateLink endpoint services (NOT created here; see
# deploy/README.md "Gaps").

data "aws_caller_identity" "control" {
  provider = aws.control
}

data "aws_caller_identity" "exec" {
  provider = aws.exec
}

data "aws_partition" "control" {
  provider = aws.control
}

locals {
  name           = "msn-${var.env}"
  control_name   = "${local.name}-control"
  exec_name      = "${local.name}-exec"
  secret_prefix  = "msn/${var.env}"
  control_acct   = data.aws_caller_identity.control.account_id
  exec_acct      = data.aws_caller_identity.exec.account_id
  evidence_name  = "${local.name}-evidence-${local.control_acct}"
  tags           = merge(var.tags, { "msn.ai/env" = var.env, "app.kubernetes.io/part-of" = "msn-aisdlc" })
  control_ns     = "msn"
  exec_ns        = "msn-exec"
  service_images = ["platform", "tool-gateway", "orchestrator", "console", "ai", "model-gateway", "harness-runner", "guard"]
}

# ---------------------------------------------------------------- KMS (one CMK per plane)
module "kms_control" {
  source    = "../kms"
  providers = { aws = aws.control }

  alias               = local.control_name
  description         = "MSN ${var.env} control plane (EKS secrets, Aurora, ElastiCache, Secrets Manager, logs)"
  key_admin_role_arns = var.key_admin_role_arns_control
  tags                = local.tags
}

module "kms_exec" {
  source    = "../kms"
  providers = { aws = aws.exec }

  alias               = local.exec_name
  description         = "MSN ${var.env} exec plane (EKS secrets, Secrets Manager, logs)"
  key_admin_role_arns = var.key_admin_role_arns_exec
  tags                = local.tags
}

# ---------------------------------------------------------------- networks
module "network_control" {
  source    = "../network"
  providers = { aws = aws.control }

  name                 = local.control_name
  plane                = "control"
  cidr_block           = var.control_network.cidr
  azs                  = var.azs
  private_subnet_cidrs = var.control_network.private_subnets
  data_subnet_cidrs    = var.control_network.data_subnets
  public_subnet_cidrs  = var.control_network.public_subnets
  enable_nat_gateway   = true
  single_nat_gateway   = var.single_nat_gateway
  flow_log_kms_key_arn = module.kms_control.key_arn
  cluster_names        = [local.control_name]
  tags                 = local.tags
}

module "network_exec" {
  source    = "../network"
  providers = { aws = aws.exec }

  name                         = local.exec_name
  plane                        = "exec"
  cidr_block                   = var.exec_network.cidr
  azs                          = var.azs
  private_subnet_cidrs         = var.exec_network.private_subnets
  data_subnet_cidrs            = var.exec_network.data_subnets
  public_subnet_cidrs          = var.exec_network.public_subnets
  enable_nat_gateway           = length(var.exec_network.public_subnets) > 0
  single_nat_gateway           = var.single_nat_gateway
  allow_exec_internet          = length(var.exec_network.public_subnets) > 0
  dns_firewall_allowed_domains = var.exec_dns_firewall_allowed_domains
  flow_log_kms_key_arn         = module.kms_exec.key_arn
  cluster_names                = [local.exec_name]
  tags                         = local.tags
}

# ---------------------------------------------------------------- EKS
module "eks_control" {
  source    = "../eks"
  providers = { aws = aws.control }

  cluster_name         = local.control_name
  role                 = "control"
  kubernetes_version   = var.kubernetes_version
  vpc_id               = module.network_control.vpc_id
  subnet_ids           = module.network_control.private_subnet_ids
  api_allowed_cidrs    = var.eks_api_allowed_cidrs
  secrets_kms_key_arn  = module.kms_control.key_arn
  log_kms_key_arn      = module.kms_control.key_arn
  admin_principal_arns = var.admin_principal_arns_control
  node_groups          = var.control_node_groups
  tags                 = local.tags
}

module "eks_exec" {
  source    = "../eks"
  providers = { aws = aws.exec }

  cluster_name         = local.exec_name
  role                 = "exec"
  kubernetes_version   = var.kubernetes_version
  vpc_id               = module.network_exec.vpc_id
  subnet_ids           = module.network_exec.private_subnet_ids
  api_allowed_cidrs    = var.eks_api_allowed_cidrs
  secrets_kms_key_arn  = module.kms_exec.key_arn
  log_kms_key_arn      = module.kms_exec.key_arn
  admin_principal_arns = var.admin_principal_arns_exec
  node_groups          = var.exec_node_groups
  tags                 = local.tags
}

# ---------------------------------------------------------------- data stores (control plane only)
module "rds" {
  source    = "../rds"
  providers = { aws = aws.control }

  name                       = local.name
  vpc_id                     = module.network_control.vpc_id
  subnet_ids                 = module.network_control.data_subnet_ids
  allowed_security_group_ids = [module.eks_control.cluster_security_group_id]
  allowed_cidrs              = var.rds.allowed_cidrs
  kms_key_arn                = module.kms_control.key_arn
  engine_version             = var.rds.engine_version
  instance_class             = var.rds.instance_class
  instance_count             = var.rds.instance_count
  backup_retention_days      = 35
  deletion_protection        = var.deletion_protection
  skip_final_snapshot        = !var.deletion_protection
  dr_backup                  = var.rds.dr_backup
  tags                       = local.tags
}

module "elasticache" {
  source    = "../elasticache"
  providers = { aws = aws.control }

  name                       = local.name
  vpc_id                     = module.network_control.vpc_id
  subnet_ids                 = module.network_control.data_subnet_ids
  allowed_security_group_ids = [module.eks_control.cluster_security_group_id]
  kms_key_arn                = module.kms_control.key_arn
  log_kms_key_arn            = module.kms_control.key_arn
  secret_prefix              = local.secret_prefix
  node_type                  = var.redis.node_type
  num_cache_clusters         = var.redis.num_cache_clusters
  tags                       = local.tags
}

module "evidence_store" {
  source    = "../evidence_store"
  providers = { aws = aws.control }

  bucket_name                = local.evidence_name
  object_lock_mode           = var.evidence.object_lock_mode
  object_lock_retention_days = var.evidence.retention_days
  allowed_principal_arns = length(var.evidence.break_glass_role_arns) == 0 ? [] : concat(
    ["arn:${data.aws_partition.control.partition}:iam::${local.control_acct}:role/${local.name}-platform"],
    var.evidence.break_glass_role_arns,
  )
  tags = local.tags
}

# Optional exec-plane-local Postgres for harness-runner state (it must not reach the control DB, docs/04 §2.1).
module "rds_exec" {
  source    = "../rds"
  count     = var.exec_rds == null ? 0 : 1
  providers = { aws = aws.exec }

  name                       = "${local.name}-exec"
  vpc_id                     = module.network_exec.vpc_id
  subnet_ids                 = module.network_exec.data_subnet_ids
  allowed_security_group_ids = [module.eks_exec.cluster_security_group_id]
  kms_key_arn                = module.kms_exec.key_arn
  instance_class             = var.exec_rds.instance_class
  instance_count             = var.exec_rds.instance_count
  backup_retention_days      = 35
  deletion_protection        = var.deletion_protection
  skip_final_snapshot        = !var.deletion_protection
  tags                       = local.tags
}

# ---------------------------------------------------------------- ECR (control account; exec account may pull)
module "ecr" {
  source    = "../ecr"
  providers = { aws = aws.control }

  repositories     = concat([for s in local.service_images : "msn-${s}"], var.sandbox_image_repositories)
  kms_key_arn      = module.kms_control.key_arn
  pull_account_ids = local.exec_acct == local.control_acct ? [] : [local.exec_acct]
  tags             = local.tags
}

# ---------------------------------------------------------------- Secrets Manager entries (no values)
module "secrets_control" {
  source    = "../secrets"
  providers = { aws = aws.control }

  prefix      = local.secret_prefix
  kms_key_arn = module.kms_control.key_arn
  secrets = {
    "platform"      = "platform env secrets"
    "tool-gateway"  = "tool-gateway env secrets"
    "orchestrator"  = "orchestrator env secrets"
    "console"       = "console env secrets"
    "ai"            = "ai env secrets"
    "model-gateway" = "model-gateway env secrets incl. provider API keys"
  }
  tags = local.tags
}

module "secrets_exec" {
  source    = "../secrets"
  providers = { aws = aws.exec }

  prefix      = local.secret_prefix
  kms_key_arn = module.kms_exec.key_arn
  secrets = {
    "harness-runner" = "harness-runner env secrets"
  }
  tags = local.tags
}

# ---------------------------------------------------------------- IRSA
module "irsa_control" {
  source    = "../iam_irsa"
  providers = { aws = aws.control }

  role_name_prefix     = "${local.name}-"
  oidc_provider_arn    = module.eks_control.oidc_provider_arn
  oidc_issuer          = module.eks_control.oidc_issuer
  secret_prefix        = local.secret_prefix
  secrets_kms_key_arn  = module.kms_control.key_arn
  evidence_bucket_arn  = module.evidence_store.bucket_arn
  evidence_kms_key_arn = module.evidence_store.kms_key_arn
  bedrock_model_arns   = var.bedrock_model_arns
  service_accounts = {
    "platform"         = { namespace = local.control_ns, service_account = "platform" }
    "tool-gateway"     = { namespace = local.control_ns, service_account = "tool-gateway" }
    "orchestrator"     = { namespace = local.control_ns, service_account = "orchestrator" }
    "console"          = { namespace = local.control_ns, service_account = "console" }
    "ai"               = { namespace = local.control_ns, service_account = "ai" }
    "model-gateway"    = { namespace = local.control_ns, service_account = "model-gateway" }
    "guard"            = { namespace = local.control_ns, service_account = "guard" }
    "external-secrets" = { namespace = "external-secrets", service_account = "external-secrets" }
  }
  tags = local.tags
}

module "irsa_exec" {
  source    = "../iam_irsa"
  providers = { aws = aws.exec }

  role_name_prefix            = "${local.name}-exec-"
  oidc_provider_arn           = module.eks_exec.oidc_provider_arn
  oidc_issuer                 = module.eks_exec.oidc_issuer
  secret_prefix               = local.secret_prefix
  secrets_kms_key_arn         = module.kms_exec.key_arn
  sandbox_ecr_repository_arns = [for r in var.sandbox_image_repositories : module.ecr.repository_arns[r]]
  service_accounts = {
    "harness-runner"   = { namespace = local.exec_ns, service_account = "harness-runner" }
    "guard"            = { namespace = local.exec_ns, service_account = "guard" }
    "external-secrets" = { namespace = "external-secrets", service_account = "external-secrets" }
  }
  tags = local.tags
}
