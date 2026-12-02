variable "name" {
  description = "Name prefix, e.g. msn-prod-control."
  type        = string
}

variable "plane" {
  description = "Plane hosted by this VPC: control | exec."
  type        = string
  validation {
    condition     = contains(["control", "exec"], var.plane)
    error_message = "plane must be control or exec."
  }
}

variable "cidr_block" {
  description = "VPC CIDR (must not overlap the other plane: PrivateLink does not need it, but ops tooling does)."
  type        = string
}

variable "azs" {
  description = "Availability zones (>= 2; 3 for prod)."
  type        = list(string)
  validation {
    condition     = length(var.azs) >= 2
    error_message = "At least two AZs are required."
  }
}

variable "private_subnet_cidrs" {
  description = "One private subnet per AZ (EKS nodes, pods, interface endpoints)."
  type        = list(string)
}

variable "data_subnet_cidrs" {
  description = "Isolated subnets per AZ for Aurora/ElastiCache (no default route)."
  type        = list(string)
  default     = []
}

variable "public_subnet_cidrs" {
  description = "Public subnets per AZ (ALB, NAT). Empty for exec unless allow_exec_internet."
  type        = list(string)
  default     = []
}

variable "enable_nat_gateway" {
  description = "Create NAT gateway(s) for the private subnets (requires public subnets)."
  type        = bool
  default     = false
}

variable "single_nat_gateway" {
  description = "One NAT gateway instead of one per AZ (dev)."
  type        = bool
  default     = false
}

variable "allow_exec_internet" {
  description = "Permit public subnets/NAT in the exec VPC (only to run the in-cluster Envoy egress proxy; NetworkPolicy keeps every other pod off the internet)."
  type        = bool
  default     = false
}

variable "interface_endpoints" {
  description = "AWS services reached through interface VPC endpoints (S3 is always a gateway endpoint)."
  type        = list(string)
  default     = ["kms", "secretsmanager", "ecr.api", "ecr.dkr", "sts", "logs", "ec2", "elasticloadbalancing", "autoscaling"]
}

variable "s3_endpoint_policy_json" {
  description = "Policy for the S3 gateway endpoint (exec: restrict to ECR layer buckets + evidence bucket). null = full access."
  type        = string
  default     = null
}

variable "flow_log_retention_days" {
  description = "CloudWatch retention for VPC flow logs."
  type        = number
  default     = 365
}

variable "flow_log_kms_key_arn" {
  description = "KMS key for the flow-log group."
  type        = string
  default     = null
}

variable "dns_firewall_allowed_domains" {
  description = "Non-empty: Route 53 Resolver DNS Firewall allows ONLY these domains (recommended for exec)."
  type        = list(string)
  default     = []
}

variable "cluster_names" {
  description = "EKS clusters using these subnets (kubernetes.io/cluster tags)."
  type        = list(string)
  default     = []
}

variable "tags" {
  description = "Tags."
  type        = map(string)
  default     = {}
}
