variable "name" {
  description = "The topic's name, also its Name tag, its key's Name tag and its key's alias (alias/<name>), e.g. superpower-alerts-prod."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9_-]{1,250}$", var.name))
    error_message = "name must be 1–250 letters, digits, hyphens or underscores (an SNS topic name that also makes a KMS alias)."
  }
}
