output "vpc_id" {
  description = "VPC id."
  value       = aws_vpc.this.id
}

output "vpc_cidr" {
  description = "VPC CIDR."
  value       = aws_vpc.this.cidr_block
}

output "private_subnet_ids" {
  description = "Private subnet ids."
  value       = aws_subnet.private[*].id
}

output "private_subnet_cidrs" {
  description = "Private subnet CIDRs (Helm networkPolicy.groups.awsApis / kubeApiServer)."
  value       = aws_subnet.private[*].cidr_block
}

output "data_subnet_ids" {
  description = "Data subnet ids."
  value       = aws_subnet.data[*].id
}

output "data_subnet_cidrs" {
  description = "Data subnet CIDRs (Helm networkPolicy.groups.postgres / redis)."
  value       = aws_subnet.data[*].cidr_block
}

output "public_subnet_ids" {
  description = "Public subnet ids."
  value       = aws_subnet.public[*].id
}

output "public_subnet_cidrs" {
  description = "Public subnet CIDRs (Helm networkPolicy.ingressController.cidrs)."
  value       = aws_subnet.public[*].cidr_block
}

output "s3_endpoint_id" {
  description = "S3 gateway endpoint id."
  value       = aws_vpc_endpoint.s3.id
}

output "s3_prefix_list_id" {
  description = "Prefix list of the S3 gateway endpoint (its CIDRs go to Helm networkPolicy.groups.s3)."
  value       = aws_vpc_endpoint.s3.prefix_list_id
}

output "endpoints_security_group_id" {
  description = "Security group of the interface endpoints."
  value       = aws_security_group.endpoints.id
}
