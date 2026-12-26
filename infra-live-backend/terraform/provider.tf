terraform {
  # Any 1.x from 1.16: CI runs exactly TF_VERSION (the workflows), and Terraform 1.x reads
  # any 1.x state. A ~> 1.16.0 pin also stopped Dependabot, whose updater runs the latest
  # Terraform (1.17.2, 2026-11), from initialising the stack to update the providers.
  required_version = ">= 1.16.0, < 2.0.0"

  backend "s3" {
    region       = "us-east-1"
    use_lockfile = true
    # bucket and key are supplied at terraform init via -backend-config
    # bucket: the S3 bucket holding all Terraform state (passed as TF state bucket secret)
    # key pattern: terraform-state-files/{app_name}/{env}/backend/{region}/terraform.tfstate
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.28"
    }
    # The API health canary's zip (canary.tf, OBS-01).
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.0"
    }
    # The Atlas side of the PrivateLink endpoint in stg and prod (atlas.tf, DEC-02).
    mongodbatlas = {
      source  = "mongodb/mongodbatlas"
      version = "2.22.0"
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
      # Where the code is, and how sensitive this stack's data is: children's profiles and parents' accounts (PII)
      # (production-readiness review, L2).
      Repo               = var.repository
      DataClassification = "confidential"
    }
  }
}

# SSM parameters are always written/read in us-east-1 (control-plane region)
# so all modules can share the same SSM namespace regardless of backend region.
# When aws_region is already us-east-1 this alias is a no-op.
provider "aws" {
  alias  = "ssm"
  region = "us-east-1"

  default_tags {
    tags = {
      Project     = var.app_name
      Environment = var.environment
      ManagedBy   = "terraform"
      # Where the code is, and how sensitive this stack's data is: children's profiles and parents' accounts (PII)
      # (production-readiness review, L2).
      Repo               = var.repository
      DataClassification = "confidential"
    }
  }
}
