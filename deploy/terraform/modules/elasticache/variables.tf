variable "name" {
  description = "Replication group id, e.g. msn-prod."
  type        = string
}

variable "vpc_id" {
  description = "VPC id."
  type        = string
}

variable "subnet_ids" {
  description = "Isolated data subnet ids."
  type        = list(string)
}

variable "allowed_security_group_ids" {
  description = "Security groups allowed on 6379 (EKS cluster SG of the control plane)."
  type        = list(string)
  default     = []
}

variable "kms_key_arn" {
  description = "CMK for at-rest encryption and the auth secret."
  type        = string
}

variable "log_kms_key_arn" {
  description = "CMK for the slow-log group."
  type        = string
  default     = null
}

variable "secret_prefix" {
  description = "Secrets Manager prefix, e.g. msn/prod."
  type        = string
}

variable "engine_version" {
  description = "Redis engine version."
  type        = string
  default     = "7.1"
}

variable "node_type" {
  description = "Node type."
  type        = string
  default     = "cache.r7g.large"
}

variable "num_cache_clusters" {
  description = "Primary + replicas (>= 2 enables Multi-AZ failover)."
  type        = number
  default     = 2
}

variable "snapshot_retention_days" {
  description = "Daily snapshot retention."
  type        = number
  default     = 7
}

variable "tags" {
  description = "Tags."
  type        = map(string)
  default     = {}
}
