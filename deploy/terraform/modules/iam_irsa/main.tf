# IRSA roles with least privilege, one per Kubernetes ServiceAccount (docs/04 §7 "Identity workload/agent").
# Ported from the v2 archive (modules/iam_irsa), re-scoped to the v3 services. Instantiate once per cluster:
#   control: platform, tool-gateway, orchestrator, console, ai, model-gateway, guard, external-secrets
#   exec:    harness-runner, guard, external-secrets
# Role name = <role_name_prefix><component>; Helm <svcKey>.serviceAccount.roleArn references it.
# Components without statements get a role with no permissions (identity only) so that adding a permission
# later does not require a Helm change.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  partition         = data.aws_partition.current.partition
  account_id        = data.aws_caller_identity.current.account_id
  region            = data.aws_region.current.name
  secret_arn_prefix = "arn:${local.partition}:secretsmanager:${local.region}:${local.account_id}:secret:${var.secret_prefix}"

  # platform: evidence CAS read/write (no delete: WORM), pre-signed PUTs for the exec plane are signed by this role.
  evidence = var.evidence_bucket_arn == null ? [] : [
    {
      Sid      = "EvidenceReadWrite"
      Effect   = "Allow"
      Action   = ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion", "s3:GetObjectRetention", "s3:GetObjectAttributes", "s3:PutObjectTagging", "s3:PutObjectRetention"]
      Resource = ["${var.evidence_bucket_arn}/*"]
    },
    {
      Sid      = "EvidenceList"
      Effect   = "Allow"
      Action   = ["s3:ListBucket", "s3:GetBucketObjectLockConfiguration"]
      Resource = [var.evidence_bucket_arn]
    },
  ]
  evidence_kms = var.evidence_kms_key_arn == null ? [] : [{
    Sid      = "EvidenceKey"
    Effect   = "Allow"
    Action   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    Resource = [var.evidence_kms_key_arn]
  }]

  bedrock = length(var.bedrock_model_arns) == 0 ? [] : [{
    Sid      = "BedrockAllowlistedModels"
    Effect   = "Allow"
    Action   = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    Resource = var.bedrock_model_arns
  }]

  sandbox_images = length(var.sandbox_ecr_repository_arns) == 0 ? [] : [{
    # Resolve signed sandbox image digests for attestation (docs/04 §5.1). Pulls are done by the node role.
    Sid      = "DescribeSandboxImages"
    Effect   = "Allow"
    Action   = ["ecr:DescribeImages"]
    Resource = var.sandbox_ecr_repository_arns
  }]

  external_secrets = concat(
    [{
      Sid      = "ReadServiceSecrets"
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret", "secretsmanager:ListSecretVersionIds"]
      Resource = ["${local.secret_arn_prefix}/*"]
    }],
    var.secrets_kms_key_arn == null ? [] : [{
      Sid      = "DecryptSecrets"
      Effect   = "Allow"
      Action   = ["kms:Decrypt", "kms:DescribeKey"]
      Resource = [var.secrets_kms_key_arn]
    }],
  )

  statements = {
    "platform"         = concat(local.evidence, local.evidence_kms)
    "tool-gateway"     = []
    "orchestrator"     = []
    "console"          = []
    "ai"               = []
    "model-gateway"    = local.bedrock
    "guard"            = []
    "harness-runner"   = local.sandbox_images
    "external-secrets" = local.external_secrets
  }
}

resource "terraform_data" "validate" {
  lifecycle {
    precondition {
      condition     = alltrue([for c in keys(var.service_accounts) : contains(keys(local.statements), c)])
      error_message = "Unknown component in service_accounts; allowed: ${join(", ", keys(local.statements))}."
    }
  }
}

data "aws_iam_policy_document" "assume" {
  for_each = var.service_accounts
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [var.oidc_provider_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${var.oidc_issuer}:sub"
      values   = ["system:serviceaccount:${each.value.namespace}:${each.value.service_account}"]
    }
    condition {
      test     = "StringEquals"
      variable = "${var.oidc_issuer}:aud"
      values   = ["sts.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "this" {
  for_each             = var.service_accounts
  name                 = "${var.role_name_prefix}${each.key}"
  description          = "MSN IRSA ${each.value.namespace}/${each.value.service_account}"
  assume_role_policy   = data.aws_iam_policy_document.assume[each.key].json
  max_session_duration = 3600
  permissions_boundary = var.permissions_boundary_arn
  tags                 = merge(var.tags, { "msn.ai/component" = each.key })
}

resource "aws_iam_role_policy" "this" {
  for_each = { for c, sa in var.service_accounts : c => sa if length(lookup(local.statements, c, [])) > 0 }
  name     = "least-privilege"
  role     = aws_iam_role.this[each.key].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = local.statements[each.key]
  })
}
