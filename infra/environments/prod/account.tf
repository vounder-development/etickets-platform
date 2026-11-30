variable "account_public_origin" {
  description = "The existing default CloudFront HTTPS origin used for accounts when public_domain is unset."
  type        = string
  default     = "https://d31g13qz20nyzc.cloudfront.net"

  validation {
    condition     = can(regex("^https://([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?$", var.account_public_origin))
    error_message = "Use a lowercase HTTPS origin without a port, slash, query or fragment."
  }
}

variable "account_package_path" {
  type = string

  validation {
    condition     = fileexists(var.account_package_path)
    error_message = "Build the account Lambda package with make build-api before planning."
  }
}

locals {
  account_origin = var.public_domain == null ? var.account_public_origin : "https://${var.public_domain.name}"
}

module "identity_and_delivery" {
  source = "../../modules/identity-and-delivery"

  name          = "eps-prod-customers"
  domain_prefix = "eps-prod-${var.aws_account_id}"
  aws_region    = var.aws_region
  public_origin = local.account_origin
}

resource "aws_lambda_permission" "account_cloudfront_url" {
  statement_id           = "CloudFrontInvokeURL"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = module.compute.account_function_name
  qualifier              = module.compute.account_alias
  principal              = "cloudfront.amazonaws.com"
  source_arn             = module.edge.distribution_arn
  function_url_auth_type = "AWS_IAM"
}

resource "aws_lambda_permission" "account_cloudfront_invoke" {
  statement_id             = "CloudFrontInvokeViaURL"
  action                   = "lambda:InvokeFunction"
  function_name            = module.compute.account_function_name
  qualifier                = module.compute.account_alias
  principal                = "cloudfront.amazonaws.com"
  source_arn               = module.edge.distribution_arn
  invoked_via_function_url = true
}

output "account_function_url" {
  value = module.compute.account_function_url
}
