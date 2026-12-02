output "bucket_name" {
  description = "Bucket name (Helm platform.config.MSN_S3_BUCKET)."
  value       = aws_s3_bucket.this.bucket
}

output "bucket_arn" {
  description = "Bucket ARN."
  value       = aws_s3_bucket.this.arn
}

output "kms_key_arn" {
  description = "Evidence CMK ARN."
  value       = aws_kms_key.this.arn
}
