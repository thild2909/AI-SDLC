variable "name" {
  description = "Cluster identifier, e.g. msn-prod."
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
  description = "Security groups allowed on 5432 (EKS cluster SG of the SAME plane only)."
  type        = list(string)
  default     = []
}

variable "allowed_cidrs" {
  description = "CIDRs allowed on 5432 (e.g. migration runner / bastion)."
  type        = list(string)
  default     = []
}

variable "kms_key_arn" {
  description = "CMK for storage, Performance Insights and the master secret."
  type        = string
}

variable "engine_version" {
  description = "Aurora PostgreSQL 16 version."
  type        = string
  default     = "16.4"
  validation {
    condition     = startswith(var.engine_version, "16.")
    error_message = "PostgreSQL 16 is required (pgvector + RLS schema in db/postgres/migrations)."
  }
}

variable "database_name" {
  description = "Initial database."
  type        = string
  default     = "msn"
}

variable "master_username" {
  description = "Master user (password managed by RDS in Secrets Manager)."
  type        = string
  default     = "msn_admin"
}

variable "instance_class" {
  description = "Instance class (db.serverless for Serverless v2)."
  type        = string
  default     = "db.r7g.large"
}

variable "instance_count" {
  description = "Writer + readers (>= 2 for Multi-AZ failover)."
  type        = number
  default     = 2
}

variable "serverless_v2_scaling" {
  description = "Serverless v2 ACU range when instance_class = db.serverless."
  type = object({
    min_capacity = number
    max_capacity = number
  })
  default = null
}

variable "backup_retention_days" {
  description = "PITR window in days (docs/04 §9: 35)."
  type        = number
  default     = 35
  validation {
    condition     = var.backup_retention_days >= 1 && var.backup_retention_days <= 35
    error_message = "backup_retention_days must be 1..35."
  }
}

variable "preferred_backup_window" {
  description = "Daily backup window (UTC)."
  type        = string
  default     = "17:00-18:00"
}

variable "preferred_maintenance_window" {
  description = "Weekly maintenance window (UTC)."
  type        = string
  default     = "sun:19:00-sun:20:00"
}

variable "deletion_protection" {
  description = "Deletion protection (forced true in prod)."
  type        = bool
  default     = true
}

variable "skip_final_snapshot" {
  description = "Skip the final snapshot on destroy (dev only)."
  type        = bool
  default     = false
}

variable "extra_cluster_parameters" {
  description = "Additional cluster parameters."
  type        = map(string)
  default     = {}
}

variable "dr_backup" {
  description = "Cross-region backup copy: destination vault ARN (DR region) + retention days. null = disabled."
  type = object({
    destination_vault_arn = string
    retention_days        = number
  })
  default = null
}

variable "tags" {
  description = "Tags."
  type        = map(string)
  default     = {}
}
