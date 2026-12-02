variable "role_name_prefix" {
  description = "Role name prefix, e.g. msn-prod- (control) or msn-prod-exec- (exec)."
  type        = string
}

variable "oidc_provider_arn" {
  description = "EKS IRSA OIDC provider ARN."
  type        = string
}

variable "oidc_issuer" {
  description = "OIDC issuer without https:// (modules/eks output oidc_issuer)."
  type        = string
}

variable "service_accounts" {
  description = "component => { namespace, service_account }. Components: platform, tool-gateway, orchestrator, console, ai, model-gateway, guard, harness-runner, external-secrets."
  type = map(object({
    namespace       = string
    service_account = string
  }))
}

variable "secret_prefix" {
  description = "Secrets Manager prefix readable by external-secrets, e.g. msn/prod."
  type        = string
}

variable "secrets_kms_key_arn" {
  description = "CMK of the Secrets Manager entries (external-secrets decrypt)."
  type        = string
  default     = null
}

variable "evidence_bucket_arn" {
  description = "Evidence bucket ARN (platform)."
  type        = string
  default     = null
}

variable "evidence_kms_key_arn" {
  description = "Evidence CMK ARN (platform)."
  type        = string
  default     = null
}

variable "bedrock_model_arns" {
  description = "Bedrock foundation-model / inference-profile ARNs model-gateway may invoke (empty = no Bedrock)."
  type        = list(string)
  default     = []
}

variable "sandbox_ecr_repository_arns" {
  description = "Sandbox image repositories harness-runner may describe (empty = no permissions)."
  type        = list(string)
  default     = []
}

variable "permissions_boundary_arn" {
  description = "Optional permissions boundary for every role."
  type        = string
  default     = null
}

variable "tags" {
  description = "Tags."
  type        = map(string)
  default     = {}
}
