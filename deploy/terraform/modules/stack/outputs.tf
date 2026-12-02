output "control_cluster_name" {
  description = "Control EKS cluster."
  value       = module.eks_control.cluster_name
}

output "exec_cluster_name" {
  description = "Exec EKS cluster."
  value       = module.eks_exec.cluster_name
}

output "control_cluster_endpoint" {
  description = "Control Kubernetes API endpoint (register in Argo CD as msn-<env>-control)."
  value       = module.eks_control.cluster_endpoint
}

output "exec_cluster_endpoint" {
  description = "Exec Kubernetes API endpoint (register in Argo CD as msn-<env>-exec)."
  value       = module.eks_exec.cluster_endpoint
}

output "helm_network_values" {
  description = "CIDRs to copy into deploy/helm/*/values-<env>.yaml networkPolicy.groups."
  value = {
    control_vpc_cidr        = module.network_control.vpc_cidr
    control_private_subnets = module.network_control.private_subnet_cidrs
    control_data_subnets    = module.network_control.data_subnet_cidrs
    control_public_subnets  = module.network_control.public_subnet_cidrs
    control_s3_prefix_list  = module.network_control.s3_prefix_list_id
    exec_vpc_cidr           = module.network_exec.vpc_cidr
    exec_private_subnets    = module.network_exec.private_subnet_cidrs
    exec_data_subnets       = module.network_exec.data_subnet_cidrs
  }
}

output "rds_endpoint" {
  description = "Aurora writer endpoint (MSN_DATABASE_URL host)."
  value       = module.rds.cluster_endpoint
}

output "rds_master_secret_arn" {
  description = "RDS-managed master credentials (migrations only; services use the aeip_app role)."
  value       = module.rds.master_user_secret_arn
}

output "exec_rds_endpoint" {
  description = "Exec-plane Postgres endpoint (harness-runner MSN_DATABASE_URL), if created."
  value       = try(module.rds_exec[0].cluster_endpoint, null)
}

output "redis_endpoint" {
  description = "ElastiCache primary endpoint."
  value       = module.elasticache.primary_endpoint
}

output "redis_auth_secret_arn" {
  description = "Secret with the Redis AUTH token and MSN_REDIS_URL."
  value       = module.elasticache.auth_secret_arn
}

output "evidence_bucket" {
  description = "Evidence bucket (platform MSN_S3_BUCKET)."
  value       = module.evidence_store.bucket_name
}

output "ecr_repository_urls" {
  description = "ECR repository URLs (<registry>/msn-<svc>)."
  value       = module.ecr.repository_urls
}

output "irsa_role_arns_control" {
  description = "Control-plane IRSA roles (Helm msn-control <svcKey>.serviceAccount.roleArn)."
  value       = module.irsa_control.role_arns
}

output "irsa_role_arns_exec" {
  description = "Exec-plane IRSA roles (Helm msn-exec <svcKey>.serviceAccount.roleArn)."
  value       = module.irsa_exec.role_arns
}
