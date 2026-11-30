variable "api_package_path" {
  type = string

  validation {
    condition     = fileexists(var.api_package_path)
    error_message = "Build the Lambda package with make build-api before planning."
  }
}

variable "hold_expiry_package_path" {
  type = string

  validation {
    condition     = fileexists(var.hold_expiry_package_path)
    error_message = "Build the hold expiry Lambda package with make build-api before planning."
  }
}

module "persistence" {
  source = "../../modules/persistence"

  table_name          = "eps-prod-catalog"
  commerce_table_name = "eps-prod-commerce"
  accounts_table_name = "eps-prod-accounts"
}

module "compute" {
  source = "../../modules/compute"

  name                = "eps-prod-catalog"
  catalog_table_name  = module.persistence.catalog_table_name
  catalog_table_arn   = module.persistence.catalog_table_arn
  commerce_table_name = module.persistence.commerce_table_name
  commerce_table_arn  = module.persistence.commerce_table_arn
  package_path        = var.api_package_path

  aws_account_id           = var.aws_account_id
  hold_expiry_name         = "eps-prod-hold-expiry"
  hold_expiry_package_path = var.hold_expiry_package_path
  hold_due_index_name      = module.persistence.hold_due_index_name

  account_name           = "eps-prod-account"
  account_order_recovery = var.checkout_prototype
  account_package_path   = var.account_package_path
  account_origin         = local.account_origin
  accounts_table_name    = module.persistence.accounts_table_name
  accounts_table_arn     = module.persistence.accounts_table_arn
  account_cognito        = module.identity_and_delivery.cognito
}

resource "aws_lambda_permission" "cloudfront_url" {
  statement_id           = "CloudFrontInvokeURL"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = module.compute.catalog_function_name
  qualifier              = module.compute.catalog_alias
  principal              = "cloudfront.amazonaws.com"
  source_arn             = module.edge.distribution_arn
  function_url_auth_type = "AWS_IAM"
}

resource "aws_lambda_permission" "cloudfront_invoke" {
  statement_id             = "CloudFrontInvokeViaURL"
  action                   = "lambda:InvokeFunction"
  function_name            = module.compute.catalog_function_name
  qualifier                = module.compute.catalog_alias
  principal                = "cloudfront.amazonaws.com"
  source_arn               = module.edge.distribution_arn
  invoked_via_function_url = true
}

output "catalog_table_name" {
  value = module.persistence.catalog_table_name
}

output "commerce_table_name" {
  value = module.persistence.commerce_table_name
}

output "catalog_function_url" {
  value = module.compute.catalog_function_url
}

output "hold_expiry_function_name" {
  value = module.compute.hold_expiry_function_name
}
