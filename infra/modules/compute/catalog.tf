terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "name" {
  type = string
}

variable "catalog_table_name" {
  type = string
}

variable "catalog_table_arn" {
  type = string
}

variable "package_path" {
  type = string
}

resource "aws_cloudwatch_log_group" "catalog" {
  name              = "/aws/lambda/${var.name}"
  retention_in_days = 30
}

resource "aws_iam_role" "catalog" {
  name = var.name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "catalog" {
  name = "ReadCatalog"
  role = aws_iam_role.catalog.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query"]
      Resource = var.catalog_table_arn
      Condition = {
        "ForAllValues:StringLike" = {
          "dynamodb:LeadingKeys" = ["PUBLISHED#*", "PUBLIC_ALIAS#*", "PUBLIC#*"]
        }
        Null = { "dynamodb:LeadingKeys" = "false" }
      }
      }, {
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.catalog.arn}:*"
    }]
  })
}

resource "aws_lambda_function" "catalog" {
  function_name = var.name
  filename      = var.package_path
  code_sha256   = filebase64sha256(var.package_path)
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  architectures = ["arm64"]
  role          = aws_iam_role.catalog.arn
  memory_size   = 256
  timeout       = 5
  publish       = true

  environment {
    variables = {
      EPS_PROFILE    = "aws-prod"
      CATALOG_TABLE  = var.catalog_table_name
      COMMERCE_TABLE = var.commerce_table_name
    }
  }

  logging_config {
    log_format = "JSON"
    log_group  = aws_cloudwatch_log_group.catalog.name
  }

  depends_on = [aws_iam_role_policy.catalog, aws_iam_role_policy.catalog_inventory]
}

resource "aws_lambda_alias" "live" {
  name             = "live"
  function_name    = aws_lambda_function.catalog.function_name
  function_version = aws_lambda_function.catalog.version
}

resource "aws_lambda_function_url" "catalog" {
  function_name      = aws_lambda_function.catalog.function_name
  qualifier          = aws_lambda_alias.live.name
  authorization_type = "AWS_IAM"
}

output "catalog_function_name" {
  value = aws_lambda_function.catalog.function_name
}

output "catalog_alias" {
  value = aws_lambda_alias.live.name
}

output "catalog_function_url" {
  value = aws_lambda_function_url.catalog.function_url
}
