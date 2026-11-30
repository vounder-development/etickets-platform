terraform {
  required_version = ">= 1.10.0, < 2.0.0"

  backend "s3" {
    key          = "staging/terraform.tfstate"
    encrypt      = true
    use_lockfile = true
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "aws_account_id" {
  type = string
}

variable "aws_region" {
  type    = string
  default = "eu-central-1"
}

variable "staging_package_path" {
  type = string

  validation {
    condition     = fileexists(var.staging_package_path)
    error_message = "Build the staging Lambda package with make build-api before planning."
  }
}

variable "staging_origin" {
  type    = string
  default = "http://localhost:3001"

  validation {
    condition = try(
      can(regex("^http://localhost:[1-9][0-9]{0,4}$", var.staging_origin)) &&
      tonumber(split(":", var.staging_origin)[2]) <= 65535 && !endswith(var.staging_origin, ":80"),
      false
    )
    error_message = "Use an HTTP localhost origin with a non-default port, for example http://localhost:3001."
  }
}

variable "staging_payment_mode" {
  type     = string
  default  = "ORDER_PREVIEW"
  nullable = false

  validation {
    condition     = contains(["HOLD_ONLY", "ORDER_PREVIEW", "NETOPIA_SANDBOX"], var.staging_payment_mode)
    error_message = "Use HOLD_ONLY, ORDER_PREVIEW or NETOPIA_SANDBOX in staging."
  }
}

variable "netopia_sandbox_secret_arn" {
  type        = string
  default     = null
  description = "Optional ARN of a dedicated NETOPIA sandbox secret under eps/staging/."

  validation {
    condition = var.netopia_sandbox_secret_arn == null || can(regex(
      "^arn:aws:secretsmanager:${var.aws_region}:${var.aws_account_id}:secret:eps/staging/netopia-sandbox([/-][A-Za-z0-9/_+=.@-]+)?-[A-Za-z0-9]{6}$",
      var.netopia_sandbox_secret_arn
    ))
    error_message = "Use a complete ARN for an eps/staging/netopia-sandbox secret in the staging AWS account and region."
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Project     = "eps"
      Environment = "staging"
      ManagedBy   = "terraform"
    }
  }
}

module "persistence" {
  source = "../../modules/persistence"

  table_name            = "eps-staging-catalog"
  commerce_table_name   = "eps-staging-commerce"
  accounts_table_name   = "eps-staging-accounts"
  waiting_index_enabled = true
}

output "staging_function_name" {
  value = aws_lambda_function.staging.function_name
}

output "staging_origin" {
  value = var.staging_origin
}

output "catalog_table_name" {
  value = module.persistence.catalog_table_name
}

output "commerce_table_name" {
  value = module.persistence.commerce_table_name
}
