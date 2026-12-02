output "secret_arns" {
  description = "name => secret ARN."
  value       = { for k, s in aws_secretsmanager_secret.this : k => s.arn }
}
