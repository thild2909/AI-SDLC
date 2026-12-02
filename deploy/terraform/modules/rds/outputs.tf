output "cluster_endpoint" {
  description = "Writer endpoint."
  value       = aws_rds_cluster.this.endpoint
}

output "reader_endpoint" {
  description = "Reader endpoint."
  value       = aws_rds_cluster.this.reader_endpoint
}

output "port" {
  description = "Port."
  value       = aws_rds_cluster.this.port
}

output "master_user_secret_arn" {
  description = "Secrets Manager ARN of the RDS-managed master credentials."
  value       = try(aws_rds_cluster.this.master_user_secret[0].secret_arn, null)
}

output "cluster_resource_id" {
  description = "Cluster resource id (rds-db:connect ARNs)."
  value       = aws_rds_cluster.this.cluster_resource_id
}

output "security_group_id" {
  description = "Aurora security group."
  value       = aws_security_group.this.id
}
