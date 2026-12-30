terraform {
  # Any 1.x from 1.16, as the other stacks: CI runs exactly TF_VERSION (the workflows).
  required_version = ">= 1.16.0, < 2.0.0"

  backend "s3" {
    region       = "us-east-1"
    use_lockfile = true
    # bucket and key are supplied at terraform init via -backend-config
    # key pattern: terraform-state-files/{app_name}/{env}/identity/{region}/terraform.tfstate
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.28"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project     = var.app_name
      Environment = var.environment
      ManagedBy   = "terraform"
      # Where the code is, and how sensitive this stack's data is: every user's email,
      # credentials and sign-in settings (production-readiness review, L2).
      Repo               = var.repository
      DataClassification = "confidential"
    }
  }
}

# SSM parameters and the web clients' secrets live in us-east-1, whatever the pools' region,
# as every stack's hand-off does (docs/infra-operations.md, "SSM Parameter Store").
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = {
      Project            = var.app_name
      Environment        = var.environment
      ManagedBy          = "terraform"
      Repo               = var.repository
      DataClassification = "confidential"
    }
  }
}
