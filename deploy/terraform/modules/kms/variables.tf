variable "alias" {
  description = "Alias name without the alias/ prefix, e.g. msn-dev-control."
  type        = string
}

variable "description" {
  description = "Key description."
  type        = string
}

variable "key_admin_role_arns" {
  description = "IAM roles allowed to administer (not use) the key."
  type        = list(string)
  default     = []
}

variable "deletion_window_in_days" {
  description = "Waiting period before deletion."
  type        = number
  default     = 30
}

variable "tags" {
  description = "Tags."
  type        = map(string)
  default     = {}
}
