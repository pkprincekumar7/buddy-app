terraform {
  # Any 1.x from 1.16: CI runs exactly TF_VERSION (the workflows), and Terraform 1.x reads
  # any 1.x state. A ~> 1.16.0 pin also stopped Dependabot, whose updater runs the latest
  # Terraform (1.17.2, 2026-11), from initialising the stack to update the providers.
  required_version = ">= 1.16.0, < 2.0.0"

  backend "s3" {
    region       = "us-east-1"
    use_lockfile = true
    # bucket and key are supplied at terraform init via -backend-config
    # key pattern: terraform-state-files/{app_name}/{env}/edge/us-east-1/terraform.tfstate
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.28"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.0"
    }
    time = {
      source  = "hashicorp/time"
      version = "~> 0.12"
    }
    # Reads each Cognito pool's JWKS at plan time (identity.tf).
    http = {
      source  = "hashicorp/http"
      version = "~> 3.5"
    }
  }
}

provider "aws" {
  region = "us-east-1"

  default_tags {
    tags = {
      Project     = var.app_name
      Environment = var.environment
      ManagedBy   = "terraform"
      # Where the code is, and how sensitive this stack's data is: routing, WAF and logs
      # (production-readiness review, L2).
      Repo               = var.repository
      DataClassification = "internal"
    }
  }
}

# WAF WebACL for CloudFront must be provisioned in us-east-1 (scope = CLOUDFRONT).
# OAC and S3 bucket data sources also use this alias. There are no per-region
# provider aliases: nothing in this stack is created in a backend region
# (TF-01) — adding a region needs no provider change here.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = {
      Project     = var.app_name
      Environment = var.environment
      ManagedBy   = "terraform"
      # Where the code is, and how sensitive this stack's data is: routing, WAF and logs
      # (production-readiness review, L2).
      Repo               = var.repository
      DataClassification = "internal"
    }
  }
}
