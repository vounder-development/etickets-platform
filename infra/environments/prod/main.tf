terraform {
  required_version = ">= 1.10.0, < 2.0.0"

  backend "s3" {
    key          = "prod/terraform.tfstate"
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

variable "web_build_dir" {
  type = string

  validation {
    condition     = fileexists("${var.web_build_dir}/index.html") && fileexists("${var.web_build_dir}/404.html")
    error_message = "Build the static Next export with make build-web before planning."
  }
}

variable "public_domain" {
  description = "Optional domain and its public Route 53 hosted zone. Uses CloudFront's HTTPS hostname by default."
  type = object({
    name    = string
    zone_id = string
  })
  default = null
}

locals {
  tags = {
    Project     = "eps"
    Environment = "prod"
    ManagedBy   = "terraform"
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = local.tags
  }
}

provider "aws" {
  alias               = "edge"
  region              = "us-east-1"
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = local.tags
  }
}

module "edge" {
  source = "../../modules/edge"
  providers = {
    aws      = aws
    aws.edge = aws.edge
  }

  name                      = "eps-prod"
  bucket_name               = "eps-web-prod-${var.aws_account_id}-${var.aws_region}"
  web_build_dir             = var.web_build_dir
  public_domain             = var.public_domain
  api_origin_hostname       = trimsuffix(trimprefix(module.compute.catalog_function_url, "https://"), "/")
  account_origin_hostname   = trimsuffix(trimprefix(module.compute.account_function_url, "https://"), "/")
  checkout_prototype        = var.checkout_prototype
  prototype_origin_hostname = trimsuffix(trimprefix(aws_lambda_function_url.prototype.function_url, "https://"), "/")
}

output "site_url" {
  value = module.edge.site_url
}

output "distribution_id" {
  value = module.edge.distribution_id
}

output "origin_url" {
  value = module.edge.origin_url
}
