output "stack" {
  description = "Everything the Helm values / Argo CD registration need (cluster endpoints, CIDRs, IRSA ARNs, endpoints)."
  value = {
    control_cluster_name     = module.stack.control_cluster_name
    exec_cluster_name        = module.stack.exec_cluster_name
    control_cluster_endpoint = module.stack.control_cluster_endpoint
    exec_cluster_endpoint    = module.stack.exec_cluster_endpoint
    helm_network_values      = module.stack.helm_network_values
    rds_endpoint             = module.stack.rds_endpoint
    rds_master_secret_arn    = module.stack.rds_master_secret_arn
    exec_rds_endpoint        = module.stack.exec_rds_endpoint
    redis_endpoint           = module.stack.redis_endpoint
    redis_auth_secret_arn    = module.stack.redis_auth_secret_arn
    evidence_bucket          = module.stack.evidence_bucket
    ecr_repository_urls      = module.stack.ecr_repository_urls
    irsa_role_arns_control   = module.stack.irsa_role_arns_control
    irsa_role_arns_exec      = module.stack.irsa_role_arns_exec
  }
}
