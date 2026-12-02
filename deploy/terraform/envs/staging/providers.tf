# Two provider aliases: control-plane account and execution-plane account (docs/04 §2.2: one account per plane per
# environment). Leave *_role_arn null to use the ambient credentials (e.g. both planes in one dev account).

provider "aws" {
  alias  = "control"
  region = var.region

  dynamic "assume_role" {
    for_each = var.control_role_arn == null ? [] : [var.control_role_arn]
    content {
      role_arn     = assume_role.value
      session_name = "msn-tf-staging-control"
    }
  }

  allowed_account_ids = var.control_account_id == null ? null : [var.control_account_id]

  default_tags {
    tags = { "msn.ai/env" = "staging", "msn.ai/plane" = "control", "managed-by" = "terraform" }
  }
}

provider "aws" {
  alias  = "exec"
  region = var.region

  dynamic "assume_role" {
    for_each = var.exec_role_arn == null ? [] : [var.exec_role_arn]
    content {
      role_arn     = assume_role.value
      session_name = "msn-tf-staging-exec"
    }
  }

  allowed_account_ids = var.exec_account_id == null ? null : [var.exec_account_id]

  default_tags {
    tags = { "msn.ai/env" = "staging", "msn.ai/plane" = "exec", "managed-by" = "terraform" }
  }
}
