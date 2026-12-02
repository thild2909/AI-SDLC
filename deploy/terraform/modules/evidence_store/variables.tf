variable "bucket_name" {
  description = "Globally unique bucket name, e.g. msn-prod-evidence-<account-id>."
  type        = string
}

variable "object_lock_mode" {
  description = "Default Object Lock mode: COMPLIANCE (evidence/audit, default) or GOVERNANCE (dev)."
  type        = string
  default     = "COMPLIANCE"
  validation {
    condition     = contains(["COMPLIANCE", "GOVERNANCE"], var.object_lock_mode)
    error_message = "object_lock_mode must be COMPLIANCE or GOVERNANCE."
  }
}

variable "object_lock_retention_days" {
  description = "Default retention in days for every new object version."
  type        = number
  default     = 365
}

variable "transition_to_glacier_ir_days" {
  description = "Days before tenant evidence moves to Glacier Instant Retrieval."
  type        = number
  default     = 90
}

variable "allowed_principal_arns" {
  description = "If non-empty, only these principal ARN patterns may Get/Put/Delete objects (platform IRSA role, break-glass)."
  type        = list(string)
  default     = []
}

variable "allowed_vpce_ids" {
  description = "If non-empty, object reads/writes must arrive through these VPC endpoints (pre-signed exec uploads included)."
  type        = list(string)
  default     = []
}

variable "tags" {
  description = "Tags."
  type        = map(string)
  default     = {}
}
