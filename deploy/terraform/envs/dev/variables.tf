variable "region" {
  description = "AWS region for both planes."
  type        = string
}

variable "control_account_id" {
  description = "Expected control-plane account id (guards against applying to the wrong account). null = no check."
  type        = string
  default     = null
}

variable "exec_account_id" {
  description = "Expected exec-plane account id. null = no check."
  type        = string
  default     = null
}

variable "control_role_arn" {
  description = "Role to assume in the control-plane account (null = ambient credentials)."
  type        = string
  default     = null
}

variable "exec_role_arn" {
  description = "Role to assume in the exec-plane account (null = ambient credentials)."
  type        = string
  default     = null
}

variable "azs" {
  description = "Availability zones."
  type        = list(string)
}

variable "control_network" {
  description = "Control VPC CIDR + per-AZ private/data/public subnets."
  type = object({
    cidr            = string
    private_subnets = list(string)
    data_subnets    = list(string)
    public_subnets  = list(string)
  })
}

variable "exec_network" {
  description = "Exec VPC CIDR + per-AZ private subnets (data_subnets for exec_rds; public_subnets only for an in-cluster egress proxy)."
  type = object({
    cidr            = string
    private_subnets = list(string)
    data_subnets    = optional(list(string), [])
    public_subnets  = optional(list(string), [])
  })
}

variable "single_nat_gateway" {
  description = "One NAT gateway per VPC (cost saving for dev)."
  type        = bool
  default     = false
}

variable "exec_dns_firewall_allowed_domains" {
  description = "Exec VPC DNS-firewall allowlist (empty = disabled)."
  type        = list(string)
  default     = []
}

variable "kubernetes_version" {
  description = "EKS version."
  type        = string
  default     = "1.31"
}

variable "eks_api_allowed_cidrs" {
  description = "CIDRs allowed to the private EKS API endpoints."
  type        = list(string)
  default     = []
}

variable "admin_principal_arns_control" {
  description = "Cluster admins (control)."
  type        = list(string)
  default     = []
}

variable "admin_principal_arns_exec" {
  description = "Cluster admins (exec)."
  type        = list(string)
  default     = []
}

variable "key_admin_role_arns_control" {
  description = "KMS key administrators (control)."
  type        = list(string)
  default     = []
}

variable "key_admin_role_arns_exec" {
  description = "KMS key administrators (exec)."
  type        = list(string)
  default     = []
}

variable "control_node_groups" {
  description = "Control node groups (modules/eks node_groups shape)."
  type        = any
}

variable "exec_node_groups" {
  description = "Exec node groups incl. the tainted kata group."
  type        = any
}

variable "rds" {
  description = "Aurora settings (modules/stack variable rds)."
  type        = any
  default     = {}
}

variable "exec_rds" {
  description = "Optional exec-plane Postgres (modules/stack variable exec_rds)."
  type        = any
  default     = null
}

variable "redis" {
  description = "ElastiCache settings."
  type        = any
  default     = {}
}

variable "evidence" {
  description = "Evidence store settings."
  type        = any
  default     = {}
}

variable "deletion_protection" {
  description = "Deletion protection for Aurora (forced true in prod)."
  type        = bool
  default     = false
}

variable "bedrock_model_arns" {
  description = "Bedrock model ARNs for model-gateway (empty = none)."
  type        = list(string)
  default     = []
}

variable "sandbox_image_repositories" {
  description = "ECR repositories for signed sandbox images."
  type        = list(string)
  default     = ["msn-sandbox-dev-build"]
}

variable "tags" {
  description = "Extra tags."
  type        = map(string)
  default     = {}
}
