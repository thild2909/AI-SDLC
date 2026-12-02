variable "repositories" {
  description = "Repository names (images are published as <registry>/<name>, e.g. msn-platform)."
  type        = list(string)
}

variable "kms_key_arn" {
  description = "CMK for image encryption (null = AES256)."
  type        = string
  default     = null
}

variable "pull_account_ids" {
  description = "Other AWS accounts (exec plane) allowed to pull."
  type        = list(string)
  default     = []
}

variable "untagged_expire_days" {
  description = "Days before untagged images expire."
  type        = number
  default     = 14
}

variable "keep_tagged_images" {
  description = "Tagged images kept per repository (keep enough for rollbacks)."
  type        = number
  default     = 200
}

variable "tags" {
  description = "Tags."
  type        = map(string)
  default     = {}
}
