output "repository_urls" {
  description = "name => repository URL (Helm <svcKey>.image.repository)."
  value       = { for k, r in aws_ecr_repository.this : k => r.repository_url }
}

output "repository_arns" {
  description = "name => repository ARN."
  value       = { for k, r in aws_ecr_repository.this : k => r.arn }
}
