variable "prefix" {
  description = "Name prefix, e.g. msn/prod."
  type        = string
}

variable "secrets" {
  description = "name => description (one entry per service secret)."
  type        = map(string)
}

variable "kms_key_arn" {
  description = "CMK for the secrets."
  type        = string
}

variable "recovery_window_in_days" {
  description = "Recovery window after deletion."
  type        = number
  default     = 30
}

variable "tags" {
  description = "Tags."
  type        = map(string)
  default     = {}
}
