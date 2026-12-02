# Remote state: S3 + DynamoDB lock table (partial configuration — bucket/region/table are supplied at init):
#   terraform init -backend-config=backend.hcl        (copy backend.hcl.example and fill the placeholders)
# Validation without AWS access: terraform init -backend=false && terraform validate
terraform {
  backend "s3" {
    key     = "msn-aisdlc/staging/terraform.tfstate"
    encrypt = true
  }
}
