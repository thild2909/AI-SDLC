# MSN AI SDLC — prod environment. All resources live in modules/stack (plain aws_* resources, no community modules).
# prod: deletion protection is hard-wired on.
module "stack" {
  source = "../../modules/stack"

  providers = {
    aws.control = aws.control
    aws.exec    = aws.exec
  }

  env                               = "prod"
  azs                               = var.azs
  control_network                   = var.control_network
  exec_network                      = var.exec_network
  single_nat_gateway                = var.single_nat_gateway
  exec_dns_firewall_allowed_domains = var.exec_dns_firewall_allowed_domains
  kubernetes_version                = var.kubernetes_version
  eks_api_allowed_cidrs             = var.eks_api_allowed_cidrs
  admin_principal_arns_control      = var.admin_principal_arns_control
  admin_principal_arns_exec         = var.admin_principal_arns_exec
  key_admin_role_arns_control       = var.key_admin_role_arns_control
  key_admin_role_arns_exec          = var.key_admin_role_arns_exec
  control_node_groups               = var.control_node_groups
  exec_node_groups                  = var.exec_node_groups
  rds                               = var.rds
  exec_rds                          = var.exec_rds
  redis                             = var.redis
  evidence                          = var.evidence
  deletion_protection               = true # forced in prod (not a variable)
  bedrock_model_arns                = var.bedrock_model_arns
  sandbox_image_repositories        = var.sandbox_image_repositories
  tags                              = var.tags
}
