variable "cluster_name" {
  description = "EKS cluster name, e.g. msn-prod-control."
  type        = string
}

variable "role" {
  description = "Cluster role: control | exec."
  type        = string
  validation {
    condition     = contains(["control", "exec"], var.role)
    error_message = "role must be control or exec."
  }
}

variable "kubernetes_version" {
  description = "EKS Kubernetes version (>= 1.30: the charts use the preStop sleep action and native gRPC probes)."
  type        = string
  default     = "1.31"
}

variable "vpc_id" {
  description = "VPC id."
  type        = string
}

variable "subnet_ids" {
  description = "Private subnet ids for control-plane ENIs and node groups."
  type        = list(string)
}

variable "endpoint_public_access" {
  description = "Expose the Kubernetes API publicly (never for exec)."
  type        = bool
  default     = false
}

variable "endpoint_public_access_cidrs" {
  description = "CIDRs allowed to a public API endpoint."
  type        = list(string)
  default     = []
}

variable "api_allowed_cidrs" {
  description = "CIDRs (VPN, CI runners, Argo CD) allowed to the private API endpoint on 443."
  type        = list(string)
  default     = []
}

variable "secrets_kms_key_arn" {
  description = "KMS key for envelope encryption of Kubernetes secrets."
  type        = string
}

variable "log_kms_key_arn" {
  description = "KMS key for the control-plane log group."
  type        = string
  default     = null
}

variable "log_retention_days" {
  description = "Retention of EKS control-plane logs."
  type        = number
  default     = 365
}

variable "admin_principal_arns" {
  description = "IAM principals (SSO roles) granted cluster-admin through access entries."
  type        = list(string)
  default     = []
}

variable "node_groups" {
  description = <<-EOT
    Managed node groups. The key becomes the label msn.ai/node-group (Helm global.nodeSelector uses it).
    For the exec cluster add a kata group on KVM-capable (bare-metal) instances:
      labels = { "msn.ai/sandbox-runtime" = "kata" }
      taints = [{ key = "msn.ai/sandbox", value = "true", effect = "NO_SCHEDULE" }]
      pod_pids_limit = 4096
  EOT
  type = map(object({
    instance_types  = list(string)
    capacity_type   = optional(string, "ON_DEMAND")
    ami_type        = optional(string, "AL2023_x86_64_STANDARD")
    min_size        = number
    max_size        = number
    desired_size    = number
    disk_size_gb    = optional(number, 100)
    max_unavailable = optional(number, 1)
    labels          = optional(map(string), {})
    pod_pids_limit  = optional(number) # kubelet podPidsLimit via nodeadm (AL2023 AMIs only); set on the kata group
    taints = optional(list(object({
      key    = string
      value  = optional(string)
      effect = string
    })), [])
  }))
}

variable "addons" {
  description = "EKS managed add-ons (name => version, null = default)."
  type        = map(string)
  default = {
    "vpc-cni"                = null
    "coredns"                = null
    "kube-proxy"             = null
    "aws-ebs-csi-driver"     = null
    "eks-pod-identity-agent" = null
  }
}

variable "tags" {
  description = "Tags."
  type        = map(string)
  default     = {}
}
