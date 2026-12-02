output "role_arns" {
  description = "component => IRSA role ARN (Helm <svcKey>.serviceAccount.roleArn)."
  value       = { for c, r in aws_iam_role.this : c => r.arn }
}
