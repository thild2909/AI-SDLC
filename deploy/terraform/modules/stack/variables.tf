variable "env" {
  description = "Environment: dev | staging | prod."
  type        = string
  validation {
    condition     = contains(["dev", "staging", "prod"], var.env)
    error_message = "env must be dev, staging or prod."
  }
}

variable "azs" {
  description = "Availability zones (same names in both accounts' region)."
  type        = list(string)
}

variable "control_network" {
  description = "Control VPC CIDR and per-AZ subnets."
  type = object({
    cidr            = string
    private_subnets = list(string)
    data_subnets    = list(string)
    public_subnets  = list(string)
  })
}

variable "exec_network" {
  description = "Exec VPC CIDR and per-AZ subnets. public_subnets non-empty adds NAT (only for an in-cluster egress proxy)."
  type = object({
    cidr            = string
    private_subnets = list(string)
    data_subnets    = optional(list(string), [])
    public_subnets  = optional(list(string), [])
  })
}

variable "single_nat_gateway" {
  description = "One NAT gateway per VPC instead of one per AZ (dev)."
  type        = bool
  default     = false
}

variable "exec_dns_firewall_allowed_domains" {
  description = "DNS-firewall allowlist for the exec VPC (empty disables the firewall)."
  type        = list(string)
  default     = []
}

variable "kubernetes_version" {
  description = "EKS version for both clusters."
  type        = string
  default     = "1.31"
}

variable "eks_api_allowed_cidrs" {
  description = "CIDRs (VPN, CI, Argo CD) allowed to the private EKS API endpoints."
  type        = list(string)
  default     = []
}

variable "admin_principal_arns_control" {
  description = "IAM principals with cluster-admin on the control cluster."
  type        = list(string)
  default     = []
}

variable "admin_principal_arns_exec" {
  description = "IAM principals with cluster-admin on the exec cluster."
  type        = list(string)
  default     = []
}

variable "key_admin_role_arns_control" {
  description = "KMS key administrators (control account)."
  type        = list(string)
  default     = []
}

variable "key_admin_role_arns_exec" {
  description = "KMS key administrators (exec account)."
  type        = list(string)
  default     = []
}

variable "control_node_groups" {
  description = "Control cluster node groups (see modules/eks variable node_groups). Key `control` matches Helm global.nodeSelector."
  type        = any
}

variable "exec_node_groups" {
  description = "Exec cluster node groups: `exec` (harness-runner, guard) + `kata` (KVM-capable, labelled/tainted)."
  type        = any
}

variable "rds" {
  description = "Aurora PostgreSQL 16 settings."
  type = object({
    engine_version = optional(string, "16.4")
    instance_class = optional(string, "db.r7g.large")
    instance_count = optional(number, 2)
    allowed_cidrs  = optional(list(string), [])
    dr_backup = optional(object({
      destination_vault_arn = string
      retention_days        = number
    }))
  })
  default = {}
}

variable "exec_rds" {
  description = "Optional exec-plane Postgres for harness-runner state (null = not created; requires exec_network.data_subnets)."
  type = object({
    instance_class = optional(string, "db.t4g.medium")
    instance_count = optional(number, 1)
  })
  default = null
}

variable "redis" {
  description = "ElastiCache settings."
  type = object({
    node_type          = optional(string, "cache.r7g.large")
    num_cache_clusters = optional(number, 2)
  })
  default = {}
}

variable "evidence" {
  description = "Evidence store settings."
  type = object({
    object_lock_mode      = optional(string, "COMPLIANCE")
    retention_days        = optional(number, 365)
    break_glass_role_arns = optional(list(string), [])
  })
  default = {}
}

variable "deletion_protection" {
  description = "Deletion protection for databases (true in staging/prod)."
  type        = bool
  default     = true
}

variable "bedrock_model_arns" {
  description = "Bedrock model ARNs model-gateway may invoke (empty = none)."
  type        = list(string)
  default     = []
}

variable "sandbox_image_repositories" {
  description = "Additional ECR repositories for signed sandbox images (harness-runner may describe them)."
  type        = list(string)
  default     = ["msn-sandbox-dev-build"]
}

variable "tags" {
  description = "Extra tags."
  type        = map(string)
  default     = {}
}
